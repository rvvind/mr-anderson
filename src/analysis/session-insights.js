import { createHash } from "node:crypto";
import {
  hasOpenAiApiKey,
  requestOpenAiJson,
  setOpenAiJsonClientForTests
} from "./openai-json.js";
import { summarizeEventsForConsole } from "../parser/normalize.js";
import { readSessionFile } from "../parser/session-reader.js";

const DEFAULT_MODEL = "gpt-5.1-codex-mini";
const MODEL_REASONING_EFFORT =
  process.env.MR_ANDERSON_CODEX_REASONING_EFFORT || "medium";
const insightsCache = new Map();
const insightsInFlight = new Map();

const SECTION_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    bullets: {
      type: "array",
      items: { type: "string" }
    },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    evidenceRefs: {
      type: "array",
      items: { type: "string" }
    }
  },
  required: ["summary", "bullets", "confidence", "evidenceRefs"],
  additionalProperties: false
};

const TIMELINE_ITEM_SCHEMA = {
  type: "object",
  properties: {
    timestamp: { type: "string" },
    title: { type: "string" },
    narrative: { type: "string" },
    files: {
      type: "array",
      items: { type: "string" }
    },
    tags: {
      type: "array",
      items: {
        type: "string",
        enum: ["quality", "coverage", "cost", "time", "delivery"]
      }
    },
    evidenceRefs: {
      type: "array",
      items: { type: "string" }
    }
  },
  required: ["timestamp", "title", "narrative", "files", "tags", "evidenceRefs"],
  additionalProperties: false
};

const ACTION_PAYLOAD_SCHEMA = {
  type: "object",
  properties: {
    command: {
      type: ["string", "null"]
    },
    filePath: {
      type: ["string", "null"]
    },
    prompt: {
      type: ["string", "null"]
    }
  },
  required: ["command", "filePath", "prompt"],
  additionalProperties: false
};

const NEXT_STEP_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    label: { type: "string" },
    rationale: { type: "string" },
    actionType: {
      type: "string",
      enum: ["run_command", "open_file", "ask_codex"]
    },
    actionPayload: ACTION_PAYLOAD_SCHEMA,
    safety: { type: "string", enum: ["safe", "review_first"] },
    evidenceRefs: {
      type: "array",
      items: { type: "string" }
    }
  },
  required: [
    "id",
    "label",
    "rationale",
    "actionType",
    "actionPayload",
    "safety",
    "evidenceRefs"
  ],
  additionalProperties: false
};

const INSIGHTS_SCHEMA = {
  type: "object",
  properties: {
    headline: { type: "string" },
    overview: { type: "string" },
    timeline: {
      type: "array",
      items: TIMELINE_ITEM_SCHEMA
    },
    quality: SECTION_SCHEMA,
    coverage: SECTION_SCHEMA,
    cost: SECTION_SCHEMA,
    time: SECTION_SCHEMA,
    nextSteps: {
      type: "array",
      items: NEXT_STEP_SCHEMA
    }
  },
  required: [
    "headline",
    "overview",
    "timeline",
    "quality",
    "coverage",
    "cost",
    "time",
    "nextSteps"
  ],
  additionalProperties: false
};

const SYNTHESIS_PROMPT = `
You are preparing a concise but rigorous audit brief for a Codex session.
You will receive a compact deterministic digest of the session, not the raw event log.

Produce:
- a crisp headline
- a short overview
- a readable timeline of the most important moments
- evidence-backed sections for quality, coverage, cost, and time
- 2-5 concrete next steps

Rules:
- Ground every claim in the digest. Do not invent events, files, commands, or outcomes.
- Prefer the digest's quantitative signals over speculation.
- Keep the timeline focused on what matters for review and audit.
- Use the evidence refs supplied in the digest when possible.
- Never propose destructive shell commands.
- If the digest is already sufficient, summarize it cleanly instead of embellishing.
`.trim();

function shouldUseLiveCodex() {
  return hasOpenAiApiKey();
}

function normalizeConfidence(value) {
  return ["high", "medium", "low"].includes(value) ? value : "medium";
}

