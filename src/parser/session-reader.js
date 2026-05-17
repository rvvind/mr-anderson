import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import {
  createNormalizationState,
  finalizeSessionSummary,
  normalizeCodexJsonlLine
} from "./normalize.js";

export async function readSessionFile(filePath) {
  const state = createNormalizationState(filePath);
  await consumeJsonlFile(filePath, state);
  return {
    summary: finalizeSessionSummary(state),
    events: state.normalizedEvents
  };
}

export async function consumeJsonlFile(filePath, state, options = {}) {
  const startOffset = Number.isInteger(options.startOffset) ? options.startOffset : 0;
  const stats = await stat(filePath);

  if (startOffset >= stats.size) {
    return { bytesRead: 0, nextOffset: stats.size, lineCount: 0 };
  }

  const stream = createReadStream(filePath, {
    encoding: "utf8",
    start: startOffset
  });
  const reader = createInterface({
    input: stream,
    crlfDelay: Infinity
  });

  let bytesRead = 0;
  let lineCount = 0;

  for await (const line of reader) {
    bytesRead += Buffer.byteLength(`${line}\n`, "utf8");
    if (line.trim().length === 0) {
      continue;
    }
    normalizeCodexJsonlLine(state, line);
    lineCount += 1;
  }

  return {
    bytesRead,
    nextOffset: Math.min(stats.size, startOffset + bytesRead),
    lineCount
  };
}
