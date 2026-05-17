import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildSessionInsights,
  setSessionInsightsCodexFactoryForTests
} from "../src/analysis/session-insights.js";

test("builds deterministic session insights from normalized JSONL evidence", async () => {
  const originalApiKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  setSessionInsightsCodexFactoryForTests(() => ({
    startThread() {
      throw new Error("codex unavailable");
    }
  }));

  const root = await mkdtemp(path.join(tmpdir(), "mr-anderson-insights-"));
  const repoRoot = path.join(root, "repo");
  const sessionDir = path.join(root, "sessions", "04", "04");
  await mkdir(path.join(repoRoot, "src"), { recursive: true });
  await mkdir(sessionDir, { recursive: true });

  const sessionPath = path.join(sessionDir, "rollout-insights.jsonl");
  await writeFile(
    sessionPath,
    [
      JSON.stringify({
        timestamp: "2026-04-04T08:00:00.000Z",
        type: "session_meta",
        payload: {
          id: "session-insights-1",
          timestamp: "2026-04-04T08:00:00.000Z",
          cwd: repoRoot,
          cli_version: "0.118.0"
        }
      }),
      JSON.stringify({
        timestamp: "2026-04-04T08:00:01.000Z",
        type: "event_msg",
        payload: {
          type: "user_message",
          message: "Add parser coverage."
        }
      }),
      JSON.stringify({
        timestamp: "2026-04-04T08:00:02.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          status: "completed",
          call_id: "call_patch",
          name: "apply_patch",
          input:
            "*** Begin Patch\n*** Update File: src/parser.js\n+export const ok = true;\n*** End Patch\n"
        }
      }),
      JSON.stringify({
        timestamp: "2026-04-04T08:00:03.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "call_test",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "npm test" })
        }
      }),
      JSON.stringify({
        timestamp: "2026-04-04T08:00:04.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call_test",
          output:
            "Command: npm test\nWall time: 1.2 seconds\nProcess exited with code 0\nOriginal token count: 42\n"
        }
      }),
      JSON.stringify({
        timestamp: "2026-04-04T08:00:05.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 100,
              cached_input_tokens: 20,
              output_tokens: 30,
              reasoning_output_tokens: 10,
              total_tokens: 140
            }
          }
        }
      }),
      JSON.stringify({
        timestamp: "2026-04-04T08:00:06.000Z",
        type: "event_msg",
        payload: {
          type: "task_complete",
          last_agent_message: "Implemented parser coverage",
          turn_id: "turn-1"
        }
      })
    ].join("\n"),
    "utf8"
  );

  try {
    const payload = await buildSessionInsights(sessionPath, {
      forceRefresh: true
    });

    assert.equal(payload.sessionPath, sessionPath);
    assert.match(payload.headline, /Add parser coverage/i);
    assert.match(payload.overview, /parser coverage|src\/parser\.js/i);
    assert.equal(payload.timeline.length >= 1, true);
    assert.equal(payload.timeline[0].files.includes("src/parser.js"), true);
    assert.equal(Array.isArray(payload.quality.bullets), true);
    assert.equal(Array.isArray(payload.coverage.bullets), true);
    assert.equal(Array.isArray(payload.nextSteps), true);
  } finally {
    setSessionInsightsCodexFactoryForTests(undefined);
    if (originalApiKey) {
      process.env.OPENAI_API_KEY = originalApiKey;
    }
  }
});

