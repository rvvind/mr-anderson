const SESSION_PAGE_SIZE = 5;
const TIMELINE_PAGE_SIZE = 5;
const PERSISTED_DASHBOARD_STATE_KEY = "mr-anderson.dashboard-state.v1";
const MAX_PERSISTED_SESSION_INSIGHTS = 12;
const ARCHITECTURE_LAYER_ORDER = {
  ui: 0,
  service: 1,
  analysis: 2,
  storage: 3,
  tooling: 4
};

const state = {
  sessions: [],
  sessionSearchQuery: "",
  visibleSessionCount: SESSION_PAGE_SIZE,
  visibleTimelineCount: TIMELINE_PAGE_SIZE,
  timelineExpanded: false,
  sessionRailOpen: false,
  selectedPath: null,
  timelineEvents: [],
  architecture: null,
  selectedImpactPath: null,
  activeSessionActionId: null,
  explanationLoadingKey: null,
  changeExplanation: null,
  explanationCache: new Map(),
  explanationSelectionKey: null,
  explanationRequestId: 0,
  sessionInsights: null,
  sessionInsightsCache: new Map(),
  sessionInsightsFingerprint: null,
  sessionInsightsRequestId: 0,
  autoRefreshExplanation: false
};

const els = {
  shellFrame: document.querySelector(".shell-frame"),
  connectionState: document.querySelector("#connection-state"),
  refreshStamp: document.querySelector("#refresh-stamp"),
  toggleSessionRail: document.querySelector("#toggle-session-rail"),
  closeSessionRail: document.querySelector("#close-session-rail"),
  sessionRail: document.querySelector("#session-rail"),
  sessionRailBackdrop: document.querySelector("#session-rail-backdrop"),
  sessionList: document.querySelector("#session-list"),
  sessionSearchForm: document.querySelector("#session-search-form"),
  sessionSearch: document.querySelector("#session-search"),
  sessionMoreShell: document.querySelector("#session-more-shell"),
  showMoreSessions: document.querySelector("#show-more-sessions"),
  reloadSessions: document.querySelector("#reload-sessions"),
  architectureRoot: document.querySelector("#architecture-root"),
  architectureMap: document.querySelector("#architecture-map"),
  refreshInsights: document.querySelector("#refresh-insights"),
  selectedPath: document.querySelector("#selected-path"),
  timelineList: document.querySelector("#timeline-list"),
  timelineMoreShell: document.querySelector("#timeline-more-shell"),
  showMoreTimeline: document.querySelector("#show-more-timeline"),
  sessionStatus: document.querySelector("#session-status"),
  sessionInsightsHeadline: document.querySelector("#session-insights-headline"),
  sessionInsightsOverview: document.querySelector("#session-insights-overview"),
  sessionInsightsTimeline: document.querySelector("#session-insights-timeline"),
  sessionInsightsDimensions: document.querySelector("#session-insights-dimensions"),
  sessionInsightsActions: document.querySelector("#session-insights-actions"),
  sessionActionOutput: document.querySelector("#session-action-output"),
  sessionSummary: document.querySelector("#session-summary"),
  deliveryLines: document.querySelector("#delivery-lines"),
  efficiencyLines: document.querySelector("#efficiency-lines"),
  costLines: document.querySelector("#cost-lines"),
  annotationList: document.querySelector("#annotation-list")
};

function formatNumber(value) {
  return new Intl.NumberFormat("en-US").format(value ?? 0);
}

function formatTimestamp(value) {
  if (!value) {
    return "--";
  }
  return new Date(value).toLocaleString();
}

function shortPath(value) {
  if (!value) {
    return "(unknown)";
  }
  const segments = value.split("/");
  return segments.slice(-3).join("/");
}

function setConnectionState(mode, label) {
  els.connectionState.className = `pill ${mode}`;
  els.connectionState.textContent = label;
  els.refreshStamp.textContent = `last refresh ${new Date().toLocaleTimeString()}`;
}

function syncExplanationRefreshUi() {
  for (const button of document.querySelectorAll(
    ".inline-toggle-auto-explanation"
  )) {
    button.classList.toggle("active", state.autoRefreshExplanation);
    button.setAttribute("aria-pressed", String(state.autoRefreshExplanation));
    button.textContent = state.autoRefreshExplanation ? "auto on" : "auto off";
  }
}

function syncTimelineUi() {
  els.timelineList.hidden = !state.timelineExpanded;
  if (!state.timelineExpanded) {
    els.timelineMoreShell.hidden = true;
  }
  for (const button of document.querySelectorAll(".inline-toggle-timeline")) {
    button.textContent = state.timelineExpanded
      ? "hide session timeline"
      : "show session timeline";
    button.setAttribute("aria-expanded", String(state.timelineExpanded));
  }
}

function syncSessionRailUi() {
  els.shellFrame.classList.toggle("session-rail-open", state.sessionRailOpen);
  els.toggleSessionRail.setAttribute("aria-expanded", String(state.sessionRailOpen));
  els.sessionRail.setAttribute("aria-hidden", String(!state.sessionRailOpen));
  els.sessionRailBackdrop.hidden = !state.sessionRailOpen;
}

function setSessionRailOpen(isOpen) {
  state.sessionRailOpen = Boolean(isOpen);
  syncSessionRailUi();
}

function readPersistedDashboardState() {
  try {
    const raw = window.localStorage.getItem(PERSISTED_DASHBOARD_STATE_KEY);
    if (!raw) {
      return null;
    }

    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writePersistedDashboardState() {
  try {
    const sessionInsightsEntries = Array.from(state.sessionInsightsCache.entries())
      .slice(-MAX_PERSISTED_SESSION_INSIGHTS)
      .map(([fingerprint, payload]) => [fingerprint, payload]);
    window.localStorage.setItem(
      PERSISTED_DASHBOARD_STATE_KEY,
      JSON.stringify({
        selectedPath: state.selectedPath || null,
        sessionInsightsEntries
      })
    );
  } catch {
    // Ignore local persistence failures and keep the dashboard functional.
  }
}

function hydratePersistedDashboardState() {
  const persisted = readPersistedDashboardState();
  if (!persisted) {
    return;
  }

  if (typeof persisted.selectedPath === "string" && persisted.selectedPath) {
    state.selectedPath = persisted.selectedPath;
  }

  if (Array.isArray(persisted.sessionInsightsEntries)) {
    state.sessionInsightsCache = new Map(
      persisted.sessionInsightsEntries.filter(
        (entry) =>
          Array.isArray(entry) &&
          entry.length === 2 &&
          typeof entry[0] === "string" &&
          entry[1] &&
          typeof entry[1] === "object"
      )
    );
  }
}

async function fetchJson(url) {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`request_failed:${response.status}`);
  }
  return response.json();
}

function renderMetricLines(target, rows) {
  target.innerHTML = rows
    .map(
      ([label, value]) => `
        <div class="metric-row">
          <span>${label}</span>
          <span class="metric-value">${value}</span>
        </div>
      `
    )
    .join("");
}

