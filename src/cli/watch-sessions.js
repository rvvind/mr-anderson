import {
  findLatestSessionFile,
  resolveDefaultSessionsRoot
} from "../parser/session-index.js";
import { SessionTailer } from "../parser/session-tail.js";

const rootDir = process.argv[2] || resolveDefaultSessionsRoot();
const latest = await findLatestSessionFile(rootDir);

if (!latest) {
  console.error(`No Codex session JSONL files found under ${rootDir}`);
  process.exit(1);
}

console.log(`Watching ${latest.path}`);

const tailer = new SessionTailer(latest.path, {
  onBatch: ({ events, summary }) => {
    console.log(
      JSON.stringify(
        {
          eventCount: events.length,
          lastEventKind: events.at(-1)?.kind ?? null,
          summary
        },
        null,
        2
      )
    );
  },
  onError: (error) => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
  }
});

await tailer.start();

process.on("SIGINT", async () => {
  await tailer.stop();
  process.exit(0);
});
