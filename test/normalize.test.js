import test from "node:test";
import assert from "node:assert/strict";
import {
  createNormalizationState,
  finalizeSessionSummary,
  normalizeCodexJsonlLine
} from "../src/parser/normalize.js";

test("extracts file changes from apply_patch custom tool calls", () => {
  const state = createNormalizationState("/tmp/session.jsonl");
  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:00.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        status: "completed",
        call_id: "call_1",
        name: "apply_patch",
        input:
          "*** Begin Patch\n*** Add File: /repo/src/auth.ts\n+export const value = 1;\n*** End Patch\n"
      }
    })
  );

  const summary = finalizeSessionSummary(state);
  assert.equal(summary.changedFiles.length, 1);
  assert.equal(summary.changedFiles[0].path, "/repo/src/auth.ts");
  assert.equal(summary.changedFiles[0].operation, "add");
  assert.equal(summary.changedFiles[0].isSecuritySensitive, true);
  assert.equal(
    summary.annotations.some(
      (annotation) => annotation.ruleId === "missing_validation_after_edit"
    ),
    true
  );
  assert.equal(
    summary.annotations.some(
      (annotation) =>
        annotation.ruleId === "security_sensitive_without_validation"
    ),
    true
  );
});

test("tracks repeated command failures as agent retry loops", () => {
  const state = createNormalizationState("/tmp/session.jsonl");

  for (const callId of ["call_1", "call_2"]) {
    normalizeCodexJsonlLine(
      state,
      JSON.stringify({
        timestamp: "2026-04-04T00:00:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          arguments: "{\"cmd\":\"npm test\"}",
          call_id: callId
        }
      })
    );
    normalizeCodexJsonlLine(
      state,
      JSON.stringify({
        timestamp: "2026-04-04T00:00:02.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: callId,
          output:
            "Command: /bin/zsh -lc 'npm test'\nWall time: 0.1000 seconds\nProcess exited with code 1\nOriginal token count: 2\nOutput:\nfailed\n"
        }
      })
    );
  }

  const summary = finalizeSessionSummary(state);
  assert.equal(summary.agentRetryLoops, 1);
  assert.equal(
    summary.annotations.some(
      (annotation) => annotation.ruleId === "repeated_command_failure"
    ),
    true
  );
});

test("computes token deltas and iteration count", () => {
  const state = createNormalizationState("/tmp/session.jsonl");

  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:00.000Z",
      type: "session_meta",
      payload: {
        id: "session-1",
        cwd: "/repo",
        timestamp: "2026-04-04T00:00:00.000Z",
        cli_version: "0.117.0"
      }
    })
  );
  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:01.000Z",
      type: "event_msg",
      payload: {
        type: "user_message",
        message: "Please change this"
      }
    })
  );
  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:02.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 10,
            cached_input_tokens: 2,
            output_tokens: 5,
            reasoning_output_tokens: 3,
            total_tokens: 15
          },
          model_context_window: 258400
        }
      }
    })
  );
  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:03.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 40,
            cached_input_tokens: 10,
            output_tokens: 8,
            reasoning_output_tokens: 4,
            total_tokens: 48
          },
          model_context_window: 258400
        }
      }
    })
  );

  const summary = finalizeSessionSummary(state);
  const tokenEvents = state.normalizedEvents.filter(
    (event) => event.kind === "token_usage"
  );

  assert.equal(summary.sessionId, "session-1");
  assert.equal(summary.userIterations, 1);
  assert.equal(summary.tokenTotals.totalTokens, 48);
  assert.equal(summary.wallClockSeconds, 3);
  assert.equal(tokenEvents[1].delta.totalTokens, 33);
});

test("dedupes mirrored user and assistant message events", () => {
  const state = createNormalizationState("/tmp/session.jsonl");

  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:00.000Z",
      type: "event_msg",
      payload: {
        type: "user_message",
        message: "Proceed",
        images: [],
        local_images: [],
        text_elements: []
      }
    })
  );
  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:00.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Proceed" }]
      }
    })
  );
  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:01.000Z",
      type: "event_msg",
      payload: {
        type: "agent_message",
        message: "Continuing.",
        phase: "commentary"
      }
    })
  );
  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:01.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        phase: "commentary",
        content: [{ type: "output_text", text: "Continuing." }]
      }
    })
  );

  const messages = state.normalizedEvents.filter(
    (event) => event.kind === "user_message" || event.kind === "assistant_message"
  );
  const summary = finalizeSessionSummary(state);

  assert.equal(messages.length, 2);
  assert.equal(summary.userIterations, 1);
});

test("builds a human readable session summary paragraph", () => {
  const state = createNormalizationState("/tmp/session.jsonl");

  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:00.000Z",
      type: "session_meta",
      payload: {
        id: "session-1",
        cwd: "/repo/mr-anderson",
        timestamp: "2026-04-04T00:00:00.000Z",
        cli_version: "0.117.0"
      }
    })
  );
  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:01.000Z",
      type: "event_msg",
      payload: {
        type: "user_message",
        message: "Build a local dashboard for Codex JSONL session analysis."
      }
    })
  );
  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:02.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        status: "completed",
        call_id: "call_1",
        name: "apply_patch",
        input:
          "*** Begin Patch\n*** Add File: src/parser/normalize.js\n+export const value = 1;\n*** Add File: public/app.js\n+export const client = 1;\n*** End Patch\n"
      }
    })
  );
  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:03.000Z",
      type: "response_item",
      payload: {
        type: "function_call",
        name: "exec_command",
        arguments: "{\"cmd\":\"npm test\"}",
        call_id: "call_2"
      }
    })
  );
  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:04.000Z",
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "call_2",
        output:
          "Command: /bin/zsh -lc 'npm test'\nWall time: 0.1000 seconds\nProcess exited with code 0\nOriginal token count: 2\nOutput:\nok\n"
      }
    })
  );
  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:05.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 100,
            cached_input_tokens: 20,
            output_tokens: 40,
            reasoning_output_tokens: 10,
            total_tokens: 140
          },
          model_context_window: 258400
        }
      }
    })
  );
  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:06.000Z",
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: "turn-1",
        last_agent_message: "Dashboard added."
      }
    })
  );

  const summary = finalizeSessionSummary(state);
  assert.match(
    summary.sessionSummary,
    /This session focused on "Build a local dashboard for Codex JSONL session analysis" in mr-anderson\./
  );
  assert.match(summary.sessionSummary, /It touched 2 files across public\/, src\/\./);
  assert.match(summary.sessionSummary, /1 validation command was observed\./);
  assert.match(summary.sessionSummary, /The session reached a completed state after 1 user turn, 0 retry loops, and 140 total tokens\./);
});

test("counts user iterations when response_item mirror arrives before event_msg mirror", () => {
  const state = createNormalizationState("/tmp/session.jsonl");

  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:00.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "<environment_context>\n</environment_context>" }]
      }
    })
  );
  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:01.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Implement the parser summary." }]
      }
    })
  );
  normalizeCodexJsonlLine(
    state,
    JSON.stringify({
      timestamp: "2026-04-04T00:00:01.000Z",
      type: "event_msg",
      payload: {
        type: "user_message",
        message: "Implement the parser summary."
      }
    })
  );

  const summary = finalizeSessionSummary(state);
  assert.equal(summary.userIterations, 1);
  assert.match(summary.sessionSummary, /Implement the parser summary/);
});