function renderAnnotations(summary) {
  const annotations = summary?.latestAnnotations || [];
  if (annotations.length === 0) {
    els.annotationList.innerHTML = `
      <li class="annotation-item">
        <div class="annotation-rule">no annotations</div>
        <div class="annotation-copy">No passive rules triggered in the latest slice.</div>
      </li>
    `;
    return;
  }

  els.annotationList.innerHTML = annotations
    .map(
      (annotation) => `
        <li class="annotation-item">
          <div class="annotation-rule ${annotation.severity === "warning" ? "warning" : ""}">
            ${annotation.ruleId}
          </div>
          <div class="annotation-copy">${escapeHtml(annotation.message)}</div>
        </li>
      `
    )
    .join("");
}

function renderArchitectureEmpty(message) {
  els.architectureRoot.textContent = "no graph loaded";
  els.architectureMap.innerHTML = `
    <article class="arch-layer">
      <div class="arch-layer-head">
        <span class="arch-layer-title">No Architecture Data</span>
        <span class="arch-layer-count">0 files</span>
      </div>
      <div class="arch-file-row">
        <p class="impact-empty">${escapeHtml(message)}</p>
      </div>
    </article>
  `;
}

function impactByPath(filePath) {
  if (!state.architecture || !filePath) {
    return null;
  }

  const allFiles = state.architecture.layers.flatMap((layer) => layer.files || []);
  return allFiles.find((file) => file.path === filePath) || null;
}

function selectedExplanationKey() {
  if (!state.selectedPath || !state.selectedImpactPath) {
    return null;
  }
  return `${state.selectedPath}::${state.selectedImpactPath}`;
}

function clearChangeExplanationState() {
  state.changeExplanation = null;
  state.explanationSelectionKey = null;
  state.explanationLoadingKey = null;
  state.explanationRequestId += 1;
}

function clearSessionInsightsState() {
  state.sessionInsights = null;
  state.sessionInsightsFingerprint = null;
  state.sessionInsightsRequestId += 1;
  state.activeSessionActionId = null;
  els.sessionActionOutput.textContent = "";
}

function pulseReviewTarget(element) {
  if (!element) {
    return;
  }

  element.classList.remove("review-focus");
  void element.offsetWidth;
  element.classList.add("review-focus");
  window.clearTimeout(element._reviewFocusTimer);
  element._reviewFocusTimer = window.setTimeout(() => {
    element.classList.remove("review-focus");
  }, 2200);
  element.scrollIntoView({ behavior: "smooth", block: "start" });
  if (typeof element.focus === "function") {
    element.focus({ preventScroll: true });
  }
}

function focusReviewEntry(message = "") {
  if (message) {
    els.sessionActionOutput.textContent = message;
  }
  const entry = state.selectedImpactPath
    ? document.querySelector(
        `[data-impact-entry="${CSS.escape(state.selectedImpactPath)}"]`
      )
    : null;
  if (entry) {
    pulseReviewTarget(entry);
  }
}

function focusActionOutput(message) {
  els.sessionActionOutput.textContent = message;
  pulseReviewTarget(els.sessionActionOutput);
}

function focusSessionInsightAction(actionId, message = "") {
  if (message) {
    els.sessionActionOutput.textContent = message;
  }
  const entry = actionId
    ? document.querySelector(
        `[data-session-action-card="${CSS.escape(actionId)}"]`
      )
    : null;
  if (entry) {
    pulseReviewTarget(entry);
  }
}

function selectedSessionInsightsFingerprint(summary) {
  if (!state.selectedPath) {
    return null;
  }

  if (!summary) {
    return state.selectedPath;
  }

  return [
    state.selectedPath,
    summary.lastEventAt || "",
    summary.eventCount || 0,
    summary.tokenTotals?.totalTokens || 0
  ].join("::");
}

function explanationKeyForPath(filePath) {
  if (!state.selectedPath || !filePath) {
    return null;
  }
  return `${state.selectedPath}::${filePath}`;
}

function renderChangeExplanationLoadingMarkup(filePath) {
  return `
    <div class="impact-detail-title">${escapeHtml(filePath || "selected file")}</div>
    <section class="evidence-summary">
      <p class="evidence-summary-label">Analyzing</p>
      <p class="impact-empty">Building a compact evidence packet from the session diff, imports, dependents, routes, and related tests.</p>
    </section>
  `;
}

function evidenceLabel(kind) {
  switch (kind) {
    case "diff":
      return "session diff";
    case "snippet":
      return "current code";
    case "import":
      return "imports";
    case "dependent":
      return "dependents";
    case "route":
      return "runtime route";
    case "test":
      return "tests";
    default:
      return kind || "evidence";
  }
}

function evidenceNarrative(kind) {
  switch (kind) {
    case "diff":
      return "Shows the exact session patch that changed behavior for this file.";
    case "snippet":
      return "Current file context used to infer the file's architectural role.";
    case "import":
      return "Static upstream dependencies that shape how this module is assembled.";
    case "dependent":
      return "Downstream modules that may inherit behavior changes from this file.";
    case "route":
      return "Runtime request/data flow evidence connected to this file.";
    case "test":
      return "Nearby validation surfaces and test files likely relevant to this change.";
    default:
      return "Supporting evidence used by the explainer.";
  }
}

function detectCodeLanguage(item) {
  if (item?.kind === "diff") {
    return "diff";
  }

  const ref = String(item?.ref || "");
  if (ref.endsWith(".js") || ref.includes(".js:")) {
    return "javascript";
  }
  if (ref.endsWith(".json") || ref.includes(".json:")) {
    return "json";
  }
  if (ref.endsWith(".css") || ref.includes(".css:")) {
    return "css";
  }
  if (ref.endsWith(".html") || ref.includes(".html:")) {
    return "html";
  }
  if (ref.endsWith(".md") || ref.includes(".md:")) {
    return "markdown";
  }
  return "text";
}

