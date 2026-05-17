import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { readSessionFile } from "../parser/session-reader.js";

const MAX_FILES = 3000;
const IGNORED_DIRS = new Set([
  ".git",
  ".next",
  ".turbo",
  ".vite",
  "dist",
  "build",
  "coverage",
  "node_modules"
]);
const ANALYZED_EXTENSIONS = new Set([
  ".cjs",
  ".css",
  ".html",
  ".js",
  ".jsx",
  ".json",
  ".mjs",
  ".md",
  ".ts",
  ".tsx"
]);

const LAYERS = [
  {
    id: "ui",
    label: "UI",
    description: "Browser-facing screens, styles, and interaction code."
  },
  {
    id: "service",
    label: "Service/API",
    description: "HTTP handlers, server endpoints, and orchestration."
  },
  {
    id: "analysis",
    label: "Analysis Core",
    description: "Session parsing, architecture inference, and domain logic."
  },
  {
    id: "storage",
    label: "Storage/State",
    description: "Persistence, caches, local state, and generated artifacts."
  },
  {
    id: "tooling",
    label: "Tooling/QA",
    description: "CLI scripts, tests, docs, and project configuration."
  }
];

const LAYER_ORDER = new Map(LAYERS.map((layer, index) => [layer.id, index]));

function isAnalyzedFile(filePath) {
  return ANALYZED_EXTENSIONS.has(path.extname(filePath));
}

function toPosixPath(value) {
  return value.split(path.sep).join("/");
}

function unique(values) {
  return [...new Set(values)];
}

function classifyLayer(relativePath) {
  const normalized = toPosixPath(relativePath);
  if (/^(public|client|app|ui|frontend)\//.test(normalized)) {
    return "ui";
  }
  if (/^(src\/server|server|api|routes)\//.test(normalized)) {
    return "service";
  }
  if (/^(src\/parser|src\/architecture|parser|architecture|analysis)\//.test(normalized)) {
    return "analysis";
  }
  if (/(^|\/)(db|database|store|state|cache|sqlite|storage)(\/|\.|$)/.test(normalized)) {
    return "storage";
  }
  if (
    /^(test|tests|docs|scripts)\//.test(normalized) ||
    /^package(-lock)?\.json$/.test(normalized) ||
    /^\.impeccable\.md$/.test(normalized)
  ) {
    return "tooling";
  }
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(normalized)) {
    return "tooling";
  }
  return "analysis";
}

function inferSemanticRole(relativePath, content, layerId) {
  const normalized = toPosixPath(relativePath);
  const source = String(content || "");

  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(normalized)) {
    return "Automated test coverage";
  }
  if (/^docs\//.test(normalized) || /\.md$/.test(normalized)) {
    return "Product and architecture documentation";
  }
  if (/^package(-lock)?\.json$/.test(normalized)) {
    return "Package and script configuration";
  }
  if (/\.css$/.test(normalized)) {
    return "Visual styling and layout rules";
  }
  if (/\.html$/.test(normalized)) {
    return "Browser document shell";
  }
  if (/\bcreateServer\b/.test(source) || /\bresponse\.writeHead\b/.test(source)) {
    return "HTTP API and static asset serving";
  }
  if (/\bnormalizeCodexJsonlLine\b/.test(source) || /\bsessionSummary\b/.test(source)) {
    return "Codex session parsing and summarization";
  }
  if (/\bbuildArchitectureMap\b/.test(source) || /\binferRuntimeEdges\b/.test(source)) {
    return "Architecture graph inference";
  }
  if (/\breadSessionFile\b/.test(source) || /\bconsumeJsonlFile\b/.test(source)) {
    return "JSONL session ingestion";
  }
  if (/\bwatch\(/.test(source) || /\bSessionTailer\b/.test(source)) {
    return "Live session tailing";
  }
  if (
    /\bquerySelector\b/.test(source) ||
    /\baddEventListener\b/.test(source) ||
    /\bfetchJson\b/.test(source)
  ) {
    return "Browser dashboard interaction logic";
  }
  if (layerId === "ui") {
    return "Browser-facing UI module";
  }
  if (layerId === "service") {
    return "Service orchestration module";
  }
  if (layerId === "storage") {
    return "State or persistence module";
  }
  if (layerId === "tooling") {
    return "Project tooling artifact";
  }
  return "Core analysis module";
}

async function walkRepoFiles(rootDir) {
  const files = [];
  await walkDirectory(rootDir, "", files);
  return files;
}

