import {
  findLatestSessionFile,
  resolveDefaultSessionsRoot
} from "../parser/session-index.js";
import { summarizeEventsForConsole } from "../parser/normalize.js";
import { readSessionFile } from "../parser/session-reader.js";

const rootDir = process.argv[2] || resolveDefaultSessionsRoot();
const latest = await findLatestSessionFile(rootDir);

if (!latest) {
  console.error(`No Codex session JSONL files found under ${rootDir}`);
  process.exit(1);
}

const { summary, events } = await readSessionFile(latest.path);
console.log(
  JSON.stringify(
    {
      sourcePath: latest.path,
      summary: summarizeEventsForConsole(summary),
      recentEvents: events.slice(-20)
    },
    null,
    2
  )
);