function renderMarkdownCopy(value) {
  const source = String(value || "").trim();
  if (!source) {
    return "<p>No details available.</p>";
  }

  const lines = source.split("\n");
  const parts = [];
  let paragraph = [];
  let bullets = [];
  let codeLines = [];
  let inCode = false;
  let codeLang = "text";

  const flushParagraph = () => {
    if (paragraph.length === 0) {
      return;
    }
    const text = escapeHtml(paragraph.join(" "))
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    parts.push(`<p>${text}</p>`);
    paragraph = [];
  };

  const flushBullets = () => {
    if (bullets.length === 0) {
      return;
    }
    parts.push(
      `<ul>${bullets
        .map(
          (item) =>
            `<li>${escapeHtml(item)
              .replace(/`([^`]+)`/g, "<code>$1</code>")
              .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")}</li>`
        )
        .join("")}</ul>`
    );
    bullets = [];
  };

  const flushCode = () => {
    if (!inCode) {
      return;
    }
    parts.push(
      `<pre class="evidence-code-block"><code class="language-${escapeHtml(
        codeLang
      )}">${escapeHtml(codeLines.join("\n"))}</code></pre>`
    );
    codeLines = [];
    inCode = false;
    codeLang = "text";
  };

  for (const line of lines) {
    const fenceMatch = line.match(/^```([A-Za-z0-9_-]*)\s*$/);
    if (fenceMatch) {
      if (inCode) {
        flushCode();
      } else {
        flushParagraph();
        flushBullets();
        inCode = true;
        codeLang = fenceMatch[1] || "text";
      }
      continue;
    }

    if (inCode) {
      codeLines.push(line);
      continue;
    }

    const bulletMatch = line.match(/^\s*[-*]\s+(.+)$/);
    if (bulletMatch) {
      flushParagraph();
      bullets.push(bulletMatch[1].trim());
      continue;
    }

    if (!line.trim()) {
      flushParagraph();
      flushBullets();
      continue;
    }

    flushBullets();
    paragraph.push(line.trim());
  }

  flushCode();
  flushParagraph();
  flushBullets();

  return parts.join("");
}

function renderEvidenceCard(item) {
  const label = evidenceLabel(item.kind);
  const excerpt = String(item.excerpt || "").trim();
  const firstLine = excerpt.split("\n").map((line) => line.trim()).find(Boolean);
  const language = detectCodeLanguage(item);
  const summaryText = firstLine
    ? firstLine.slice(0, 180)
    : "No snippet text available.";

  return `
    <article class="evidence-card">
      <div class="evidence-card-head">
        <div>
          <p class="evidence-kind">${escapeHtml(label)}</p>
          <p class="evidence-ref" title="${escapeHtml(item.ref)}">${escapeHtml(
            item.ref
          )}</p>
        </div>
      </div>
      <p class="evidence-reason">${escapeHtml(evidenceNarrative(item.kind))}</p>
      <p class="evidence-preview">${escapeHtml(summaryText)}</p>
      <details class="evidence-drawer">
        <summary>open snippet</summary>
        <pre class="evidence-code-block"><code class="language-${escapeHtml(
          language
        )}">${escapeHtml(excerpt || "No snippet text available.")}</code></pre>
      </details>
    </article>
  `;
}

function renderChangeExplanationMarkup(payload) {
  const explanation = payload?.explanation;
  if (!explanation) {
    return `
      <p class="impact-empty">No generated explanation is available. Set OPENAI_API_KEY and regenerate to inspect evidence-linked implications.</p>
    `;
  }

  const evidenceCards = (payload.evidence || [])
    .slice()
    .sort((left, right) => {
      const order = {
        snippet: 0,
        import: 1,
        diff: 2,
        dependent: 3,
        route: 4,
        test: 5
      };
      return (order[left.kind] ?? 99) - (order[right.kind] ?? 99);
    })
    .map((item) => renderEvidenceCard(item))
    .join("");

  return `
    <div class="impact-detail-title">${escapeHtml(payload.filePath)}</div>
    <section class="evidence-summary">
      <p class="evidence-summary-label">${escapeHtml(
        payload.subsystem?.label || "Code Analysis"
      )} · confidence=${escapeHtml(
        explanation.confidence || "medium"
      )} · cache=${payload.cache?.hit ? "hit" : "miss"}</p>
      <div class="evidence-markdown">${renderMarkdownCopy(
        `**Role**\n${explanation.fileRole}\n\n**What changed**\n${explanation.whatChanged}\n\n**Runtime flow**\n${explanation.runtimeInteraction}\n\n**Why this matters**\n${explanation.downstreamImpact}\n\n**Validation / risk**\n${explanation.testAndRiskNotes}`
      )}</div>
    </section>
    <p class="evidence-section-label">Evidence + Diff</p>
    <div class="evidence-card-list">
      ${evidenceCards || '<p class="impact-empty">No evidence snippets available.</p>'}
    </div>
  `;
}

function renderInlineExplanationPanel(filePath) {
  const explanationKey = explanationKeyForPath(filePath);
  if (!explanationKey || filePath !== state.selectedImpactPath) {
    return "";
  }

  const bodyMarkup =
    state.explanationLoadingKey === explanationKey
      ? renderChangeExplanationLoadingMarkup(filePath)
      : state.explanationSelectionKey === explanationKey && state.changeExplanation
        ? renderChangeExplanationMarkup(state.changeExplanation)
        : `
          <div class="impact-detail-title">${escapeHtml(filePath)}</div>
          <p class="impact-empty">Open a file to inspect its evidence-backed explanation. Use regenerate if you want a fresh API synthesis.</p>
        `;

  return `
    <section class="arch-inline-explanation">
      <div class="impact-row">
        <p class="label">Generated Explanation</p>
        <div class="impact-actions">
          <button
            class="ghost-button inline-toggle-auto-explanation"
            type="button"
            aria-pressed="${state.autoRefreshExplanation ? "true" : "false"}"
          >
            ${state.autoRefreshExplanation ? "auto on" : "auto off"}
          </button>
          <button class="ghost-button inline-refresh-explanation" type="button">
            regenerate
          </button>
        </div>
      </div>
      <div class="impact-detail">${bodyMarkup}</div>
      <div class="impact-footer-action">
        <button class="ghost-button inline-toggle-timeline" type="button">
          ${state.timelineExpanded ? "hide session timeline" : "show session timeline"}
        </button>
      </div>
    </section>
  `;
}

function renderSessionActionExplanation(step) {
  const filePath = step.actionPayload?.filePath;
  if (
    step.actionType !== "open_file" ||
    !filePath ||
    state.activeSessionActionId !== step.id ||
    state.selectedImpactPath !== filePath
  ) {
    return "";
  }

  const explanationKey = explanationKeyForPath(filePath);
  const bodyMarkup =
    explanationKey && state.explanationLoadingKey === explanationKey
      ? renderChangeExplanationLoadingMarkup(filePath)
      : explanationKey &&
          state.explanationSelectionKey === explanationKey &&
          state.changeExplanation
        ? renderChangeExplanationMarkup(state.changeExplanation)
        : `
          <div class="impact-detail-title">${escapeHtml(filePath)}</div>
          <p class="impact-empty">Open a file to inspect its evidence-backed explanation. Use regenerate if you want a fresh API synthesis.</p>
        `;

  return `
    <section class="session-action-explanation">
      <div class="impact-row">
        <p class="label">Generated Explanation</p>
        <div class="impact-actions">
          <button
            class="ghost-button inline-toggle-auto-explanation"
            type="button"
            aria-pressed="${state.autoRefreshExplanation ? "true" : "false"}"
          >
            ${state.autoRefreshExplanation ? "auto on" : "auto off"}
          </button>
          <button class="ghost-button inline-refresh-explanation" type="button">
            regenerate
          </button>
        </div>
      </div>
      <div class="impact-detail">${bodyMarkup}</div>
      <div class="impact-footer-action">
        <button class="ghost-button inline-toggle-timeline" type="button">
          ${state.timelineExpanded ? "hide session timeline" : "show session timeline"}
        </button>
      </div>
    </section>
  `;
}

function renderSessionInsightsLoading(sessionPath) {
  els.sessionInsightsHeadline.textContent = "Analyzing session...";
  els.sessionInsightsOverview.innerHTML = renderMarkdownCopy(
    `Building a curated delivery timeline and quality, coverage, cost, and time breakdown for \`${shortPath(
      sessionPath || ""
    )}\`.`
  );
  els.sessionInsightsTimeline.innerHTML = `
    <li class="insight-timeline-item">
      <p class="insight-timeline-title">Preparing timeline</p>
      <p class="insight-copy">Collecting file changes, validation commands, token deltas, and idle gaps.</p>
    </li>
  `;
  els.sessionInsightsDimensions.innerHTML = "";
  els.sessionInsightsActions.innerHTML = "";
}

