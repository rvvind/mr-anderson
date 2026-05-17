import { createHash } from "node:crypto";
import { requestCodexExplanation } from "./codex-orchestrator.js";
import { buildChangeEvidencePacket } from "./change-evidence.js";

const explanationCache = new Map();
const explanationInFlight = new Map();
const DEFAULT_MODEL = "gpt-5.1-codex-mini";

function resolveProviderTag() {
  if (!process.env.OPENAI_API_KEY) {
    return `local-fallback:${process.env.MR_ANDERSON_CODEX_MODEL || DEFAULT_MODEL}`;
  }
  return `openai-api:${process.env.MR_ANDERSON_CODEX_MODEL || DEFAULT_MODEL}`;
}

function createCacheKey(evidencePacket, providerTag) {
  const stablePacket = {
    providerTag,
    sessionPath: evidencePacket.sessionPath,
    filePath: evidencePacket.filePath,
    subsystem: evidencePacket.subsystem,
    graphContext: evidencePacket.graphContext,
    validationCommandCount: evidencePacket.sessionMetrics?.validationCommandCount || 0,
    evidence: evidencePacket.evidence
  };
  const digest = createHash("sha256")
    .update(JSON.stringify(stablePacket))
    .digest("hex")
    .slice(0, 24);
  return `${evidencePacket.sessionPath}::${evidencePacket.filePath}::${digest}`;
}

export async function buildChangeExplanation(
  sessionPath,
  filePath,
  options = {}
) {
  const forceRefresh = Boolean(options.forceRefresh);
  const evidencePacket = await buildChangeEvidencePacket(sessionPath, filePath);
  const providerTag = resolveProviderTag();
  const cacheKey = createCacheKey(evidencePacket, providerTag);

  if (!forceRefresh && explanationCache.has(cacheKey)) {
    const explanation = explanationCache.get(cacheKey);
    return {
      sessionPath: evidencePacket.sessionPath,
      filePath: evidencePacket.filePath,
      subsystem: evidencePacket.subsystem,
      explanation,
      evidence: explanation?.evidence || evidencePacket.evidence.slice(0, 8),
      graphContext: evidencePacket.graphContext,
      cache: {
        hit: true,
        key: cacheKey,
        generatedAt: new Date().toISOString()
      }
    };
  }

  if (!forceRefresh && explanationInFlight.has(cacheKey)) {
    return explanationInFlight.get(cacheKey);
  }

  const task = (async () => {
    const explanation = await requestCodexExplanation(evidencePacket);
    explanationCache.set(cacheKey, explanation);

    return {
      sessionPath: evidencePacket.sessionPath,
      filePath: evidencePacket.filePath,
      subsystem: evidencePacket.subsystem,
      explanation,
      evidence: explanation?.evidence || evidencePacket.evidence.slice(0, 8),
      graphContext: evidencePacket.graphContext,
      cache: {
        hit: false,
        key: cacheKey,
        generatedAt: new Date().toISOString()
      }
    };
  })();

  if (!forceRefresh) {
    explanationInFlight.set(cacheKey, task);
    task.finally(() => {
      explanationInFlight.delete(cacheKey);
    });
  }

  return task;
}