test("uses one Codex synthesis call with a compact digest", async () => {
  const originalApiKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;

  const runs = [];
  setSessionInsightsCodexFactoryForTests(() => ({
    startThread() {
      return {
        async run(prompt, options) {
          runs.push({ prompt, options });
          return {
            finalResponse: JSON.stringify({
              headline: "Codex synthesized headline",
              overview: "Codex synthesized overview",
              timeline: [
                {
                  timestamp: "2026-04-04T08:00:01.000Z",
                  title: "User asked for parser coverage",
                  narrative: "Touched parser code and ran npm test.",
                  files: ["src/parser.js"],
                  tags: ["delivery", "coverage", "quality"],
                  evidenceRefs: ["turn-1", "call_test"]
                }
              ],
              quality: {
                summary: "Quality summary",
                bullets: ["Validation ran."],
                confidence: "high",
                evidenceRefs: ["call_test"]
              },
              coverage: {
                summary: "Coverage summary",
                bullets: ["Parser test signal exists."],
                confidence: "medium",
                evidenceRefs: ["src/parser.js"]
              },
              cost: {
                summary: "Cost summary",
                bullets: ["Token use stayed bounded."],
                confidence: "medium",
                evidenceRefs: ["token_spike"]
              },
              time: {
                summary: "Time summary",
                bullets: ["No significant idle gaps."],
                confidence: "medium",
                evidenceRefs: ["turn-1"]
              },
              nextSteps: [
                {
                  id: "run-tests",
                  label: "Run npm test",
                  rationale: "Confirm parser behavior stays green.",
                  actionType: "run_command",
                  actionPayload: {
                    command: "npm test",
                    filePath: null,
                    prompt: null
                  },
                  safety: "safe",
                  evidenceRefs: ["call_test"]
                }
              ]
            })
          };
        }
      };
    }
  }));

  const root = await mkdtemp(path.join(tmpdir(), "mr-anderson-insights-live-"));
  const repoRoot = path.join(root, "repo");
  const sessionDir = path.join(root, "sessions", "04", "04");
  await mkdir(path.join(repoRoot, "src"), { recursive: true });
  await mkdir(sessionDir, { recursive: true });

  const sessionPath = path.join(sessionDir, "rollout-insights-live.jsonl");
  await writeFile(
    sessionPath,
    [
      JSON.stringify({
        timestamp: "2026-04-04T08:00:00.000Z",
        type: "session_meta",
        payload: {
          id: "session-insights-2",
          timestamp: "2026-04-04T08:00:00.000Z",
          cwd: repoRoot,
          cli_version: "0.118.0"
        }
      }),
      JSON.stringify({
        timestamp: "2026-04-04T08:00:01.000Z",
        type: "event_msg",
        payload: {
          type: "user_message",
          message: "Add parser coverage."
        }
      }),
      JSON.stringify({
        timestamp: "2026-04-04T08:00:02.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          status: "completed",
          call_id: "call_patch",
          name: "apply_patch",
          input:
            "*** Begin Patch\n*** Update File: src/parser.js\n+export const ok = true;\n*** End Patch\n"
        }
      }),
      JSON.stringify({
        timestamp: "2026-04-04T08:00:03.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "call_test",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "npm test" })
        }
      }),
      JSON.stringify({
        timestamp: "2026-04-04T08:00:04.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call_test",
          output:
            "Command: npm test\nWall time: 1.2 seconds\nProcess exited with code 0\nOriginal token count: 42\n"
        }
      }),
      JSON.stringify({
        timestamp: "2026-04-04T08:00:05.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 100,
              cached_input_tokens: 20,
              output_tokens: 30,
              reasoning_output_tokens: 10,
              total_tokens: 140
            }
          }
        }
      })
    ].join("\n"),
    "utf8"
  );

  try {
    const payload = await buildSessionInsights(sessionPath, {
      forceRefresh: true
    });

    assert.equal(runs.length, 1);
    assert.match(runs[0].prompt, /Session digest:/);
    assert.doesNotMatch(runs[0].prompt, /compactEvents/);
    assert.match(runs[0].prompt, /analysisDigest/);
    assert.equal(payload.headline, "Codex synthesized headline");
    assert.equal(payload.nextSteps[0].actionType, "run_command");
    assert.equal(payload.nextSteps[0].actionPayload.command, "npm test");
  } finally {
    setSessionInsightsCodexFactoryForTests(undefined);
    if (originalApiKey) {
      process.env.OPENAI_API_KEY = originalApiKey;
    }
  }
});