function toIsoTimestamp(value) {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

function compactText(value, maxLength = 180) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, maxLength - 3).trimEnd()}...`;
}

function isSyntheticUserMessage(text) {
  const normalized = String(text || "").trim();
  return (
    normalized.length === 0 ||
    normalized.startsWith("<environment_context>") ||
    normalized.startsWith("<turn_aborted>")
  );
}

function stableList(values, limit = 8) {
  return [...new Set((values || []).filter(Boolean))].slice(0, limit);
}

function createCacheKey(sessionPath, summary) {
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        sessionPath,
        lastEventAt: summary.lastEventAt,
        eventCount: summary.eventCount,
        totalTokens: summary.tokenTotals?.totalTokens || 0,
        model: process.env.MR_ANDERSON_CODEX_MODEL || DEFAULT_MODEL,
        provider: process.env.OPENAI_API_KEY ? "openai-api" : "local-fallback"
      })
    )
    .digest("hex")
    .slice(0, 24);

  return `${sessionPath}::${digest}`;
}

function finalizeTimelineStage(stage) {
  if (!stage) {
    return null;
  }

  const tags = new Set(["delivery"]);
  const notes = [];

  if (stage.changedFiles.length > 0) {
    const fileText = stage.changedFiles.slice(0, 4).join(", ");
    notes.push(`Touched ${stage.changedFiles.length} file${stage.changedFiles.length === 1 ? "" : "s"} including ${fileText}.`);
  }

  if (stage.validationCommands.length > 0) {
    tags.add("quality");
    tags.add("coverage");
    notes.push(
      `Ran ${stage.validationCommands.length} validation command${stage.validationCommands.length === 1 ? "" : "s"}: ${stage.validationCommands.slice(0, 3).join("; ")}.`
    );
  }

  if (stage.failedCommands.length > 0 || stage.annotations.length > 0) {
    tags.add("quality");
    notes.push(
      `Observed ${stage.failedCommands.length} failed command${stage.failedCommands.length === 1 ? "" : "s"} and ${stage.annotations.length} annotation${stage.annotations.length === 1 ? "" : "s"}.`
    );
  }

  if (stage.tokenDelta > 0) {
    tags.add("cost");
    notes.push(`Used ${stage.tokenDelta.toLocaleString("en-US")} tokens in this segment.`);
  }

  if (stage.idleGapSeconds > 0 || stage.maxCommandSeconds > 0) {
    tags.add("time");
    notes.push(
      `Longest command was ${Math.round(stage.maxCommandSeconds)}s${stage.idleGapSeconds > 0 ? `; idle gap reached ${Math.round(stage.idleGapSeconds)}s` : ""}.`
    );
  }

  return {
    timestamp: toIsoTimestamp(stage.timestamp),
    title: stage.title,
    narrative: notes.length > 0
      ? notes.join(" ")
      : "Session activity was mostly conversational in this segment with no strong code, validation, cost, or timing signal.",
    files: stableList(stage.changedFiles, 10),
    tags: [...tags],
    evidenceRefs: stableList(stage.evidenceRefs, 16)
  };
}

function buildSessionTimeline(events) {
  const timeline = [];
  let stage = null;

  for (const event of events) {
    if (event.kind === "user_message" && !isSyntheticUserMessage(event.text)) {
      const completed = finalizeTimelineStage(stage);
      if (completed) {
        timeline.push(completed);
      }
      stage = {
        timestamp: event.timestamp,
        title: compactText(event.text, 96) || "Session turn",
        changedFiles: [],
        validationCommands: [],
        failedCommands: [],
        annotations: [],
        tokenDelta: 0,
        maxCommandSeconds: 0,
        idleGapSeconds: 0,
        evidenceRefs: [event.id].filter(Boolean)
      };
      continue;
    }

    if (!stage) {
      continue;
    }

    if (event.id) {
      stage.evidenceRefs.push(event.id);
    }

    if (event.kind === "file_change") {
      stage.changedFiles.push(event.path);
    } else if (
      event.kind === "command_execution" ||
      event.kind === "tool_result"
    ) {
      const command = event.command || "";
      if (event.isValidationCommand || /test|lint|build|coverage/i.test(command)) {
        stage.validationCommands.push(command);
      }
      if (event.failed) {
        stage.failedCommands.push(command || event.kind);
      }
      if (typeof event.durationSeconds === "number") {
        stage.maxCommandSeconds = Math.max(
          stage.maxCommandSeconds,
          event.durationSeconds
        );
      }
      if (typeof event.wallTimeSeconds === "number") {
        stage.maxCommandSeconds = Math.max(
          stage.maxCommandSeconds,
          event.wallTimeSeconds
        );
      }
    } else if (event.kind === "annotation") {
      stage.annotations.push(event.ruleId || "annotation");
      if (event.ruleId === "long_idle_gap" && typeof event.gapMs === "number") {
        stage.idleGapSeconds = Math.max(
          stage.idleGapSeconds,
          event.gapMs / 1000
        );
      }
    } else if (event.kind === "token_usage" && event.delta?.totalTokens) {
      stage.tokenDelta += event.delta.totalTokens;
    }
  }

  const completed = finalizeTimelineStage(stage);
  if (completed) {
    timeline.push(completed);
  }

  return timeline.slice(-12);
}

function summarizeCoverage(summary) {
  const testFiles = summary.changedFiles.filter((file) =>
    /(^|\/)(test|tests|__tests__|__mocks__)(\/|$)|\.(test|spec)\.[cm]?[jt]sx?$/.test(
      file.path
    )
  );
  const sourceFiles = summary.changedFiles.filter(
    (file) => !testFiles.includes(file)
  );
  const ranValidation = summary.validationCommands.length > 0;

  if (summary.changedFiles.length === 0) {
    return {
      summary: "No file edits were detected, so no coverage delta can be inferred.",
      bullets: ["Coverage was not exercised because this session did not modify code files."],
      confidence: "high",
      evidenceRefs: []
    };
  }

  const bullets = [];
  if (testFiles.length > 0) {
    bullets.push(
      `${testFiles.length} test file${testFiles.length === 1 ? "" : "s"} changed alongside ${sourceFiles.length} non-test file${sourceFiles.length === 1 ? "" : "s"}.`
    );
  } else {
    bullets.push(
      `No test files changed alongside ${sourceFiles.length} non-test file${sourceFiles.length === 1 ? "" : "s"}.`
    );
  }
  bullets.push(
    ranValidation
      ? `${summary.validationCommands.length} validation command${summary.validationCommands.length === 1 ? "" : "s"} ran after edits.`
      : "No validation command was observed after edits, so execution coverage is unverified from the log."
  );

  return {
    summary: ranValidation
      ? "Coverage signal exists through validation commands, but file-level test depth should still be reviewed against touched modules."
      : "Coverage signal is weak because edits were made without an observed test, lint, or build command.",
    bullets,
    confidence: ranValidation ? "medium" : "high",
    evidenceRefs: summary.changedFiles.map((file) => file.path).slice(0, 12)
  };
}

function buildDeterministicInsights(sessionPath, summary, events) {
  const timeline = buildSessionTimeline(events);
  const latestWarnings = summary.annotations.filter(
    (annotation) => annotation.severity === "warning"
  );
  const quality = {
    summary:
      summary.validationCommands.length > 0
        ? "Validation was observed in this session, but warning annotations and failed commands still mark quality follow-up areas."
        : "No validation command was observed, so implementation quality should be treated as unverified until tests or builds run.",
    bullets: [
      `${summary.validationCommands.length} validation command${summary.validationCommands.length === 1 ? "" : "s"} observed.`,
      `${summary.failedCommandCount} failed command${summary.failedCommandCount === 1 ? "" : "s"} and ${latestWarnings.length} warning annotation${latestWarnings.length === 1 ? "" : "s"}.`,
      summary.changedFiles.length > 0
        ? `Changed files include ${summary.changedFiles.slice(0, 5).map((file) => file.path).join(", ")}.`
        : "No code files were changed."
    ],
    confidence: "high",
    evidenceRefs: [
      ...summary.validationCommands.map((command) => command.command),
      ...latestWarnings.map((annotation) => annotation.ruleId)
    ].slice(0, 12)
  };
  const coverage = summarizeCoverage(summary);
  const cost = {
    summary: `${summary.tokenTotals.totalTokens.toLocaleString("en-US")} tokens were used across ${summary.userIterations} user turn${summary.userIterations === 1 ? "" : "s"}.`,
    bullets: [
      `Input ${summary.tokenTotals.inputTokens.toLocaleString("en-US")}, cached ${summary.tokenTotals.cachedInputTokens.toLocaleString("en-US")}, output ${summary.tokenTotals.outputTokens.toLocaleString("en-US")}, reasoning ${summary.tokenTotals.reasoningOutputTokens.toLocaleString("en-US")}.`,
      `${summary.agentRetryLoops} retry loop${summary.agentRetryLoops === 1 ? "" : "s"} detected from repeated command failures.`,
      summary.annotations.some((annotation) => annotation.ruleId === "token_spike")
        ? "At least one token spike annotation was emitted."
        : "No token spike annotation crossed the local threshold."
    ],
    confidence: "high",
    evidenceRefs: summary.annotations
      .filter((annotation) => annotation.ruleId === "token_spike")
      .map((annotation) => annotation.ruleId)
  };
  const idleGaps = summary.annotations.filter(
    (annotation) => annotation.ruleId === "long_idle_gap"
  );
  const time = {
    summary: `The session spans ${summary.wallClockSeconds.toLocaleString("en-US")}s wall time with ${idleGaps.length} long idle gap${idleGaps.length === 1 ? "" : "s"}.`,
    bullets: [
      `${summary.userIterations} user turn${summary.userIterations === 1 ? "" : "s"} and ${summary.agentRetryLoops} retry loop${summary.agentRetryLoops === 1 ? "" : "s"} shaped pace.`,
      idleGaps.length > 0
        ? `Longest idle gap reached ${Math.round(Math.max(...idleGaps.map((annotation) => annotation.gapMs || 0)) / 1000)}s.`
        : "No idle gap exceeded the local five-minute threshold."
    ],
    confidence: "high",
    evidenceRefs: idleGaps.map((annotation) => annotation.ruleId)
  };
  const nextSteps = [];

  if (summary.changedFiles.length > 0 && summary.validationCommands.length === 0) {
    nextSteps.push({
      id: "run-tests",
      label: "Run test suite",
      rationale:
        "Edits landed without an observed validation command. Running the project test script is the fastest quality check.",
      actionType: "run_command",
      actionPayload: { command: "npm test" },
      safety: "safe",
      evidenceRefs: ["missing_validation_after_edit"]
    });
  }

  if (summary.changedFiles.length > 0) {
    const firstChangedFile = summary.changedFiles[0].path;
    nextSteps.push({
      id: "inspect-first-file",
      label: `Inspect ${firstChangedFile}`,
      rationale:
        "Jump back into the first touched file and review how the implementation aligns with the generated architecture explanation.",
      actionType: "open_file",
      actionPayload: { filePath: firstChangedFile },
      safety: "safe",
      evidenceRefs: [firstChangedFile]
    });
  }

  if (summary.changedFiles.length > 0) {
    nextSteps.push({
      id: "add-focused-tests",
      label: "Draft focused tests",
      rationale:
        "Ask Codex to propose targeted test additions around the changed files and the strongest uncovered quality signals.",
      actionType: "ask_codex",
      actionPayload: {
        prompt: `Propose focused test additions for these files: ${summary.changedFiles
          .slice(0, 8)
          .map((file) => file.path)
          .join(", ")}`
      },
      safety: "review_first",
      evidenceRefs: summary.changedFiles.map((file) => file.path).slice(0, 8)
    });
  }

  return {
    sessionPath,
    headline:
      compactText(summary.firstUserRequest, 100) ||
      (summary.changedFiles.length > 0
        ? `Work on ${summary.changedFiles[0].path}`
        : "Session review"),
    overview: summary.sessionSummary,
    timeline,
    quality,
    coverage,
    cost,
    time,
    nextSteps
  };
}

function parseModelJsonText(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) {
    return null;
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    // Continue with fence/object extraction.
  }

  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(unfenced);
  } catch {
    const objectStart = unfenced.indexOf("{");
    const objectEnd = unfenced.lastIndexOf("}");
    if (objectStart === -1 || objectEnd <= objectStart) {
      return null;
    }
    try {
      return JSON.parse(unfenced.slice(objectStart, objectEnd + 1));
    } catch {
      return null;
    }
  }
}

function normalizeActionPayload(candidate) {
  return candidate && typeof candidate === "object"
    ? {
        command: candidate.command ? String(candidate.command) : undefined,
        filePath: candidate.filePath ? String(candidate.filePath) : undefined,
        prompt: candidate.prompt ? String(candidate.prompt) : undefined
      }
    : {};
}

function normalizeTimeline(candidate, fallback) {
  if (!Array.isArray(candidate) || candidate.length === 0) {
    return fallback;
  }

  return candidate.slice(0, 12).map((item) => ({
    timestamp: toIsoTimestamp(item.timestamp),
    title: String(item.title || "Session turn"),
    narrative: String(item.narrative || ""),
    files: stableList(item.files || [], 10),
    tags: stableList(item.tags || ["delivery"], 6),
    evidenceRefs: stableList(item.evidenceRefs || [], 16)
  }));
}

function normalizeNextSteps(candidate, fallback) {
  if (!Array.isArray(candidate) || candidate.length === 0) {
    return fallback;
  }

  return candidate.slice(0, 5).map((step, index) => ({
    id: String(step.id || `step-${index + 1}`),
    label: String(step.label || `Step ${index + 1}`),
    rationale: String(step.rationale || ""),
    actionType: ["run_command", "open_file", "ask_codex"].includes(step.actionType)
      ? step.actionType
      : "open_file",
    actionPayload: normalizeActionPayload(step.actionPayload),
    safety: step.safety === "safe" ? "safe" : "review_first",
    evidenceRefs: stableList(step.evidenceRefs || [], 12)
  }));
}

function normalizeInsights(candidate, fallback, sessionPath) {
  if (!candidate || typeof candidate !== "object") {
    return {
      ...fallback,
      sessionPath
    };
  }

  return {
    sessionPath,
    headline: String(candidate.headline || fallback.headline),
    overview: String(candidate.overview || fallback.overview),
    timeline: normalizeTimeline(candidate.timeline, fallback.timeline),
    quality: normalizeSection(candidate.quality, fallback.quality),
    coverage: normalizeSection(candidate.coverage, fallback.coverage),
    cost: normalizeSection(candidate.cost, fallback.cost),
    time: normalizeSection(candidate.time, fallback.time),
    nextSteps: normalizeNextSteps(candidate.nextSteps, fallback.nextSteps)
  };
}

async function requestCodexSessionInsights(packet) {
  if (!shouldUseLiveCodex()) {
    return null;
  }

  try {
    const response = await requestOpenAiJson({
      prompt: `${SYNTHESIS_PROMPT}\n\nSession digest:\n${JSON.stringify(packet)}`,
      schema: INSIGHTS_SCHEMA,
      schemaName: "session_insights",
      model: process.env.MR_ANDERSON_CODEX_MODEL || DEFAULT_MODEL,
      reasoningEffort: MODEL_REASONING_EFFORT
    });
    return normalizeInsights(response, packet.fallback, packet.sessionPath);
  } catch (error) {
    console.error(
      "session insights generation failed:",
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

function normalizeSection(candidate, fallback) {
  if (!candidate || typeof candidate !== "object") {
    return fallback;
  }

  return {
    summary: String(candidate.summary || fallback.summary),
    bullets:
      Array.isArray(candidate.bullets) && candidate.bullets.length > 0
        ? candidate.bullets.map((item) => String(item || "")).filter(Boolean).slice(0, 8)
        : fallback.bullets,
    confidence: normalizeConfidence(candidate.confidence || fallback.confidence),
    evidenceRefs: stableList(candidate.evidenceRefs || fallback.evidenceRefs, 12)
  };
}

function buildPacket(sessionPath, summary, events) {
  const fallback = buildDeterministicInsights(sessionPath, summary, events);
  const changedFiles = Array.isArray(summary.changedFiles) ? summary.changedFiles : [];
  const validationCommands = Array.isArray(summary.validationCommands)
    ? summary.validationCommands
    : [];
  const latestAnnotations = Array.isArray(summary.latestAnnotations)
    ? summary.latestAnnotations
    : [];

  return {
    sessionPath,
    summary: summarizeEventsForConsole(summary),
    analysisDigest: {
      headlineHint: fallback.headline,
      overviewHint: fallback.overview,
      sessionMetrics: {
        userIterations: summary.userIterations,
        agentRetryLoops: summary.agentRetryLoops,
        toolCallCount: summary.toolCallCount,
        failedCommandCount: summary.failedCommandCount,
        wallClockSeconds: summary.wallClockSeconds,
        tokenTotals: summary.tokenTotals
      },
      changedFiles: changedFiles.slice(0, 12).map((file) => ({
        path: file.path,
        operation: file.operation,
        timestamp: file.timestamp
      })),
      validationCommands: validationCommands.slice(-12).map((command) => ({
        command: compactText(command.command, 180),
        exitCode: command.exitCode ?? null,
        timestamp: command.timestamp
      })),
      latestAnnotations: latestAnnotations.slice(0, 8).map((annotation) => ({
        ruleId: annotation.ruleId,
        severity: annotation.severity,
        message: compactText(annotation.message, 180)
      })),
      timeline: fallback.timeline,
      qualitySignal: fallback.quality,
      coverageSignal: fallback.coverage,
      costSignal: fallback.cost,
      timeSignal: fallback.time,
      nextStepHints: fallback.nextSteps
    },
    fallback
  };
}

export function setSessionInsightsCodexFactoryForTests(nextFactory) {
  setOpenAiJsonClientForTests(
    nextFactory
      ? async ({ prompt, schema }) => {
          const client = nextFactory(
            process.env.OPENAI_API_KEY
              ? { apiKey: process.env.OPENAI_API_KEY }
              : undefined
          );
          const thread = client.startThread({
            workingDirectory: process.cwd(),
            skipGitRepoCheck: true,
            sandboxMode: "read-only",
            approvalPolicy: "never",
            networkAccessEnabled: false,
            webSearchMode: "disabled",
            model: process.env.MR_ANDERSON_CODEX_MODEL || DEFAULT_MODEL,
            modelReasoningEffort: MODEL_REASONING_EFFORT
          });
          const turn = await thread.run(prompt, {
            outputSchema: schema
          });
          return parseModelJsonText(turn.finalResponse);
        }
      : undefined
  );
}

export async function buildSessionInsights(sessionPath, options = {}) {
  const forceRefresh = Boolean(options.forceRefresh);
  const { summary, events } = await readSessionFile(sessionPath);
  const cacheKey = createCacheKey(sessionPath, summary);

  if (!forceRefresh && insightsCache.has(cacheKey)) {
    return {
      ...insightsCache.get(cacheKey),
      cache: {
        hit: true,
        key: cacheKey,
        generatedAt: new Date().toISOString()
      }
    };
  }

  if (!forceRefresh && insightsInFlight.has(cacheKey)) {
    return insightsInFlight.get(cacheKey);
  }

  const task = (async () => {
    const packet = buildPacket(sessionPath, summary, events);
    const insights =
      (await requestCodexSessionInsights(packet)) || packet.fallback;
    insightsCache.set(cacheKey, insights);

    return {
      ...insights,
      cache: {
        hit: false,
        key: cacheKey,
        generatedAt: new Date().toISOString()
      }
    };
  })();

  if (!forceRefresh) {
    insightsInFlight.set(cacheKey, task);
    task.finally(() => {
      insightsInFlight.delete(cacheKey);
    });
  }

  return task;
}