function renderSessionInsightsIdle(sessionPath) {
  els.sessionInsightsHeadline.textContent = "Insights not refreshed.";
  els.sessionInsightsOverview.innerHTML = renderMarkdownCopy(
    `Session insights update only when you request them. Refresh to analyze \`${shortPath(
      sessionPath || ""
    )}\` with the latest session evidence.`
  );
  els.sessionInsightsTimeline.innerHTML = `
    <li class="insight-timeline-item">
      <p class="insight-timeline-title">No fresh analysis loaded</p>
      <p class="insight-copy">Manual refresh keeps optional API usage intentional for long-running sessions.</p>
    </li>
  `;
  els.sessionInsightsDimensions.innerHTML = "";
  els.sessionInsightsActions.innerHTML = "";
  els.sessionActionOutput.textContent = "";
}

function renderInsightSection(title, section) {
  const bullets = (section?.bullets || [])
    .map((bullet) => `<li>${renderMarkdownCopy(bullet)}</li>`)
    .join("");

  return `
    <article class="insight-dimension-card">
      <div class="insight-dimension-top">
        <p class="evidence-summary-label">${escapeHtml(title)}</p>
        <span class="insight-confidence">${escapeHtml(
          section?.confidence || "medium"
        )}</span>
      </div>
      <div class="insight-copy">${renderMarkdownCopy(section?.summary || "")}</div>
      <ul class="insight-bullets">
        ${bullets || "<li><p>No details available.</p></li>"}
      </ul>
    </article>
  `;
}

function renderSessionInsights(payload) {
  if (!payload) {
    els.sessionInsightsHeadline.textContent = "No session selected.";
    els.sessionInsightsOverview.innerHTML = renderMarkdownCopy(
      "Select a session to generate a delivery timeline and quality, coverage, cost, and time insights."
    );
    els.sessionInsightsTimeline.innerHTML = `
      <li class="insight-timeline-item">
        <p class="insight-timeline-title">No timeline available</p>
        <p class="insight-copy">Load a session to inspect work progression.</p>
      </li>
    `;
    els.sessionInsightsDimensions.innerHTML = "";
    els.sessionInsightsActions.innerHTML = "";
    els.sessionActionOutput.textContent = "";
    return;
  }

  els.sessionInsightsHeadline.textContent = payload.headline || "Session review";
  els.sessionInsightsOverview.innerHTML = `
    <div class="insight-copy">${renderMarkdownCopy(payload.overview || "")}</div>
    <p class="insight-cache-meta">cache=${payload.cache?.hit ? "hit" : "miss"}</p>
  `;

  els.sessionInsightsTimeline.innerHTML = (payload.timeline || []).length
    ? payload.timeline
        .map(
          (item) => `
            <li class="insight-timeline-item">
              <div class="insight-timeline-meta">
                <span class="event-time">${formatTimestamp(item.timestamp)}</span>
                <span class="insight-tags">${escapeHtml((item.tags || []).join(" · "))}</span>
              </div>
              <p class="insight-timeline-title">${escapeHtml(item.title || "Session turn")}</p>
              <div class="insight-copy">${renderMarkdownCopy(item.narrative || "")}</div>
              <p class="insight-files">${escapeHtml((item.files || []).slice(0, 4).join(", "))}</p>
            </li>
          `
        )
        .join("")
    : `
      <li class="insight-timeline-item">
        <p class="insight-timeline-title">No timeline available</p>
        <p class="insight-copy">No non-synthetic user turns were detected in this session.</p>
      </li>
    `;

  els.sessionInsightsDimensions.innerHTML = [
    ["quality", payload.quality],
    ["cost", payload.cost],
    ["coverage", payload.coverage],
    ["time", payload.time]
  ]
    .map(([title, section]) => renderInsightSection(title, section))
    .join("");

  els.sessionInsightsActions.innerHTML = (payload.nextSteps || []).length
    ? payload.nextSteps
        .map(
          (step) => `
            <article
              class="insight-action-card ${state.activeSessionActionId === step.id ? "selected" : ""}"
              data-session-action-card="${escapeHtml(step.id)}"
            >
              <div class="insight-dimension-top">
                <p class="evidence-summary-label">${escapeHtml(step.label || step.id || "next step")}</p>
                <span class="insight-confidence">${escapeHtml(step.safety || "review_first")}</span>
              </div>
              <div class="insight-copy">${renderMarkdownCopy(step.rationale || "")}</div>
              <button
                class="ghost-button insight-action-button"
                type="button"
                data-session-action-id="${escapeHtml(step.id)}"
              >
                ${escapeHtml(
                  step.actionType === "run_command"
                    ? "run"
                    : step.actionType === "ask_codex"
                      ? "copy prompt"
                      : "open"
                )}
              </button>
              ${renderSessionActionExplanation(step)}
            </article>
          `
        )
        .join("")
    : `<p class="impact-empty">No next steps suggested for this session.</p>`;

  for (const button of els.sessionInsightsActions.querySelectorAll(
    ".insight-action-button[data-session-action-id]"
  )) {
    button.addEventListener("click", () => {
      const step = (payload.nextSteps || []).find(
        (candidate) => candidate.id === button.dataset.sessionActionId
      );
      if (step) {
        void executeSessionInsightAction(step);
      }
    });
  }
}

function architectureRiskScore(file) {
  const routeTouches = file.runtimeApiTargets?.length || 0;
  const dependentCount = file.dependents?.length || 0;
  const noRelatedTests = (file.relatedTests?.length || 0) === 0 ? 1 : 0;
  const serviceOrStorageLayer = ["service", "storage"].includes(file.layerId)
    ? 1
    : 0;
  const changedImports = (file.imports?.length || 0) > 0 ? 1 : 0;

  return (
    3 * routeTouches +
    2 * dependentCount +
    2 * noRelatedTests +
    2 * serviceOrStorageLayer +
    changedImports
  );
}

function architectureRiskLabel(score) {
  if (score >= 7) {
    return "high";
  }
  if (score >= 4) {
    return "elevated";
  }
  return "steady";
}

