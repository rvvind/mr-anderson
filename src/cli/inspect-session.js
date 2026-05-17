import { readSessionFile } from "../parser/session-reader.js";
import { summarizeEventsForConsole } from "../parser/normalize.js";

const filePath = process.argv[2];

if (!filePath) {
  console.error("Usage: node src/cli/inspect-session.js <path-to-codex-session.jsonl>");
  process.exit(1);
}

const { summary, events } = await readSessionFile(filePath);
console.log(
  JSON.stringify(
    {
      summary: summarizeEventsForConsole(summary),
      recentEvents: events.slice(-20)
    },
    null,
    2
  )
);
