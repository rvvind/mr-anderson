import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";

const SESSION_FILE_PATTERN = /^rollout-.*\.jsonl$/;
const INTERNAL_CODEX_ORIGINATOR = "codex_sdk_ts";
const SESSION_HEADER_BYTES = 65536;

export function resolveDefaultSessionsRoot(now = new Date()) {
  const year = now.getFullYear();
  return path.join(process.env.HOME || "", ".codex", "sessions", String(year));
}

export async function findSessionFiles(rootDir) {
  const sessionFiles = [];
  await walkDirectory(rootDir, sessionFiles);

  sessionFiles.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return sessionFiles;
}

export async function findLatestSessionFile(rootDir) {
  const files = await findSessionFiles(rootDir);
  return files[0] ?? null;
}

async function walkDirectory(directoryPath, sessionFiles) {
  let entries;
  try {
    entries = await readdir(directoryPath, { withFileTypes: true });
  } catch {
    return;
  }

  await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(directoryPath, entry.name);

      if (entry.isDirectory()) {
        await walkDirectory(entryPath, sessionFiles);
        return;
      }

      if (!entry.isFile() || !SESSION_FILE_PATTERN.test(entry.name)) {
        return;
      }

      if (await isInternalGeneratedSession(entryPath)) {
        return;
      }

      const info = await stat(entryPath);
      sessionFiles.push({
        path: entryPath,
        size: info.size,
        mtimeMs: info.mtimeMs
      });
    })
  );
}

async function isInternalGeneratedSession(filePath) {
  let handle;

  try {
    handle = await open(filePath, "r");
    const buffer = Buffer.alloc(SESSION_HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const headerText = buffer.subarray(0, bytesRead).toString("utf8");
    const firstLine = headerText.split("\n").find((line) => line.trim());
    if (!firstLine) {
      return false;
    }

    const entry = JSON.parse(firstLine);
    return (
      entry?.type === "session_meta" &&
      entry?.payload?.originator === INTERNAL_CODEX_ORIGINATOR
    );
  } catch {
    return false;
  } finally {
    if (handle) {
      await handle.close();
    }
  }
}