async function walkDirectory(rootDir, relativeDir, files) {
  if (files.length >= MAX_FILES) {
    return;
  }

  const absoluteDir = path.join(rootDir, relativeDir);
  let entries;
  try {
    entries = await readdir(absoluteDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (files.length >= MAX_FILES) {
      return;
    }

    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      await walkDirectory(
        rootDir,
        relativeDir ? path.join(relativeDir, entry.name) : entry.name,
        files
      );
      continue;
    }

    if (!entry.isFile()) {
      continue;
    }

    const relativePath = relativeDir
      ? path.join(relativeDir, entry.name)
      : entry.name;
    if (!isAnalyzedFile(relativePath)) {
      continue;
    }

    files.push(toPosixPath(relativePath));
  }
}

function resolveImportPath(sourcePath, importPath, knownFiles) {
  if (!importPath.startsWith(".")) {
    return null;
  }

  const sourceDir = path.posix.dirname(sourcePath);
  const basePath = path.posix.normalize(path.posix.join(sourceDir, importPath));
  const candidates = [
    basePath,
    `${basePath}.js`,
    `${basePath}.jsx`,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.mjs`,
    `${basePath}.cjs`,
    `${basePath}.json`,
    `${basePath}/index.js`,
    `${basePath}/index.ts`,
    `${basePath}/index.tsx`
  ];

  return candidates.find((candidate) => knownFiles.has(candidate)) || null;
}

function extractImports(content, sourcePath, knownFiles) {
  const imports = [];
  const patterns = [
    /\bimport\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/g,
    /\bexport\s+[^'"]*?\s+from\s+["']([^"']+)["']/g,
    /\brequire\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g
  ];

  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      const resolved = resolveImportPath(sourcePath, match[1], knownFiles);
      if (resolved) {
        imports.push(resolved);
      }
    }
  }

  return unique(imports);
}

function extractRuntimeApiTargets(content) {
  const targets = [];
  for (const match of content.matchAll(/fetch\(\s*["'`]([^"'`]+)["'`]/g)) {
    if (match[1].startsWith("/api/")) {
      targets.push(match[1]);
    }
  }
  for (const match of content.matchAll(/url\.pathname\s*===\s*["'`]([^"'`]+)["'`]/g)) {
    targets.push(match[1]);
  }
  for (const match of content.matchAll(/url\.pathname\.startsWith\(\s*["'`]([^"'`]+)["'`]\s*\)/g)) {
    targets.push(`${match[1]}*`);
  }
  return unique(targets);
}

function inferRuntimeEdges(files) {
  const edges = new Map();

  function addEdge(fromLayer, toLayer, reason, sourcePath) {
    if (!fromLayer || !toLayer || fromLayer === toLayer) {
      return;
    }
    const key = `${fromLayer}->${toLayer}`;
    const current = edges.get(key) || {
      id: key,
      fromLayer,
      toLayer,
      reasons: new Set(),
      sourceFiles: new Set(),
      changed: false
    };
    current.reasons.add(reason);
    current.sourceFiles.add(sourcePath);
    edges.set(key, current);
  }

  for (const file of files) {
    for (const importedPath of file.imports) {
      const target = files.find((candidate) => candidate.path === importedPath);
      if (target) {
        addEdge(file.layerId, target.layerId, "module import", file.path);
      }
    }

    for (const route of file.runtimeApiTargets) {
      if (file.layerId === "ui" && route.startsWith("/api/")) {
        addEdge("ui", "service", route, file.path);
      }
      if (file.layerId === "service" && route.startsWith("/api/")) {
        addEdge("service", "analysis", route, file.path);
      }
    }
  }

  for (const edge of edges.values()) {
    edge.reasons = [...edge.reasons].slice(0, 6);
    edge.sourceFiles = [...edge.sourceFiles].slice(0, 12);
    edge.changed = edge.sourceFiles.some((sourcePath) => {
      const owner = files.find((file) => file.path === sourcePath);
      return owner?.changed;
    });
  }

  return [...edges.values()].sort((left, right) => {
    const orderDelta =
      LAYER_ORDER.get(left.fromLayer) - LAYER_ORDER.get(right.fromLayer);
    if (orderDelta !== 0) {
      return orderDelta;
    }
    return left.toLayer.localeCompare(right.toLayer);
  });
}

function buildImpactIndex(fileEntries) {
  const byPath = new Map(fileEntries.map((entry) => [entry.path, entry]));
  const dependentsByPath = new Map();

  for (const entry of fileEntries) {
    for (const importedPath of entry.imports) {
      const dependents = dependentsByPath.get(importedPath) || [];
      dependents.push(entry.path);
      dependentsByPath.set(importedPath, dependents);
    }
  }

  for (const entry of fileEntries) {
    entry.dependents = unique(dependentsByPath.get(entry.path) || []).sort();
    entry.imports = unique(entry.imports).sort();
    entry.relatedTests = fileEntries
      .filter(
        (candidate) =>
          candidate.layerId === "tooling" &&
          /\.(test|spec)\.[cm]?[jt]sx?$/.test(candidate.path) &&
          (candidate.imports.includes(entry.path) ||
            candidate.path.includes(path.posix.basename(entry.path).split(".")[0]))
      )
      .map((candidate) => candidate.path)
      .sort();
  }

  return byPath;
}

async function analyzeRepoGraph(summary) {
  const rootDir = summary.cwd;
  if (!rootDir) {
    return emptyArchitecture(summary, "No session cwd was available.");
  }

  let rootInfo;
  try {
    rootInfo = await stat(rootDir);
  } catch {
    return emptyArchitecture(summary, `Could not read repository root ${rootDir}.`);
  }

  if (!rootInfo.isDirectory()) {
    return emptyArchitecture(summary, `${rootDir} is not a directory.`);
  }

  const files = await walkRepoFiles(rootDir);
  const knownFiles = new Set(files);
  const changedPaths = new Set(
    (summary.changedFiles || []).map((change) => {
      if (change.path.startsWith(`${rootDir}/`)) {
        return toPosixPath(change.path.slice(rootDir.length + 1));
      }
      return toPosixPath(change.path.replace(/^\/+/, ""));
    })
  );

  const fileEntries = [];
  for (const relativePath of files) {
    const absolutePath = path.join(rootDir, relativePath);
    let content = "";
    try {
      content = await readFile(absolutePath, "utf8");
    } catch {
      content = "";
    }

    fileEntries.push({
      path: relativePath,
      layerId: classifyLayer(relativePath),
      semanticRole: inferSemanticRole(
        relativePath,
        content,
        classifyLayer(relativePath)
      ),
      changed: changedPaths.has(relativePath),
      imports: extractImports(content, relativePath, knownFiles),
      dependents: [],
      relatedTests: [],
      runtimeApiTargets: extractRuntimeApiTargets(content)
    });
  }

  const impactIndex = buildImpactIndex(fileEntries);
  const runtimeEdges = inferRuntimeEdges(fileEntries);
  const layers = LAYERS.map((layer) => {
    const layerFiles = fileEntries
      .filter((file) => file.layerId === layer.id)
      .sort((left, right) => {
        if (left.changed !== right.changed) {
          return left.changed ? -1 : 1;
        }
        const roleDelta = left.semanticRole.localeCompare(right.semanticRole);
        if (roleDelta !== 0) {
          return roleDelta;
        }
        return left.path.localeCompare(right.path);
      });

    return {
      ...layer,
      files: layerFiles,
      fileCount: layerFiles.length,
      changedCount: layerFiles.filter((file) => file.changed).length
    };
  });

  const changedFiles = [...changedPaths]
    .filter((filePath) => impactIndex.has(filePath))
    .sort()
    .map((filePath) => {
      const entry = impactIndex.get(filePath);
      return {
        path: entry.path,
        layerId: entry.layerId,
        semanticRole: entry.semanticRole,
        imports: entry.imports,
        dependents: entry.dependents,
        relatedTests: entry.relatedTests,
        runtimeApiTargets: entry.runtimeApiTargets
      };
    });

  const selectedPath = changedFiles[0]?.path || fileEntries[0]?.path || null;
  const selectedNode = selectedPath ? impactIndex.get(selectedPath) : null;

  return {
    rootDir,
    sessionId: summary.sessionId,
    sessionSummary: summary.sessionSummary,
    layers,
    runtimeEdges,
    changedFiles,
    selectedPath,
    selectedImpact: selectedNode
      ? {
          path: selectedNode.path,
          layerId: selectedNode.layerId,
          semanticRole: selectedNode.semanticRole,
          imports: selectedNode.imports,
          dependents: selectedNode.dependents,
          relatedTests: selectedNode.relatedTests,
          runtimeApiTargets: selectedNode.runtimeApiTargets
        }
      : null
  };
}

function emptyArchitecture(summary, reason) {
  return {
    rootDir: summary.cwd || null,
    sessionId: summary.sessionId || null,
    sessionSummary: summary.sessionSummary || "",
    layers: LAYERS.map((layer) => ({
      ...layer,
      files: [],
      fileCount: 0,
      changedCount: 0
    })),
    runtimeEdges: [],
    changedFiles: [],
    selectedPath: null,
    selectedImpact: null,
    reason
  };
}

export async function buildArchitectureMap(sessionPath) {
  const { summary } = await readSessionFile(sessionPath);
  return analyzeRepoGraph(summary);
}
