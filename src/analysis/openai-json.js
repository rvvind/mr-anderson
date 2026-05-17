const DEFAULT_BASE_URL = "https://api.openai.com/v1";

let jsonClientForTests;

function resolveBaseUrl() {
  return (process.env.OPENAI_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

function extractResponseText(response) {
  if (typeof response?.output_text === "string") {
    return response.output_text;
  }

  const chunks = [];
  for (const item of response?.output || []) {
    for (const content of item?.content || []) {
      if (typeof content?.text === "string") {
        chunks.push(content.text);
      }
      if (typeof content?.json === "object" && content.json !== null) {
        return JSON.stringify(content.json);
      }
    }
  }

  return chunks.join("");
}

function parseModelJsonText(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) {
    return null;
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    // Some model responses can still include fences or prose around JSON.
  }

  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(unfenced);
  } catch {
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
}

export function hasOpenAiApiKey() {
  return Boolean(process.env.OPENAI_API_KEY || jsonClientForTests);
}

export function setOpenAiJsonClientForTests(nextClient) {
  jsonClientForTests = nextClient;
}

export async function requestOpenAiJson({
  prompt,
  schema,
  schemaName,
  model,
  reasoningEffort
}) {
  if (jsonClientForTests) {
    return jsonClientForTests({
      prompt,
      schema,
      schemaName,
      model,
      reasoningEffort
    });
  }

  if (!process.env.OPENAI_API_KEY) {
    return null;
  }

  const response = await fetch(`${resolveBaseUrl()}/responses`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model,
      store: false,
      input: prompt,
      reasoning: {
        effort: reasoningEffort
      },
      text: {
        format: {
          type: "json_schema",
          name: schemaName,
          schema,
          strict: true
        }
      }
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `OpenAI Responses API exited with ${response.status}: ${errorText}`
    );
  }

  const payload = await response.json();
  return parseModelJsonText(extractResponseText(payload));
}
