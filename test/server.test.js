import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createDashboardServer } from "../src/server/dashboard-server.js";

test("serves latest session summary and static dashboard shell", async () => {
  const originalApiKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;

  const root = await mkdtemp(path.join(tmpdir(), "mr-anderson-"));
  const sessionDir = path.join(root, "04", "03");
  await mkdir(sessionDir, { recursive: true });
  const sessionPath = path.join(
    sessionDir,
    "rollout-2026-04-03T22-30-20-test.jsonl"
  );
  await writeFile(
    sessionPath,
    [
      JSON.stringify({
        timestamp: "2026-04-04T04:30:20.228Z",
        type: "session_meta",
        payload: {
          id: "session-1",
          timestamp: "2026-04-04T04:30:20.228Z",
          cwd: "/repo",
          cli_version: "0.117.0"
        }
      }),
      JSON.stringify({
        timestamp: "2026-04-04T04:31:20.228Z",
        type: "event_msg",
        payload: {
          type: "user_message",
          message: "Build dashboard"
        }
      })
    ].join("\n"),
    "utf8"
  );

  const server = createDashboardServer({ sessionsRoot: root });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const apiResponse = await fetch(`${baseUrl}/api/sessions/latest`);
  const apiPayload = await apiResponse.json();
  assert.equal(apiResponse.status, 200);
  assert.equal(apiPayload.summary.sessionId, "session-1");
  assert.equal(apiPayload.events.some((event) => event.kind === "user_message"), true);

  const snapshotResponse = await fetch(
    `${baseUrl}/api/session?path=${encodeURIComponent(sessionPath)}&limit=50`
  );
  const snapshotPayload = await snapshotResponse.json();
  assert.equal(snapshotResponse.status, 200);
  assert.equal(snapshotPayload.sourcePath, sessionPath);
  assert.equal(snapshotPayload.summary.userIterations, 1);

  const architectureResponse = await fetch(
    `${baseUrl}/api/architecture?path=${encodeURIComponent(sessionPath)}`
  );
  const architecturePayload = await architectureResponse.json();
  assert.equal(architectureResponse.status, 200);
  assert.equal(architecturePayload.sessionId, "session-1");

  const insightsResponse = await fetch(
    `${baseUrl}/api/session-insights?path=${encodeURIComponent(sessionPath)}`
  );
  const insightsPayload = await insightsResponse.json();
  assert.equal(insightsResponse.status, 200);
  assert.equal(insightsPayload.sessionPath, sessionPath);
  assert.equal(Array.isArray(insightsPayload.timeline), true);

  const explanationResponse = await fetch(
    `${baseUrl}/api/change-explanation?sessionPath=${encodeURIComponent(
      sessionPath
    )}&filePath=${encodeURIComponent("rollout-2026-04-03T22-30-20-test.jsonl")}`
  );
  const explanationPayload = await explanationResponse.json();
  assert.equal(explanationResponse.status, 200);
  assert.equal(explanationPayload.explanation, null);
  assert.equal(Array.isArray(explanationPayload.evidence), true);

  const actionResponse = await fetch(`${baseUrl}/api/session-action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionPath,
      actionType: "run_command",
      actionPayload: { command: "npm test" }
    })
  });
  const actionPayload = await actionResponse.json();
  assert.equal(actionResponse.status, 200);
  assert.equal(actionPayload.command, "npm test");
  assert.equal(typeof actionPayload.output, "string");

  const htmlResponse = await fetch(`${baseUrl}/`);
  const html = await htmlResponse.text();
  assert.equal(htmlResponse.status, 200);
  assert.equal(html.includes("Architecture Map"), true);
  assert.equal(html.includes("auto off"), false);
  assert.equal(html.includes("show session timeline"), false);
  assert.equal(html.includes("mr-anderson // local codex observability"), true);
  assert.equal(html.includes("Search sessions"), true);

  const missingResponse = await fetch(`${baseUrl}/prompts.json`);
  const missingPayload = await missingResponse.json();
  assert.equal(missingResponse.status, 404);
  assert.deepEqual(missingPayload, { error: "not_found" });

  await new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });

  if (originalApiKey) {
    process.env.OPENAI_API_KEY = originalApiKey;
  }
});
