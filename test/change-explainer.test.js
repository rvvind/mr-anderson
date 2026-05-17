import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildChangeExplanation } from "../src/analysis/change-explainer.js";
import { setCodexFactoryForTests } from "../src/analysis/codex-orchestrator.js";

async function writeFixtureRepo() {
  const root = await mkdtemp(path.join(tmpdir(), "mr-anderson-explain-"));
  const repoRoot = path.join(root, "repo");
  const sessionDir = path.join(root, "sessions", "04", "04");
  await mkdir(path.join(repoRoot, "src", "parser"), { recursive: true });
  await mkdir(path.join(repoRoot, "test"), { recursive: true });
  await mkdir(sessionDir, { recursive: true });

  await writeFile(
    path.join(repoRoot, "src", "parser", "normalize.js"),
    "export function normalizeCodexJsonlLine(line) { return JSON.parse(line); }\n",
    "utf8"
  );
  await writeFile(
    path.join(repoRoot, "test", "normalize.test.js"),
    "import { normalizeCodexJsonlLine } from '../src/parser/normalize.js';\nexport { normalizeCodexJsonlLine };\n",
    "utf8"
  );

  const sessionPath = path.join(sessionDir, "rollout-test.jsonl");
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
          message: "Explain parser changes."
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
            "*** Begin Patch\n*** Update File: src/parser/normalize.js\n+export function normalizeCodexJsonlLine(line) { return JSON.parse(line); }\n*** End Patch\n"
        }
      })
    ].join("\n"),
    "utf8"
  );

  return { sessionPath };
}

test("returns no generated explanation when OpenAI is unavailable", async () => {
  const originalApiKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  setCodexFactoryForTests(() => ({
    startThread() {
      throw new Error("codex unavailable");
    }
  }));
  const { sessionPath } = await writeFixtureRepo();

  try {
    const payload = await buildChangeExplanation(
      sessionPath,
      "src/parser/normalize.js",
      { forceRefresh: true }
    );

    assert.equal(payload.filePath, "src/parser/normalize.js");
    assert.equal(payload.subsystem.id, "analysis");
    assert.equal(payload.explanation, null);
    assert.equal(payload.evidence.some((item) => item.kind === "diff"), true);
    assert.equal(
      payload.graphContext.relatedTests.includes("test/normalize.test.js"),
      true
    );
  } finally {
    setCodexFactoryForTests(undefined);
    if (originalApiKey) {
      process.env.OPENAI_API_KEY = originalApiKey;
    }
  }
});

test("uses injected OpenAI explanations in tests without a local Codex binary", async () => {
  const originalApiKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  let codexOptions;
  const prompts = [];
  let runCount = 0;

  const { sessionPath } = await writeFixtureRepo();

  setCodexFactoryForTests((options) => {
    codexOptions = options;
    return {
      startThread() {
        return {
          async run(prompt) {
            runCount += 1;
            prompts.push(prompt);

            return {
              finalResponse: JSON.stringify({
                fileRole: "OpenAI parser role",
                whatChanged: "OpenAI parser change summary",
                runtimeInteraction: "OpenAI runtime summary",
                downstreamImpact: "OpenAI impact summary",
                testAndRiskNotes: "OpenAI test summary",
                confidence: "high",
                evidenceRefs: [
                  "current_file:src/parser/normalize.js",
                  "response_item.custom_tool_call:call_1"
                ]
              }),
              items: [],
              usage: null
            };
          }
        };
      }
    };
  });

  const openAiPayload = await buildChangeExplanation(
    sessionPath,
    "src/parser/normalize.js",
    { forceRefresh: true }
  );

  assert.equal(codexOptions, undefined);
  assert.equal(runCount, 1);
  assert.equal(prompts[0].includes("Evidence digest"), true);
  assert.equal(prompts[0].includes("Code Cartographer Agent"), false);
  assert.equal(prompts[0].includes("Change Forensics Agent"), false);
  assert.equal(openAiPayload.explanation.fileRole, "OpenAI parser role");
  assert.equal(openAiPayload.explanation.whatChanged, "OpenAI parser change summary");
  assert.equal(openAiPayload.evidence[0].ref, "current_file:src/parser/normalize.js");

  setCodexFactoryForTests(undefined);
  if (originalApiKey) {
    process.env.OPENAI_API_KEY = originalApiKey;
  } else {
    delete process.env.OPENAI_API_KEY;
  }
});
