import { readFile } from "node:fs/promises";
import path from "node:path";
import { buildArchitectureMap } from "../architecture/graph.js";
import { readSessionFile } from "../parser/session-reader.js";

const MAX_SNIPPET_CHARS = 6000;
const MAX_DIFF_CHARS = 8000;

function toPosixPath(value) {
  return String(value || "").split(path.sep).join("/");
}

function normalizeRepoRelativePath(rootDir, filePath) {
  const normalizedPath = toPosixPath(filePath).replace(/^\/+/, "");
  const normalizedRoot = toPosixPath(rootDir || "").replace(/\/+$/, "");

  if (normalizedRoot && normalizedPath.startsWith(`${normalizedRoot}/`)) {
    return normalizedPath.slice(normalizedRoot.length + 1);
  }

  return normalizedPath;
}

function compactSnippet(content, maxChars = MAX_SNIPPET_CHARS) {
  const source = String(content || "").trim();
  if (source.length <= maxChars) {
    return source;
  }
  return `${source.slice(0, maxChars).trimEnd()}\n...`;
}

function parsePatchFilePath(line) {
  const match = line.match(
    /^\*\*\* (Add File|Update File|Delete File|Move to):\s+(.+)$/
  );
  return match ? match[2].trim() : null;
}

async function collectDiffEvidence(sessionPath, rootDir, filePath) {
  const content = await readFile(sessionPath, "utf8");
  const normalizedTarget = normalizeRepoRelativePath(rootDir, filePath);
  const evidence = [];

  for (const line of content.split("\n")) {
    if (!line.trim()) {
      continue;
    }

    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    if (
      entry.type === "response_item" &&
      entry.payload?.type === "custom_tool_call" &&
      entry.payload?.name === "apply_patch" &&
      typeof entry.payload?.input === "string"
    ) {
      const patchInput = entry.payload.input;
      const touchesTarget = patchInput
        .split("\n")
        .some(
          (patchLine) =>
            normalizeRepoRelativePath(rootDir, parsePatchFilePath(patchLine) || "") ===
            normalizedTarget
        );
      if (touchesTarget) {
        evidence.push({
          kind: "diff",
          ref: `response_item.custom_tool_call:${entry.payload.call_id || "apply_patch"}`,
          excerpt: compactSnippet(patchInput, MAX_DIFF_CHARS)
        });
      }
    }

    if (
      entry.type === "event_msg" &&
      entry.payload?.type === "patch_apply_end" &&
      entry.payload?.changes &&
      typeof entry.payload.changes === "object"
    ) {
      for (const [changedPath, change] of Object.entries(entry.payload.changes)) {
        if (
          normalizeRepoRelativePath(rootDir, changedPath) !== normalizedTarget ||
          !change ||
          typeof change !== "object"
        ) {
          continue;
        }

        const excerpt =
          typeof change.unified_diff === "string"
            ? change.unified_diff
            : typeof change.content === "string"
              ? change.content
              : JSON.stringify(change, null, 2);

        evidence.push({
          kind: "diff",
          ref: `event_msg.patch_apply_end:${entry.payload.call_id || "patch"}`,
          excerpt: compactSnippet(excerpt, MAX_DIFF_CHARS)
        });
      }
    }
  }

  return evidence.slice(-8);
}

function layerMetadata(architecture, layerId) {
  const layer = architecture.layers.find((candidate) => candidate.id === layerId);
  return {
    id: layer?.id || layerId || "analysis",
    label: layer?.label || layerId || "Analysis Core",
    role: layer?.description || "Code module in this workspace."
  };
}

function buildGraphContext(architecture, filePath) {
  const allFiles = architecture.layers.flatMap((layer) => layer.files || []);
  const selected = allFiles.find((file) => file.path === filePath) || null;
  const layerId = selected?.layerId || architecture.selectedImpact?.layerId || "analysis";

  return {
    subsystem: {
      ...layerMetadata(architecture, layerId),
      semanticRole:
        selected?.semanticRole ||
        architecture.selectedImpact?.semanticRole ||
        "Code module"
    },
    graphContext: {
      imports: selected?.imports || [],
      dependents: selected?.dependents || [],
      runtimeEdges: (architecture.runtimeEdges || [])
        .filter((edge) => (edge.sourceFiles || []).includes(filePath))
        .map(
          (edge) =>
            `${edge.fromLayer} -> ${edge.toLayer} (${(edge.reasons || []).join(", ")})`
        ),
      relatedTests: selected?.relatedTests || []
    }
  };
}

export async function buildChangeEvidencePacket(sessionPath, filePath) {
  const [{ summary }, architecture] = await Promise.all([
    readSessionFile(sessionPath),
    buildArchitectureMap(sessionPath)
  ]);

  const relativePath = normalizeRepoRelativePath(summary.cwd, filePath);
  const absolutePath = path.isAbsolute(filePath)
    ? filePath
    : path.join(summary.cwd || "", relativePath);

  let currentContent = "";
  try {
    currentContent = await readFile(absolutePath, "utf8");
  } catch {
    currentContent = "";
  }

  const diffEvidence = await collectDiffEvidence(
    sessionPath,
    summary.cwd,
    relativePath
  );
  const { subsystem, graphContext } = buildGraphContext(
    architecture,
    relativePath
  );

  const evidence = [
    ...diffEvidence,
    {
      kind: "snippet",
      ref: `current_file:${relativePath}`,
      excerpt: compactSnippet(currentContent)
    },
    {
      kind: "import",
      ref: `imports:${relativePath}`,
      excerpt:
        graphContext.imports.length > 0
          ? graphContext.imports.join("\n")
          : "No direct local imports detected."
    },
    {
      kind: "dependent",
      ref: `dependents:${relativePath}`,
      excerpt:
        graphContext.dependents.length > 0
          ? graphContext.dependents.join("\n")
          : "No direct local dependents detected."
    },
    {
      kind: "route",
      ref: `runtime:${relativePath}`,
      excerpt:
        graphContext.runtimeEdges.length > 0
          ? graphContext.runtimeEdges.join("\n")
          : "No runtime route edges inferred for this file."
    },
    {
      kind: "test",
      ref: `tests:${relativePath}`,
      excerpt:
        graphContext.relatedTests.length > 0
          ? graphContext.relatedTests.join("\n")
          : "No directly related tests detected."
    }
  ];

  return {
    repoRoot: summary.cwd || "",
    sessionPath,
    filePath: relativePath,
    absolutePath,
    subsystem,
    graphContext,
    sessionSummary: summary.sessionSummary,
    sessionMetrics: {
      userIterations: summary.userIterations,
      agentRetryLoops: summary.agentRetryLoops,
      validationCommandCount: summary.validationCommands.length,
      totalTokens: summary.tokenTotals.totalTokens
    },
    evidence
  };
}
