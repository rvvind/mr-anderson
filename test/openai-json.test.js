import test from "node:test";
import assert from "node:assert/strict";
import {
  requestOpenAiJson,
  setOpenAiJsonClientForTests
} from "../src/analysis/openai-json.js";

test("requests structured JSON over HTTPS without storing responses", async () => {
  const originalApiKey = process.env.OPENAI_API_KEY;
  const originalFetch = globalThis.fetch;
  let request;

  process.env.OPENAI_API_KEY = "test-key";
  setOpenAiJsonClientForTests(undefined);
  globalThis.fetch = async (url, options) => {
    request = { url, options, body: JSON.parse(options.body) };
    return {
      ok: true,
      async json() {
        return {
          output_text: JSON.stringify({ ok: true })
        };
      }
    };
  };

  try {
    const payload = await requestOpenAiJson({
      prompt: "Return JSON.",
      schemaName: "test_schema",
      schema: {
        type: "object",
        properties: {
          ok: { type: "boolean" }
        },
        required: ["ok"],
        additionalProperties: false
      },
      model: "gpt-5.1-codex-mini",
      reasoningEffort: "medium"
    });

    assert.deepEqual(payload, { ok: true });
    assert.equal(request.url, "https://api.openai.com/v1/responses");
    assert.equal(request.options.method, "POST");
    assert.equal(request.options.headers.Authorization, "Bearer test-key");
    assert.equal(request.body.store, false);
    assert.equal(request.body.text.format.type, "json_schema");
    assert.equal(request.body.text.format.strict, true);
  } finally {
    globalThis.fetch = originalFetch;
    setOpenAiJsonClientForTests(undefined);
    if (originalApiKey) {
      process.env.OPENAI_API_KEY = originalApiKey;
    } else {
      delete process.env.OPENAI_API_KEY;
    }
  }
});
