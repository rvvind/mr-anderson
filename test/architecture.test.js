import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildArchitectureMap } from "../src/architecture/graph.js";

test("builds a lane-based architecture map with changed-file impact", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mr-anderson-arch-"));
  await mkdir(path.join(root, "repo", "public"), { recursive: true });
  await mkdir(path.join(root, "repo", "src", "server"), { recursive: true });
  await mkdir(path.join(root, "repo", "src", "parser"), { recursive: true });
  await mkdir(path.join(root, "repo", "test"), { recursive: true });
  await mkdir(path.join(root, "sessions", "04", "03"), { recursive: true });

  const repoRoot = path.join(root, "repo");
  const sessionPath = path.join(
    root,
    "sessions",
    "04",
    "03",
    "rollout-2026-04-03T22-30-20-test.jsonl"
  );

  await writeFile(
    path.join(repoRoot, "public", "app.js"),
    "export async function loadGraph() { return fetch('/api/architecture'); }\n",
    "utf8"
  );
  await writeFile(
    path.join(repoRoot, "src", "server", "dashboard-server.js"),
    "import { readSessionFile } from '../parser/session-reader.js';\nconst route = '/api/architecture';\nexport { route, readSessionFile };\n",
    "utf8"
  );
  await writeFile(
    path.join(repoRoot, "src", "parser", "session-reader.js"),
    "export function readSessionFile() { return 'ok'; }\n",
    "utf8"
  );
  await writeFile(
    path.join(repoRoot, "test", "server.test.js"),
    "import { readSessionFile } from '../src/parser/session-reader.js';\nexport { readSessionFile };\n",
    "utf8"
  );
  await writeFile(
    sessionPath,
    [
      JSON.stringify({
        timestamp: "2026-04-04T00:00:00.000Z",
        type: "session_meta",
        payload: {
          id: "session-1",
          timestamp: "2026-04-04T00:00:00.000Z",
          cwd: repoRoot,
          cli_version: "0.117.0"
        }
      }),
      JSON.stringify({
        timestamp: "2026-04-04T00:00:01.000Z",
        type: "event_msg",
        payload: {
          type: "user_message",
          message: "Add architecture visualization."
        }
      }),
      JSON.stringify({
        timestamp: "2026-04-04T00:00:02.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          status: "completed",
          call_id: "call_1",
          name: "apply_patch",
          input:
            "*** Begin Patch\n*** Update File: public/app.js\n+export const value = 1;\n*** Update File: src/parser/session-reader.js\n+export const parser = 1;\n*** End Patch\n"
        }
      })
    ].join("\n"),
    "utf8"
  );

  const architecture = await buildArchitectureMap(sessionPath);
  const uiLayer = architecture.layers.find((layer) => layer.id === "ui");
  const serviceLayer = architecture.layers.find((layer) => layer.id === "service");
  const analysisLayer = architecture.layers.find((layer) => layer.id === "analysis");

  assert.equal(architecture.rootDir, repoRoot);
  assert.equal(uiLayer.changedCount, 1);
  assert.equal(serviceLayer.fileCount, 1);
  assert.equal(analysisLayer.changedCount, 1);
  assert.equal(
    architecture.runtimeEdges.some(
      (edge) =>
        edge.fromLayer === "ui" &&
        edge.toLayer === "service" &&
        edge.reasons.includes("/api/architecture")
    ),
    true
  );
  assert.equal(architecture.selectedImpact.path, "public/app.js");
  assert.equal(
    architecture.changedFiles.some((file) =>
      file.relatedTests.includes("test/server.test.js")
    ),
    true
  );
});
