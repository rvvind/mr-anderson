import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  findLatestSessionFile,
  findSessionFiles
} from "../src/parser/session-index.js";

test("filters SDK-generated Codex sessions from user session discovery", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mr-anderson-session-index-"));
  const sessionDir = path.join(root, "04", "04");
  await mkdir(sessionDir, { recursive: true });

  const userSessionPath = path.join(
    sessionDir,
    "rollout-2026-04-04T01-00-00-user.jsonl"
  );
  const sdkSessionPath = path.join(
    sessionDir,
    "rollout-2026-04-04T01-56-20-sdk.jsonl"
  );

  await writeFile(
    userSessionPath,
    JSON.stringify({
      timestamp: "2026-04-04T07:00:00.000Z",
      type: "session_meta",
      payload: {
        id: "user-session",
        timestamp: "2026-04-04T07:00:00.000Z",
        cwd: "/repo",
        cli_version: "0.118.0",
        source: "cli"
      }
    }),
    "utf8"
  );

  await writeFile(
    sdkSessionPath,
    JSON.stringify({
      timestamp: "2026-04-04T07:56:21.672Z",
      type: "session_meta",
      payload: {
        id: "sdk-session",
        timestamp: "2026-04-04T07:56:20.927Z",
        cwd: "/repo",
        originator: "codex_sdk_ts",
        cli_version: "0.118.0",
        source: "exec"
      }
    }),
    "utf8"
  );

  const files = await findSessionFiles(root);
  assert.deepEqual(
    files.map((file) => path.basename(file.path)),
    ["rollout-2026-04-04T01-00-00-user.jsonl"]
  );

  const latest = await findLatestSessionFile(root);
  assert.equal(path.basename(latest.path), "rollout-2026-04-04T01-00-00-user.jsonl");
});