function createArchitectureReviewQueue(architecture) {
  return (architecture.changedFiles || [])
    .map((file) => ({
      ...file,
      riskScore: architectureRiskScore(file),
      riskLabel: architectureRiskLabel(architectureRiskScore(file))
    }))
    .sort((left, right) => {
      if (left.riskScore !== right.riskScore) {
        return right.riskScore - left.riskScore;
      }
      const layerDelta =
        (ARCHITECTURE_LAYER_ORDER[left.layerId] ?? 99) -
        (ARCHITECTURE_LAYER_ORDER[right.layerId] ?? 99);
      if (layerDelta !== 0) {
        return layerDelta;
      }
      return left.path.localeCompare(right.path);
    });
}

function summarizeArchitectureImpact(architecture, reviewQueue) {
  const changedLayers = (architecture.layers || [])
    .filter((layer) => (layer.changedCount || 0) > 0)
    .sort(
      (left, right) =>
        (ARCHITECTURE_LAYER_ORDER[left.id] ?? 99) -
        (ARCHITECTURE_LAYER_ORDER[right.id] ?? 99)
    );
  const routeTouchCount = reviewQueue.reduce(
    (count, file) => count + (file.runtimeApiTargets?.length || 0),
    0
  );
  const testGapCount = reviewQueue.filter(
    (file) => (file.relatedTests?.length || 0) === 0
  ).length;
  const dependentCount = reviewQueue.reduce(
    (count, file) => count + (file.dependents?.length || 0),
    0
  );

  return {
    flow:
      changedLayers.length > 0
        ? changedLayers.map((layer) => layer.label).join(" -> ")
        : "No layer changes detected",
    changedFileCount: reviewQueue.length,
    routeTouchCount,
    testGapCount,
    dependentCount,
    changedLayers
  };
}

function renderArchitectureQueueItem(file) {
  const isSelected = file.path === state.selectedImpactPath;
  const dependentText =
    file.dependents?.length > 0
      ? `${file.dependents.length} dependent${file.dependents.length === 1 ? "" : "s"}`
      : "No local dependents";
  const routeText =
    file.runtimeApiTargets?.length > 0
      ? file.runtimeApiTargets.slice(0, 2).join(", ")
      : "No route edge";
  const testText =
    file.relatedTests?.length > 0
      ? `${file.relatedTests.length} related test${file.relatedTests.length === 1 ? "" : "s"}`
      : "No related tests detected";
  const whyInspect = [
    file.runtimeApiTargets?.length > 0 ? "API/runtime surface touched" : null,
    file.dependents?.length > 0 ? "Downstream dependents fan out" : null,
    file.relatedTests?.length === 0 ? "No direct test neighbor mapped" : null,
    ["service", "storage"].includes(file.layerId)
      ? "Server/state layer changes deserve tighter audit"
      : null
  ]
    .filter(Boolean)
    .join(" · ");

  return `
    <article
      class="arch-review-entry ${isSelected ? "selected" : ""}"
      data-impact-entry="${escapeHtml(file.path)}"
    >
      <button
        type="button"
        class="arch-review-item ${isSelected ? "selected" : ""}"
        data-impact-path="${escapeHtml(file.path)}"
      >
        <div class="arch-review-topline">
          <p class="arch-review-path">${escapeHtml(shortPath(file.path))}</p>
          <span class="arch-risk-pill ${escapeHtml(file.riskLabel)}">
            ${escapeHtml(file.riskLabel)} · ${formatNumber(file.riskScore)}
          </span>
        </div>
        <p class="arch-review-role">${escapeHtml(
          file.semanticRole || "Code module"
        )}</p>
        <p class="arch-review-reason">${escapeHtml(
          whyInspect || "Low blast-radius change with no obvious graph expansion."
        )}</p>
        <div class="arch-review-meta-row">
          <span>${escapeHtml(file.layerId || "layer")}</span>
          <span>${escapeHtml(dependentText)}</span>
          <span>${escapeHtml(routeText)}</span>
          <span>${escapeHtml(testText)}</span>
        </div>
      </button>
      ${isSelected ? renderInlineExplanationPanel(file.path) : ""}
    </article>
  `;
}

async function executeSessionInsightAction(step) {
  if (step.actionType === "open_file" && step.actionPayload?.filePath) {
    clearChangeExplanationState();
    state.activeSessionActionId = step.id;
    state.selectedImpactPath = step.actionPayload.filePath;
    renderArchitecture(state.architecture);
    renderSessionInsights(state.sessionInsights);
    focusSessionInsightAction(
      step.id,
      `Loaded ${step.actionPayload.filePath} into Generated Explanation. Review the highlighted pane.`
    );
    await refreshChangeExplanation();
    return;
  }

  if (step.actionType === "ask_codex" && step.actionPayload?.prompt) {
    try {
      await navigator.clipboard.writeText(step.actionPayload.prompt);
      focusActionOutput(`Prompt copied:\n${step.actionPayload.prompt}`);
    } catch {
      focusActionOutput(step.actionPayload.prompt);
    }
    return;
  }

  if (step.actionType !== "run_command" || !step.actionPayload?.command) {
    focusActionOutput("Unsupported session action.");
    return;
  }

  focusActionOutput(`Running ${step.actionPayload.command}...`);
  const response = await fetch("/api/session-action", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionPath: state.selectedPath,
      actionType: step.actionType,
      actionPayload: step.actionPayload
    })
  });

  if (!response.ok) {
    throw new Error(`request_failed:${response.status}`);
  }

  const payload = await response.json();
  focusActionOutput(`${
    payload.ok ? "PASS" : "FAIL"
  } ${payload.command}\n${payload.output || "(no output)"}`);
}

async function refreshSessionInsights(summary = null, forceRefresh = false) {
  if (!state.selectedPath) {
    clearSessionInsightsState();
    renderSessionInsights(null);
    return;
  }

  const insightsFingerprint = selectedSessionInsightsFingerprint(summary);

  if (
    !forceRefresh &&
    state.sessionInsightsFingerprint === insightsFingerprint &&
    state.sessionInsights
  ) {
    return;
  }

  if (!forceRefresh && state.sessionInsightsCache.has(insightsFingerprint)) {
    state.sessionInsights = state.sessionInsightsCache.get(insightsFingerprint);
    state.sessionInsightsFingerprint = insightsFingerprint;
    renderSessionInsights(state.sessionInsights);
    return;
  }

  renderSessionInsightsLoading(state.selectedPath);
  const requestId = ++state.sessionInsightsRequestId;
  const payload = await fetchJson(
    `/api/session-insights?path=${encodeURIComponent(state.selectedPath)}`
  );

  if (
    requestId !== state.sessionInsightsRequestId ||
    state.selectedPath !== payload.sessionPath
  ) {
    return;
  }

  state.sessionInsights = payload;
  state.sessionInsightsFingerprint = insightsFingerprint;
  state.sessionInsightsCache.set(insightsFingerprint, payload);
  writePersistedDashboardState();
  renderSessionInsights(payload);
}

