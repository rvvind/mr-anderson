const VALIDATION_COMMAND_PATTERN =
  /\b(npm test|pnpm test|yarn test|pytest|cargo test|go test|npm run test|npm run lint|pnpm lint|yarn lint|npm run build|pnpm build|yarn build|cargo clippy|cargo check|eslint|tsc|vitest|jest)\b/i;

const SECURITY_SENSITIVE_PATH_PATTERN =
  /(^|\/)(auth|security|secret|secrets|token|tokens|session|sessions|passport|oauth|permissions?|policy|middleware|crypto|jwt|\.env|config)(\/|\.|$)/i;

const TOKEN_SPIKE_THRESHOLD = 50000;
const LONG_IDLE_GAP_MS = 5 * 60 * 1000;

function safeParseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function toIsoTimestamp(value) {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function extractMessageText(content) {
  if (!Array.isArray(content)) {
    return "";
  }

  return content
    .map((part) => {
      if (!part || typeof part !== "object") {
        return "";
      }

      if (typeof part.text === "string") {
        return part.text;
      }

      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function extractApplyPatchChanges(patchInput) {
  if (typeof patchInput !== "string" || patchInput.length === 0) {
    return [];
  }

  const changes = [];
  const lines = patchInput.split("\n");

  for (const line of lines) {
    const match = line.match(
      /^\*\*\* (Add File|Update File|Delete File|Move to):\s+(.+)$/
    );

    if (!match) {
      continue;
    }

    const [, verb, filePath] = match;
    const operation =
      verb === "Add File"
        ? "add"
        : verb === "Update File"
          ? "update"
          : verb === "Delete File"
            ? "delete"
            : "move";

    changes.push({
      operation,
      path: filePath.trim(),
      isSecuritySensitive: SECURITY_SENSITIVE_PATH_PATTERN.test(filePath.trim())
    });
  }

  return changes;
}

function parseCommandArguments(argumentsText) {
  if (typeof argumentsText !== "string") {
    return {};
  }

  const parsed = safeParseJson(argumentsText);
  if (!parsed || typeof parsed !== "object") {
    return {};
  }

  return parsed;
}

function parseToolOutputMetadata(outputText) {
  if (typeof outputText !== "string") {
    return {
      exitCode: null,
      wallTimeSeconds: null,
      outputTokenCount: null,
      isFailure: false
    };
  }

  const exitCodeMatch = outputText.match(/Process exited with code\s+(-?\d+)/);
  const wallTimeMatch = outputText.match(/Wall time:\s+([0-9.]+)\s+seconds/);
  const tokenCountMatch = outputText.match(/Original token count:\s+(\d+)/);
  const exitCode = exitCodeMatch ? Number.parseInt(exitCodeMatch[1], 10) : null;

  return {
    exitCode,
    wallTimeSeconds: wallTimeMatch ? Number.parseFloat(wallTimeMatch[1]) : null,
    outputTokenCount: tokenCountMatch
      ? Number.parseInt(tokenCountMatch[1], 10)
      : null,
    isFailure:
      outputText.includes("exec_command failed") ||
      (typeof exitCode === "number" && exitCode !== 0)
  };
}

function buildAnnotation(id, timestamp, severity, message, evidenceEventIds, extra = {}) {
  return {
    id,
    timestamp,
    kind: "annotation",
    ruleId: id,
    severity,
    message,
    evidenceEventIds,
    ...extra
  };
}

export function createEmptySessionSummary(sourcePath = null) {
  return {
    sourcePath,
    sessionId: null,
    cwd: null,
    model: null,
    cliVersion: null,
    startedAt: null,
    lastEventAt: null,
    status: "unknown",
    sessionSummary: "No user task has been identified for this session yet.",
    firstUserRequest: null,
    latestAssistantMessage: null,
    userIterations: 0,
    agentRetryLoops: 0,
    wallClockSeconds: 0,
    tokenTotals: {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0
    },
    changedFiles: [],
    validationCommands: [],
    eventCount: 0,
    toolCallCount: 0,
    failedCommandCount: 0,
    annotations: []
  };
}

export function createNormalizationState(sourcePath = null) {
  return {
    summary: createEmptySessionSummary(sourcePath),
    normalizedEvents: [],
    rawEvents: [],
    eventSequence: 0,
    previousEventTimestamp: null,
    previousTokenTotals: null,
    seenMessageFingerprints: new Set(),
    commandByCallId: new Map(),
    commandFailureCounts: new Map(),
    pendingSecurityEdits: new Map(),
    latestFileChangeEventId: null,
    validationObservedAfterLatestEdit: true
  };
}

function pushNormalizedEvent(state, event) {
  state.normalizedEvents.push(event);
  state.summary.eventCount = state.normalizedEvents.length;
  if (event.timestamp) {
    state.summary.lastEventAt = event.timestamp;
  }
  return event;
}

function pushMessageEvent(state, event) {
  const fingerprint = [
    event.kind,
    event.role ?? "",
    event.phase ?? "",
    event.timestamp ?? "",
    event.text ?? ""
  ].join("\u0000");

  if (state.seenMessageFingerprints.has(fingerprint)) {
    return null;
  }

  state.seenMessageFingerprints.add(fingerprint);

  if (event.kind === "assistant_message" && event.text) {
    state.summary.latestAssistantMessage = event.text;
  }

  return pushNormalizedEvent(state, event);
}

function isSyntheticUserMessage(text) {
  const normalized = text.trim();
  return (
    normalized.length === 0 ||
    normalized.startsWith("<environment_context>") ||
    normalized.startsWith("<turn_aborted>")
  );
}

function rememberUserRequest(state, text) {
  if (state.summary.firstUserRequest || typeof text !== "string") {
    return;
  }

  if (isSyntheticUserMessage(text)) {
    return;
  }

  state.summary.firstUserRequest = text.trim();
}

function registerUserMessage(state, event) {
  if (!event || event.kind !== "user_message" || isSyntheticUserMessage(event.text || "")) {
    return;
  }

  state.summary.userIterations += 1;
  rememberUserRequest(state, event.text);
}

function maybeAnnotateIdleGap(state, timestamp, evidenceEventId) {
  if (!timestamp || !state.previousEventTimestamp) {
    state.previousEventTimestamp = timestamp;
    return;
  }

  const gapMs =
    new Date(timestamp).getTime() - new Date(state.previousEventTimestamp).getTime();

  if (gapMs > LONG_IDLE_GAP_MS) {
    const annotation = buildAnnotation(
      "long_idle_gap",
      timestamp,
      "info",
      `No new session events for ${Math.round(gapMs / 1000)}s.`,
      [evidenceEventId],
      { gapMs }
    );
    state.summary.annotations.push(annotation);
    pushNormalizedEvent(state, annotation);
  }

  state.previousEventTimestamp = timestamp;
}

function markValidationObserved(state) {
  state.validationObservedAfterLatestEdit = true;
  state.pendingSecurityEdits.clear();
}

function registerFileChanges(state, timestamp, turnId, fileChanges, evidenceEventId) {
  for (const change of fileChanges) {
    state.summary.changedFiles.push({
      path: change.path,
      operation: change.operation,
      turnId,
      timestamp,
      isSecuritySensitive: change.isSecuritySensitive
    });

    const fileEvent = {
      id: `${evidenceEventId}:file:${state.summary.changedFiles.length}`,
      timestamp,
      kind: "file_change",
      turnId,
      path: change.path,
      operation: change.operation,
      isSecuritySensitive: change.isSecuritySensitive,
      sourceEventId: evidenceEventId
    };

    state.latestFileChangeEventId = fileEvent.id;
    state.validationObservedAfterLatestEdit = false;
    pushNormalizedEvent(state, fileEvent);

    if (change.isSecuritySensitive) {
      state.pendingSecurityEdits.set(change.path, fileEvent.id);
    }
  }
}

function addMissingValidationAnnotationIfNeeded(state) {
  if (state.validationObservedAfterLatestEdit || !state.latestFileChangeEventId) {
    return;
  }

  const existing = state.summary.annotations.some(
    (annotation) =>
      annotation.ruleId === "missing_validation_after_edit" &&
      annotation.evidenceEventIds.includes(state.latestFileChangeEventId)
  );

  if (existing) {
    return;
  }

  const annotation = buildAnnotation(
    "missing_validation_after_edit",
    state.summary.lastEventAt,
    "warning",
    "Files changed without a subsequent test, lint, or build command.",
    [state.latestFileChangeEventId]
  );
  state.summary.annotations.push(annotation);
  pushNormalizedEvent(state, annotation);
}

function addPendingSecurityAnnotations(state) {
  if (state.pendingSecurityEdits.size === 0 || state.validationObservedAfterLatestEdit) {
    return;
  }

  for (const [filePath, eventId] of state.pendingSecurityEdits.entries()) {
    const annotation = buildAnnotation(
      "security_sensitive_without_validation",
      state.summary.lastEventAt,
      "warning",
      `Security-sensitive file changed without a nearby validation command: ${filePath}`,
      [eventId],
      { filePath }
    );
    state.summary.annotations.push(annotation);
    pushNormalizedEvent(state, annotation);
  }
}

function normalizeSessionMeta(state, timestamp, payload, eventId) {
  state.summary.sessionId = payload.id ?? state.summary.sessionId;
  state.summary.cwd = payload.cwd ?? state.summary.cwd;
  state.summary.cliVersion = payload.cli_version ?? state.summary.cliVersion;
  state.summary.startedAt =
    toIsoTimestamp(payload.timestamp) ?? state.summary.startedAt ?? timestamp;
  state.summary.lastEventAt = timestamp ?? state.summary.lastEventAt;

  return pushNormalizedEvent(state, {
    id: eventId,
    timestamp,
    kind: "session_started",
    sessionId: state.summary.sessionId,
    cwd: state.summary.cwd,
    cliVersion: state.summary.cliVersion,
    sourceEventType: "session_meta"
  });
}

function normalizeTurnContext(state, timestamp, payload, eventId) {
  state.summary.cwd = payload.cwd ?? state.summary.cwd;
  state.summary.model = payload.model ?? state.summary.model;

  return pushNormalizedEvent(state, {
    id: eventId,
    timestamp,
    kind: "turn_started",
    turnId: payload.turn_id ?? null,
    cwd: payload.cwd ?? null,
    model: payload.model ?? null,
    effort: payload.effort ?? null,
    sourceEventType: "turn_context"
  });
}

function normalizeEventMsg(state, timestamp, payload, eventId) {
  switch (payload.type) {
    case "task_started":
      state.summary.status = "running";
      return pushNormalizedEvent(state, {
        id: eventId,
        timestamp,
        kind: "turn_started",
        turnId: payload.turn_id ?? null,
        modelContextWindow: payload.model_context_window ?? null,
        collaborationMode: payload.collaboration_mode_kind ?? null,
        sourceEventType: "event_msg.task_started"
      });

    case "user_message":
      {
        const pushedEvent = pushMessageEvent(state, {
          id: eventId,
          timestamp,
          kind: "user_message",
          role: "user",
          text: payload.message ?? "",
          imageCount: Array.isArray(payload.images) ? payload.images.length : 0,
          sourceEventType: "event_msg.user_message"
        });
        registerUserMessage(state, pushedEvent);
        return pushedEvent;
      }

    case "agent_message":
      return pushMessageEvent(state, {
        id: eventId,
        timestamp,
        kind: "assistant_message",
        role: "assistant",
        text: payload.message ?? "",
        phase: payload.phase ?? null,
        sourceEventType: "event_msg.agent_message"
      });

    case "exec_command_end": {
      const commandText = Array.isArray(payload.command)
        ? payload.command.join(" ")
        : "";
      const parsedCommand = Array.isArray(payload.parsed_cmd)
        ? payload.parsed_cmd
        : [];
      const isValidationCommand = VALIDATION_COMMAND_PATTERN.test(commandText);
      const failed =
        typeof payload.exit_code === "number" ? payload.exit_code !== 0 : false;

      if (isValidationCommand) {
        state.summary.validationCommands.push({
          command: commandText,
          exitCode: payload.exit_code ?? null,
          timestamp
        });
        markValidationObserved(state);
      }

      if (failed) {
        state.summary.failedCommandCount += 1;
      }

      return pushNormalizedEvent(state, {
        id: eventId,
        timestamp,
        kind: "command_execution",
        turnId: payload.turn_id ?? null,
        callId: payload.call_id ?? null,
        command: commandText,
        exitCode: payload.exit_code ?? null,
        failed,
        durationSeconds:
          payload.duration && typeof payload.duration.secs === "number"
            ? payload.duration.secs + (payload.duration.nanos ?? 0) / 1_000_000_000
            : null,
        parsedCommand,
        outputPreview:
          typeof payload.aggregated_output === "string"
            ? payload.aggregated_output.slice(0, 800)
            : "",
        isValidationCommand,
        sourceEventType: "event_msg.exec_command_end"
      });
    }

    case "token_count": {
      const tokenUsage = payload.info?.total_token_usage;
      if (!tokenUsage) {
        return pushNormalizedEvent(state, {
          id: eventId,
          timestamp,
          kind: "token_usage",
          totals: null,
          delta: null,
          sourceEventType: "event_msg.token_count"
        });
      }

      const totals = {
        inputTokens: tokenUsage.input_tokens ?? 0,
        cachedInputTokens: tokenUsage.cached_input_tokens ?? 0,
        outputTokens: tokenUsage.output_tokens ?? 0,
        reasoningOutputTokens: tokenUsage.reasoning_output_tokens ?? 0,
        totalTokens: tokenUsage.total_tokens ?? 0
      };

      const previous = state.previousTokenTotals;
      const delta = previous
        ? {
            inputTokens: totals.inputTokens - previous.inputTokens,
            cachedInputTokens:
              totals.cachedInputTokens - previous.cachedInputTokens,
            outputTokens: totals.outputTokens - previous.outputTokens,
            reasoningOutputTokens:
              totals.reasoningOutputTokens - previous.reasoningOutputTokens,
            totalTokens: totals.totalTokens - previous.totalTokens
          }
        : {
            inputTokens: totals.inputTokens,
            cachedInputTokens: totals.cachedInputTokens,
            outputTokens: totals.outputTokens,
            reasoningOutputTokens: totals.reasoningOutputTokens,
            totalTokens: totals.totalTokens
          };

      state.previousTokenTotals = totals;
      state.summary.tokenTotals = totals;

      const tokenEvent = pushNormalizedEvent(state, {
        id: eventId,
        timestamp,
        kind: "token_usage",
        totals,
        delta,
        modelContextWindow: payload.info?.model_context_window ?? null,
        sourceEventType: "event_msg.token_count"
      });

      if (delta.totalTokens >= TOKEN_SPIKE_THRESHOLD) {
        const annotation = buildAnnotation(
          "token_spike",
          timestamp,
          "info",
          `Token usage jumped by ${delta.totalTokens.toLocaleString("en-US")} tokens in one sample.`,
          [tokenEvent.id],
          { deltaTokens: delta.totalTokens }
        );
        state.summary.annotations.push(annotation);
        pushNormalizedEvent(state, annotation);
      }

      return tokenEvent;
    }

    case "task_complete":
      state.summary.status = "complete";
      addMissingValidationAnnotationIfNeeded(state);
      addPendingSecurityAnnotations(state);
      return pushNormalizedEvent(state, {
        id: eventId,
        timestamp,
        kind: "task_completed",
        turnId: payload.turn_id ?? null,
        lastAgentMessage: payload.last_agent_message ?? "",
        sourceEventType: "event_msg.task_complete"
      });

    default:
      return pushNormalizedEvent(state, {
        id: eventId,
        timestamp,
        kind: "raw_event",
        sourceEventType: `event_msg.${payload.type ?? "unknown"}`,
        payload
      });
  }
}

function normalizeResponseItem(state, timestamp, payload, eventId) {
  switch (payload.type) {
    case "message":
      {
        const pushedEvent = pushMessageEvent(state, {
        id: eventId,
        timestamp,
        kind: payload.role === "user" ? "user_message" : "assistant_message",
        role: payload.role ?? null,
        phase: payload.phase ?? null,
        text: extractMessageText(payload.content),
        sourceEventType: "response_item.message"
      });
        registerUserMessage(state, pushedEvent);
        return pushedEvent;
      }

    case "reasoning":
      return pushNormalizedEvent(state, {
        id: eventId,
        timestamp,
        kind: "reasoning",
        encrypted: Boolean(payload.encrypted_content),
        summary: Array.isArray(payload.summary) ? payload.summary : [],
        sourceEventType: "response_item.reasoning"
      });

    case "function_call": {
      const args = parseCommandArguments(payload.arguments);
      const commandText = typeof args.cmd === "string" ? args.cmd : "";
      const event = pushNormalizedEvent(state, {
        id: eventId,
        timestamp,
        kind: "tool_call",
        callId: payload.call_id ?? null,
        toolName: payload.name ?? null,
        command: commandText,
        arguments: args,
        isValidationCommand: VALIDATION_COMMAND_PATTERN.test(commandText),
        sourceEventType: "response_item.function_call"
      });

      if (payload.call_id) {
        state.commandByCallId.set(payload.call_id, event);
      }
      state.summary.toolCallCount += 1;
      return event;
    }

    case "function_call_output": {
      const metadata = parseToolOutputMetadata(payload.output);
      const callId = payload.call_id ?? null;
      const sourceCall = callId ? state.commandByCallId.get(callId) : null;
      const command = sourceCall?.command ?? "";

      if (metadata.isFailure && command) {
        const seen = state.commandFailureCounts.get(command) ?? 0;
        const nextCount = seen + 1;
        state.commandFailureCounts.set(command, nextCount);

        if (nextCount >= 2) {
          state.summary.agentRetryLoops += 1;
          const annotation = buildAnnotation(
            "repeated_command_failure",
            timestamp,
            "warning",
            `Command failed ${nextCount} times: ${command}`,
            [sourceCall?.id, eventId].filter(Boolean),
            { command, count: nextCount }
          );
          state.summary.annotations.push(annotation);
          pushNormalizedEvent(state, annotation);
        }
      }

      if (sourceCall?.isValidationCommand && !metadata.isFailure) {
        state.summary.validationCommands.push({
          command,
          exitCode: metadata.exitCode,
          timestamp
        });
        markValidationObserved(state);
      }

      return pushNormalizedEvent(state, {
        id: eventId,
        timestamp,
        kind: "tool_result",
        callId,
        command,
        exitCode: metadata.exitCode,
        failed: metadata.isFailure,
        wallTimeSeconds: metadata.wallTimeSeconds,
        outputTokenCount: metadata.outputTokenCount,
        outputPreview:
          typeof payload.output === "string" ? payload.output.slice(0, 1000) : "",
        sourceEventType: "response_item.function_call_output"
      });
    }

    case "custom_tool_call": {
      state.summary.toolCallCount += 1;
      const fileChanges =
        payload.name === "apply_patch"
          ? extractApplyPatchChanges(payload.input)
          : [];

      const toolEvent = pushNormalizedEvent(state, {
        id: eventId,
        timestamp,
        kind: "tool_call",
        callId: payload.call_id ?? null,
        toolName: payload.name ?? null,
        status: payload.status ?? null,
        inputPreview:
          typeof payload.input === "string" ? payload.input.slice(0, 1200) : "",
        fileChangeCount: fileChanges.length,
        sourceEventType: "response_item.custom_tool_call"
      });

      if (fileChanges.length > 0) {
        registerFileChanges(
          state,
          timestamp,
          null,
          fileChanges,
          toolEvent.id
        );
      }

      return toolEvent;
    }

    default:
      return pushNormalizedEvent(state, {
        id: eventId,
        timestamp,
        kind: "raw_event",
        sourceEventType: `response_item.${payload.type ?? "unknown"}`,
        payload
      });
  }
}

export function normalizeCodexJsonlLine(state, line) {
  const raw = safeParseJson(line);
  if (!raw || typeof raw !== "object") {
    return null;
  }

  const eventId = `evt_${++state.eventSequence}`;
  const timestamp = toIsoTimestamp(raw.timestamp);
  maybeAnnotateIdleGap(state, timestamp, eventId);
  state.rawEvents.push(raw);

  if (raw.type === "session_meta") {
    return normalizeSessionMeta(state, timestamp, raw.payload ?? {}, eventId);
  }

  if (raw.type === "turn_context") {
    return normalizeTurnContext(state, timestamp, raw.payload ?? {}, eventId);
  }

  if (raw.type === "event_msg") {
    return normalizeEventMsg(state, timestamp, raw.payload ?? {}, eventId);
  }

  if (raw.type === "response_item") {
    return normalizeResponseItem(state, timestamp, raw.payload ?? {}, eventId);
  }

  return pushNormalizedEvent(state, {
    id: eventId,
    timestamp,
    kind: "raw_event",
    sourceEventType: raw.type ?? "unknown",
    payload: raw.payload ?? null
  });
}

export function finalizeSessionSummary(state) {
  addMissingValidationAnnotationIfNeeded(state);
  addPendingSecurityAnnotations(state);

  if (state.summary.startedAt && state.summary.lastEventAt) {
    const startMs = new Date(state.summary.startedAt).getTime();
    const endMs = new Date(state.summary.lastEventAt).getTime();
    state.summary.wallClockSeconds = Math.max(0, Math.round((endMs - startMs) / 1000));
  }

  state.summary.changedFiles = dedupeChangedFiles(state.summary.changedFiles);
  state.summary.sessionSummary = buildSessionSummaryParagraph(state.summary);
  return state.summary;
}

function dedupeChangedFiles(changedFiles) {
  const byKey = new Map();

  for (const change of changedFiles) {
    const key = `${change.path}::${change.operation}`;
    byKey.set(key, change);
  }

  return [...byKey.values()].sort((left, right) =>
    left.path.localeCompare(right.path)
  );
}

function pluralize(count, singular, plural = `${singular}s`) {
  return count === 1 ? singular : plural;
}

function shortenUserRequest(text) {
  if (typeof text !== "string" || isSyntheticUserMessage(text)) {
    return "";
  }

  const flattened = text
    .replace(/\s+/g, " ")
    .replace(/^["'`\s]+|["'`\s]+$/g, "")
    .trim();

  if (!flattened) {
    return "";
  }

  const sentenceMatch = flattened.match(/^(.+?[.!?])(\s|$)/);
  const firstSentence = (sentenceMatch?.[1] || flattened).trim();
  const clipped =
    firstSentence.length > 180
      ? `${firstSentence.slice(0, 177).trimEnd()}...`
      : firstSentence;

  return clipped.replace(/[.!?]+$/, "");
}

function isLowSignalRequest(text) {
  return /^(proceed|resume|continue|go ahead|ok|okay|yes)$/i.test(
    String(text || "").trim()
  );
}

function repoLabelFromCwd(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) {
    return "this workspace";
  }

  const normalized = cwd.replace(/\/+$/, "");
  return normalized.split("/").at(-1) || "this workspace";
}

function summarizeChangedScopes(summary) {
  if (!Array.isArray(summary.changedFiles) || summary.changedFiles.length === 0) {
    return "No file edits were detected.";
  }

  const scopes = [];
  const seenScopes = new Set();

  for (const change of summary.changedFiles) {
    let relativePath = change.path;
    if (
      typeof summary.cwd === "string" &&
      relativePath.startsWith(`${summary.cwd}/`)
    ) {
      relativePath = relativePath.slice(summary.cwd.length + 1);
    }

    const trimmedPath = relativePath.replace(/^\/+/, "");
    const firstSegment = trimmedPath.split("/")[0] || trimmedPath;
    const scopeName = trimmedPath.includes("/")
      ? `${firstSegment}/`
      : firstSegment;

    if (!seenScopes.has(scopeName)) {
      seenScopes.add(scopeName);
      scopes.push(scopeName);
    }

    if (scopes.length === 3) {
      break;
    }
  }

  const suffix = summary.changedFiles.length > 3 ? " and related files" : "";
  return `It touched ${summary.changedFiles.length} ${pluralize(
    summary.changedFiles.length,
    "file"
  )} across ${scopes.join(", ")}${suffix}.`;
}

function summarizeValidation(summary) {
  const validationCount = summary.validationCommands.length;
  if (validationCount > 0) {
    return `${validationCount} validation ${pluralize(
      validationCount,
      "command was",
      "commands were"
    )} observed.`;
  }

  if (summary.changedFiles.length > 0) {
    return "No test, lint, or build command was observed after the edits.";
  }

  return "No validation command was observed.";
}

function buildSessionSummaryParagraph(summary) {
  const repoName = repoLabelFromCwd(summary.cwd);
  const requestText = shortenUserRequest(summary.firstUserRequest);
  const statusText =
    summary.status === "complete"
      ? "The session reached a completed state"
      : summary.status === "running"
        ? "The session is still in progress"
        : "The session state is not yet known";
  const effortText = `after ${summary.userIterations} ${pluralize(
    summary.userIterations,
    "user turn"
  )}, ${summary.agentRetryLoops} ${pluralize(
    summary.agentRetryLoops,
    "retry loop"
  )}, and ${summary.tokenTotals.totalTokens.toLocaleString(
    "en-US"
  )} total tokens.`;

  let topicText = `work in ${repoName}`;
  if (requestText && !isLowSignalRequest(requestText)) {
    topicText = `"${requestText}" in ${repoName}`;
  } else if (summary.changedFiles.length > 0) {
    topicText = `implementation work in ${repoName}`;
  }

  return `This session focused on ${topicText}. ${summarizeChangedScopes(
    summary
  )} ${summarizeValidation(summary)} ${statusText} ${effortText}`;
}

export function summarizeEventsForConsole(summary) {
  const latestAnnotations = summary.annotations.slice(-8).map((annotation) => ({
    ruleId: annotation.ruleId,
    severity: annotation.severity,
    message: annotation.message
  }));

  return {
    sessionId: summary.sessionId,
    cwd: summary.cwd,
    model: summary.model,
    status: summary.status,
    sessionSummary: summary.sessionSummary,
    startedAt: summary.startedAt,
    lastEventAt: summary.lastEventAt,
    wallClockSeconds: summary.wallClockSeconds,
    userIterations: summary.userIterations,
    agentRetryLoops: summary.agentRetryLoops,
    toolCallCount: summary.toolCallCount,
    failedCommandCount: summary.failedCommandCount,
    tokenTotals: summary.tokenTotals,
    changedFiles: summary.changedFiles,
    validationCommands: summary.validationCommands,
    annotationCount: summary.annotations.length,
    latestAnnotations
  };
}
