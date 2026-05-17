import {
  hasOpenAiApiKey,
  requestOpenAiJson,
  setOpenAiJsonClientForTests
} from "./openai-json.js";

const CODEX_MODEL = process.env.MR_ANDERSON_CODEX_MODEL || "gpt-5.1-codex-mini";
const MODEL_REASONING_EFFORT =
  process.env.MR_ANDERSON_CODEX_REASONING_EFFORT || "medium";

const FINAL_EXPLANATION_SCHEMA = {
  type: "object",
  properties: {
    fileRole: { type: "string" },
    whatChanged: { type: "string" },
    runtimeInteraction: { type: "string" },
    downstreamImpact: { type: "string" },
    testAndRiskNotes: { type: "string" },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    evidenceRefs: {
      type: "array",
      items: { type: "string" }
    }
  },
  required: [
    "fileRole",
    "whatChanged",
    "runtimeInteraction",
    "downstreamImpact",
    "testAndRiskNotes",
    "confidence",
    "evidenceRefs"
  ],
  additionalProperties: false
};

const EXPLANATION_PROMPT = `
You are a code review explainer for a clicked file in an architecture map.
Use only the provided evidence digest. Do not run commands. Do not invent imports, runtime paths, or validation coverage that are not present.
Return concise developer-facing prose for:
- what the file is responsible for
- what changed in this session
- how it participates in runtime flow
- what downstream surfaces are affected
- what validation or risk signals matter
Keep uncertainty explicit and cite only the most relevant evidence refs.
`.trim();

function shouldUseLiveCodex() {
  return hasOpenAiApiKey();
}

function parseModelJsonText(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) {
    return null;
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    // Codex can still wrap JSON in prose or fences in edge cases.
  }

  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(unfenced);
  } catch {
    // Fall through to extracting the outermost JSON object.
  }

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

function normalizeConfidence(value) {
  return ["high", "medium", "low"].includes(value) ? value : "medium";
}

function normalizeEvidenceRefs(value) {
  return Array.isArray(value)
    ? value.map((item) => String(item || "")).filter(Boolean).slice(0, 12)
    : [];
}

function buildExplanationDigest(evidencePacket) {
  return {
    filePath: evidencePacket.filePath,
    subsystem: evidencePacket.subsystem,
    graphContext: evidencePacket.graphContext,
    sessionSummary: evidencePacket.sessionSummary,
    sessionMetrics: evidencePacket.sessionMetrics,
    evidence: evidencePacket.evidence
  };
}

function hydrateEvidence(evidencePacket, evidenceRefs) {
  const byRef = new Map((evidencePacket.evidence || []).map((item) => [item.ref, item]));
  const selected = evidenceRefs
    .map((ref) => byRef.get(ref))
    .filter(Boolean)
    .slice(0, 8);
  return selected.length > 0 ? selected : (evidencePacket.evidence || []).slice(0, 8);
}

export function setCodexFactoryForTests(nextFactory) {
  setOpenAiJsonClientForTests(
    nextFactory
      ? async ({ prompt }) => {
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
            model: CODEX_MODEL,
            modelReasoningEffort: MODEL_REASONING_EFFORT
          });
          const turn = await thread.run(prompt, {
            outputSchema: FINAL_EXPLANATION_SCHEMA
          });
          return parseModelJsonText(turn.finalResponse);
        }
      : undefined
  );
}

export async function requestCodexExplanation(evidencePacket) {
  if (!shouldUseLiveCodex()) {
    return null;
  }

  try {
    const explanation = await requestOpenAiJson({
      prompt: `${EXPLANATION_PROMPT}\n\nEvidence digest:\n${JSON.stringify(
        buildExplanationDigest(evidencePacket)
      )}`,
      schema: FINAL_EXPLANATION_SCHEMA,
      schemaName: "change_explanation",
      model: CODEX_MODEL,
      reasoningEffort: MODEL_REASONING_EFFORT
    });

    if (!explanation) {
      return null;
    }

    return {
      fileRole: String(explanation.fileRole || ""),
      whatChanged: String(explanation.whatChanged || ""),
      runtimeInteraction: String(explanation.runtimeInteraction || ""),
      downstreamImpact: String(explanation.downstreamImpact || ""),
      testAndRiskNotes: String(explanation.testAndRiskNotes || ""),
      confidence: normalizeConfidence(explanation.confidence || "medium"),
      evidence: hydrateEvidence(
        evidencePacket,
        normalizeEvidenceRefs(explanation.evidenceRefs)
      )
    };
  } catch (error) {
    console.error(
      "change explanation generation failed:",
      error instanceof Error ? error.message : error
    );
    return null;
  }
}