function syncSessionInsights(summary = null) {
  if (!state.selectedPath) {
    renderSessionInsights(null);
    return;
  }

  const insightsFingerprint = selectedSessionInsightsFingerprint(summary);
  if (
    state.sessionInsights &&
    state.sessionInsightsFingerprint === insightsFingerprint
  ) {
    renderSessionInsights(state.sessionInsights);
    return;
  }

  if (state.sessionInsightsCache.has(insightsFingerprint)) {
    state.sessionInsights = state.sessionInsightsCache.get(insightsFingerprint);
    state.sessionInsightsFingerprint = insightsFingerprint;
    renderSessionInsights(state.sessionInsights);
    return;
  }

  if (
    state.sessionInsights &&
    state.sessionInsights.sessionPath === state.selectedPath
  ) {
    renderSessionInsights(state.sessionInsights);
    return;
  }

  renderSessionInsightsIdle(state.selectedPath);
}

function renderArchitecture(architecture) {
  state.architecture = architecture;

  if (!architecture || !architecture.layers) {
    renderArchitectureEmpty("No architecture graph could be derived for this session.");
    return;
  }

  els.architectureRoot.textContent = shortPath(architecture.rootDir || "");

  const reviewQueue = createArchitectureReviewQueue(architecture);
  const impactSummary = summarizeArchitectureImpact(architecture, reviewQueue);
  const availablePaths = new Set(reviewQueue.map((file) => file.path));
  const defaultPath =
    state.selectedImpactPath && availablePaths.has(state.selectedImpactPath)
      ? state.selectedImpactPath
      : null;
  const previousImpactPath = state.selectedImpactPath;
  state.selectedImpactPath = defaultPath;

  if (previousImpactPath !== state.selectedImpactPath) {
    clearChangeExplanationState();
  }

  const flowLayers = impactSummary.changedLayers.length
    ? impactSummary.changedLayers
    : (architecture.layers || []).slice().sort(
        (left, right) =>
          (ARCHITECTURE_LAYER_ORDER[left.id] ?? 99) -
          (ARCHITECTURE_LAYER_ORDER[right.id] ?? 99)
      );
  const flowRail = flowLayers
    .map(
      (layer) => `
        <div class="arch-flow-node ${impactSummary.changedLayers.length ? "changed" : ""}">
          <span class="arch-flow-count">${formatNumber(
            layer.changedCount || 0
          )}/${formatNumber(layer.fileCount || 0)}</span>
          <span class="arch-flow-label">${escapeHtml(layer.label)}</span>
        </div>
      `
    )
    .join("");
  const queueMarkup = reviewQueue.length
    ? reviewQueue.map((file) => renderArchitectureQueueItem(file)).join("")
    : `<p class="impact-empty">No changed files were detected in this session. Use the generated explanation to inspect the selected module context.</p>`;

  els.architectureMap.innerHTML = `
    <article class="arch-impact-brief">
      <div class="arch-impact-copy">
        <p class="arch-impact-title">${escapeHtml(impactSummary.flow)}</p>
        <p class="arch-impact-body">
          Review starts where blast radius and missing validation overlap. Click a ranked file to expand its explanation inline beneath the row.
        </p>
      </div>
      <div class="arch-impact-stats">
        <div class="arch-impact-stat">
          <span class="arch-impact-value">${formatNumber(
            impactSummary.changedFileCount
          )}</span>
          <span class="arch-impact-label">changed files</span>
        </div>
        <div class="arch-impact-stat">
          <span class="arch-impact-value">${formatNumber(
            impactSummary.routeTouchCount
          )}</span>
          <span class="arch-impact-label">route touches</span>
        </div>
        <div class="arch-impact-stat ${
          impactSummary.testGapCount > 0 ? "warn" : ""
        }">
          <span class="arch-impact-value">${formatNumber(
            impactSummary.testGapCount
          )}</span>
          <span class="arch-impact-label">test gaps</span>
        </div>
        <div class="arch-impact-stat">
          <span class="arch-impact-value">${formatNumber(
            impactSummary.dependentCount
          )}</span>
          <span class="arch-impact-label">dependents</span>
        </div>
      </div>
      <div class="arch-flow-rail">${flowRail}</div>
    </article>

    <article class="arch-review-queue">
      <div class="arch-layer-head">
        <span class="arch-layer-title">Review Queue</span>
        <span class="arch-layer-count">${formatNumber(
          reviewQueue.length
        )} files ranked</span>
      </div>
      <div class="arch-review-list">${queueMarkup}</div>
    </article>
  `;

  syncExplanationRefreshUi();
  syncTimelineUi();
}

async function refreshChangeExplanation(forceRefresh = false) {
  const explanationKey = selectedExplanationKey();
  if (!explanationKey) {
    clearChangeExplanationState();
    renderArchitecture(state.architecture);
    if (state.sessionInsights) {
      renderSessionInsights(state.sessionInsights);
    }
    return;
  }

  if (
    !forceRefresh &&
    state.explanationSelectionKey === explanationKey &&
    state.changeExplanation
  ) {
    return;
  }

  if (!forceRefresh && state.explanationCache.has(explanationKey)) {
    state.changeExplanation = state.explanationCache.get(explanationKey);
    state.explanationSelectionKey = explanationKey;
    state.explanationLoadingKey = null;
    renderArchitecture(state.architecture);
    if (state.sessionInsights) {
      renderSessionInsights(state.sessionInsights);
    }
    return;
  }

  const selectedNode = impactByPath(state.selectedImpactPath);
  state.explanationLoadingKey = explanationKey;
  state.changeExplanation = {
    filePath: `${state.selectedImpactPath}${
      selectedNode?.semanticRole ? ` :: ${selectedNode.semanticRole}` : ""
    }`
  };
  renderArchitecture(state.architecture);
  if (state.sessionInsights) {
    renderSessionInsights(state.sessionInsights);
  }
  const requestId = ++state.explanationRequestId;

  const url = forceRefresh
    ? "/api/change-explanation/refresh"
    : `/api/change-explanation?sessionPath=${encodeURIComponent(
        state.selectedPath
      )}&filePath=${encodeURIComponent(state.selectedImpactPath)}`;

  const payload = forceRefresh
    ? await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionPath: state.selectedPath,
          filePath: state.selectedImpactPath
        })
      }).then((response) => {
        if (!response.ok) {
          throw new Error(`request_failed:${response.status}`);
        }
        return response.json();
      })
    : await fetchJson(url);

  if (
    requestId !== state.explanationRequestId ||
    selectedExplanationKey() !== explanationKey
  ) {
    return;
  }

  state.changeExplanation = payload;
  state.explanationSelectionKey = explanationKey;
  state.explanationLoadingKey = null;
  state.explanationCache.set(explanationKey, payload);
  renderArchitecture(state.architecture);
  if (state.sessionInsights) {
    renderSessionInsights(state.sessionInsights);
  }
}

function renderSummary(summary) {
  if (!summary) {
    els.sessionStatus.textContent = "no session";
    els.sessionSummary.textContent = "No session selected.";
    renderMetricLines(els.deliveryLines, [["files", "0"], ["validation", "0 commands"]]);
    renderMetricLines(els.efficiencyLines, [["user turns", "0"], ["retry loops", "0"], ["wall time", "0s"]]);
    renderMetricLines(els.costLines, [["tokens", "0"], ["input", "0"], ["output", "0"]]);
    renderAnnotations(null);
    return;
  }

  els.sessionStatus.textContent = summary.status || "unknown";
  els.sessionSummary.textContent =
    summary.sessionSummary || "No summary is available for this session.";
  renderMetricLines(els.deliveryLines, [
    ["files changed", formatNumber(summary.changedFiles?.length || 0)],
    ["validation cmds", formatNumber(summary.validationCommands?.length || 0)],
    ["tool calls", formatNumber(summary.toolCallCount || 0)],
    ["failed cmds", formatNumber(summary.failedCommandCount || 0)]
  ]);
  renderMetricLines(els.efficiencyLines, [
    ["user turns", formatNumber(summary.userIterations || 0)],
    ["retry loops", formatNumber(summary.agentRetryLoops || 0)],
    ["wall time", `${formatNumber(summary.wallClockSeconds || 0)}s`]
  ]);
  renderMetricLines(els.costLines, [
    ["total tokens", formatNumber(summary.tokenTotals?.totalTokens || 0)],
    ["input", formatNumber(summary.tokenTotals?.inputTokens || 0)],
    ["cached", formatNumber(summary.tokenTotals?.cachedInputTokens || 0)],
    ["output", formatNumber(summary.tokenTotals?.outputTokens || 0)],
    ["reasoning", formatNumber(summary.tokenTotals?.reasoningOutputTokens || 0)]
  ]);
  renderAnnotations(summary);
}

function createSessionTitle(session) {
  const summary = String(session.sessionSummary || "").trim();
  if (!summary) {
    return shortPath(session.sourcePath);
  }

  const sentence =
    summary.match(/^(.+?)(?:[.!?](?:\s+|$)|$)/)?.[1]?.trim() || summary;
  const words = sentence.split(/\s+/).slice(0, 8).join(" ");
  return words.length < sentence.length ? `${words}...` : words;
}

function sessionStatusClass(status) {
  const normalized = String(status || "").toLowerCase();
  if (["failed", "error", "aborted"].includes(normalized)) {
    return "fail";
  }
  if (["running", "in_progress", "active"].includes(normalized)) {
    return "ok";
  }
  return "";
}

function filteredSessions() {
  const query = state.sessionSearchQuery.trim().toLowerCase();
  if (!query) {
    return state.sessions;
  }

  return state.sessions.filter((session) => {
    const haystack = [
      session.sessionSummary,
      session.sourcePath,
      session.status,
      session.sessionId,
      shortPath(session.sourcePath)
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();

    return haystack.includes(query);
  });
}

function renderSessions() {
  const visibleSessions = filteredSessions();

  if (state.sessions.length === 0) {
    els.sessionList.innerHTML = `
      <li class="session-item">
        <button class="session-button" type="button" disabled>
          <p class="session-title">No local sessions found</p>
          <p class="session-path">~/.codex/sessions</p>
        </button>
      </li>
    `;
    els.sessionMoreShell.hidden = true;
    return;
  }

  if (visibleSessions.length === 0) {
    els.sessionList.innerHTML = `
      <li class="session-item">
        <button class="session-button" type="button" disabled>
          <p class="session-title">No matching sessions</p>
          <p class="session-path">Adjust the search filter.</p>
        </button>
      </li>
    `;
    els.sessionMoreShell.hidden = true;
    return;
  }

  const renderedSessions = visibleSessions.slice(0, state.visibleSessionCount);
  const remainingCount = Math.max(
    0,
    visibleSessions.length - renderedSessions.length
  );

  els.sessionList.innerHTML = renderedSessions
    .map((session) => {
      const isActive = session.sourcePath === state.selectedPath;
      return `
        <li class="session-item">
          <button
            type="button"
            class="session-button ${isActive ? "active" : ""}"
            data-path="${escapeHtml(session.sourcePath)}"
          >
            <div class="session-topline">
              <p class="session-title">${escapeHtml(createSessionTitle(session))}</p>
              <span class="session-status-pill ${sessionStatusClass(session.status)}">
                ${escapeHtml(session.status || "unknown")}
              </span>
            </div>
            <p class="session-path" title="${escapeHtml(session.sourcePath)}">
              ${escapeHtml(shortPath(session.sourcePath))}
            </p>
            <p class="session-summary">${escapeHtml(
              session.sessionSummary || "No summary available."
            )}</p>
            <div class="session-stats">
              <span>${formatTimestamp(session.lastEventAt)}</span>
              <span>turns ${formatNumber(session.userIterations || 0)}</span>
              <span>loops ${formatNumber(session.agentRetryLoops || 0)}</span>
              <span>tok ${formatNumber(session.tokenTotals?.totalTokens || 0)}</span>
            </div>
          </button>
        </li>
      `;
    })
    .join("");

  for (const button of els.sessionList.querySelectorAll(".session-button[data-path]")) {
    button.addEventListener("click", () => {
      state.selectedPath = button.dataset.path;
      state.selectedImpactPath = null;
      state.visibleTimelineCount = TIMELINE_PAGE_SIZE;
      state.timelineExpanded = false;
      setSessionRailOpen(false);
      clearChangeExplanationState();
      clearSessionInsightsState();
      writePersistedDashboardState();
      renderSessions();
      void refreshSelectedSession({
        refreshExplanation: state.autoRefreshExplanation,
        refreshInsights: false
      });
    });
  }

  els.sessionMoreShell.hidden = remainingCount === 0;
  els.showMoreSessions.textContent = `show ${Math.min(
    SESSION_PAGE_SIZE,
    remainingCount
  )} more`;
}

function eventKindClass(event) {
  if (event.kind === "annotation" && event.severity === "warning") {
    return "event-kind warning";
  }
  if (event.failed) {
    return "event-kind failed";
  }
  return "event-kind";
}

function eventText(event) {
  switch (event.kind) {
    case "user_message":
    case "assistant_message":
      return event.text || "(empty message)";
    case "tool_call":
      return event.command || event.toolName || event.inputPreview || "(tool call)";
    case "tool_result":
      return event.outputPreview || "(tool output)";
    case "command_execution":
      return event.command || "(command)";
    case "file_change":
      return `${event.operation} ${event.path}`;
    case "token_usage":
      return `+${formatNumber(event.delta?.totalTokens || 0)} tokens | total ${formatNumber(event.totals?.totalTokens || 0)}`;
    case "annotation":
      return event.message || event.ruleId;
    case "reasoning":
      return event.encrypted ? "Encrypted reasoning payload" : "Reasoning trace";
    case "task_completed":
      return event.lastAgentMessage || "Task completed";
    default:
      return JSON.stringify(event.payload ?? event, null, 2);
  }
}

function eventMeta(event) {
  const left =
    event.callId ||
    event.turnId ||
    event.ruleId ||
    event.sourceEventType ||
    "event";
  const right = event.exitCode != null ? `exit ${event.exitCode}` : event.id;
  return [left, right];
}

function renderTimeline(events) {
  syncTimelineUi();

  if (!state.timelineExpanded) {
    els.timelineList.innerHTML = "";
    return;
  }

  if (!events || events.length === 0) {
    els.timelineList.innerHTML = `
      <li class="timeline-item">
        <div class="event-head">
          <span class="event-kind">idle</span>
          <span class="event-time">--</span>
        </div>
        <p class="event-body">No events available for the selected session.</p>
      </li>
    `;
    els.timelineMoreShell.hidden = true;
    return;
  }

  const orderedEvents = events.slice().reverse();
  const visibleEvents = orderedEvents.slice(0, state.visibleTimelineCount);
  const remainingCount = Math.max(0, orderedEvents.length - visibleEvents.length);

  els.timelineList.innerHTML = visibleEvents
    .map((event) => {
      const [leftMeta, rightMeta] = eventMeta(event);
      return `
        <li class="timeline-item">
          <div class="event-head">
            <span class="${eventKindClass(event)}">${escapeHtml(event.kind)}</span>
            <span class="event-time">${formatTimestamp(event.timestamp)}</span>
          </div>
          <p class="event-body">${escapeHtml(eventText(event))}</p>
          <div class="event-meta-row">
            <span>${escapeHtml(leftMeta)}</span>
            <span>${escapeHtml(rightMeta)}</span>
          </div>
        </li>
      `;
    })
    .join("");

  els.timelineMoreShell.hidden = remainingCount === 0;
  els.showMoreTimeline.textContent = `show ${Math.min(
    TIMELINE_PAGE_SIZE,
    remainingCount
  )} more turns`;
}

async function refreshSessions() {
  const data = await fetchJson("/api/sessions?limit=20");
  state.sessions = data.sessions || [];
  const selectedPathStillExists = state.sessions.some(
    (session) => session.sourcePath === state.selectedPath
  );
  if (!selectedPathStillExists) {
    state.selectedPath = null;
  }
  if (!state.selectedPath && state.sessions.length > 0) {
    state.selectedPath = state.sessions[0].sourcePath;
  }
  writePersistedDashboardState();
  renderSessions();
}

async function refreshSelectedSession(options = {}) {
  const refreshExplanation = Boolean(options.refreshExplanation);
  const refreshInsights = Boolean(options.refreshInsights);

  if (!state.selectedPath) {
    state.timelineEvents = [];
    state.timelineExpanded = false;
    renderSummary(null);
    renderArchitectureEmpty("No session selected.");
    renderSessionInsights(null);
    state.visibleTimelineCount = TIMELINE_PAGE_SIZE;
    renderTimeline([]);
    els.selectedPath.textContent = "";
    return;
  }

  const [data, architecture] = await Promise.all([
    fetchJson(
      `/api/session?path=${encodeURIComponent(state.selectedPath)}&limit=250`
    ),
    fetchJson(`/api/architecture?path=${encodeURIComponent(state.selectedPath)}`)
  ]);

  state.timelineEvents = data.events || [];
  els.selectedPath.textContent = shortPath(data.sourcePath);
  renderSummary(data.summary);
  renderArchitecture(architecture);
  if (refreshExplanation) {
    await refreshChangeExplanation();
  }
  if (refreshInsights) {
    await refreshSessionInsights(data.summary);
  } else {
    syncSessionInsights(data.summary);
  }
  renderTimeline(state.timelineEvents);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

async function refreshAll(options = {}) {
  try {
    await refreshSessions();
    await refreshSelectedSession({
      refreshExplanation:
        Boolean(options.refreshExplanation) || state.autoRefreshExplanation,
      refreshInsights: Boolean(options.refreshInsights)
    });
    setConnectionState("ok", "manual");
  } catch (error) {
    setConnectionState("fail", "offline");
    console.error(error);
  }
}

els.reloadSessions.addEventListener("click", () => {
  void refreshAll();
});

els.toggleSessionRail.addEventListener("click", () => {
  setSessionRailOpen(!state.sessionRailOpen);
});

els.closeSessionRail.addEventListener("click", () => {
  setSessionRailOpen(false);
});

els.sessionRailBackdrop.addEventListener("click", () => {
  setSessionRailOpen(false);
});

els.sessionSearchForm.addEventListener("submit", (event) => {
  event.preventDefault();
});

els.sessionSearch.addEventListener("input", () => {
  state.sessionSearchQuery = els.sessionSearch.value;
  state.visibleSessionCount = SESSION_PAGE_SIZE;
  renderSessions();
});

els.showMoreSessions.addEventListener("click", () => {
  state.visibleSessionCount += SESSION_PAGE_SIZE;
  renderSessions();
});

els.showMoreTimeline.addEventListener("click", () => {
  state.visibleTimelineCount += TIMELINE_PAGE_SIZE;
  renderTimeline(state.timelineEvents);
});

els.refreshInsights.addEventListener("click", () => {
  void refreshSelectedSession({ refreshInsights: true }).catch((error) => {
    setConnectionState("fail", "offline");
    console.error(error);
  });
});

els.architectureMap.addEventListener("click", (event) => {
  const reviewButton = event.target.closest(".arch-review-item[data-impact-path]");
  if (reviewButton) {
    const filePath = reviewButton.dataset.impactPath;
    const isSamePath = state.selectedImpactPath === filePath;

    if (isSamePath) {
      state.selectedImpactPath = null;
      clearChangeExplanationState();
      renderArchitecture(state.architecture);
      return;
    }

    clearChangeExplanationState();
    state.selectedImpactPath = filePath;
    renderArchitecture(state.architecture);
    if (state.autoRefreshExplanation) {
      void refreshChangeExplanation().catch((error) => {
        setConnectionState("fail", "offline");
        console.error(error);
      });
    }
    return;
  }

  if (event.target.closest(".inline-toggle-timeline")) {
    state.timelineExpanded = !state.timelineExpanded;
    renderArchitecture(state.architecture);
    renderTimeline(state.timelineEvents);
    return;
  }

  if (event.target.closest(".inline-toggle-auto-explanation")) {
    state.autoRefreshExplanation = !state.autoRefreshExplanation;
    renderArchitecture(state.architecture);
    if (state.autoRefreshExplanation && state.selectedImpactPath) {
      void refreshChangeExplanation().catch((error) => {
        setConnectionState("fail", "offline");
        console.error(error);
      });
    }
    return;
  }

  if (event.target.closest(".inline-refresh-explanation")) {
    void refreshChangeExplanation(true).catch((error) => {
      setConnectionState("fail", "offline");
      console.error(error);
    });
  }
});

syncExplanationRefreshUi();
syncSessionRailUi();
syncTimelineUi();
hydratePersistedDashboardState();
await refreshAll();
