import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { buildChangeExplanation } from "../analysis/change-explainer.js";
import { buildSessionInsights } from "../analysis/session-insights.js";
import { buildArchitectureMap } from "../architecture/graph.js";
import { summarizeEventsForConsole } from "../parser/normalize.js";
import {
  findLatestSessionFile,
  findSessionFiles,
  resolveDefaultSessionsRoot
} from "../parser/session-index.js";
import { readSessionFile } from "../parser/session-reader.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.resolve(__dirname, "../../public");
const execFileAsync = promisify(execFile);

const MIME_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"]
]);

const SAFE_COMMAND_HEADS = new Set(["npm", "pnpm", "yarn", "pytest", "cargo", "go"]);
const SAFE_COMMAND_PATTERN = /^[A-Za-z0-9@%_+=:,./-]+$/;
const SAFE_VALIDATION_PATTERN =
  /\b(test|lint|build|coverage|vitest|jest|pytest|cargo\s+test|go\s+test)\b/i;

function parseArgs(argv) {
  const args = {
    port: 4173,
    sessionsRoot: resolveDefaultSessionsRoot()
  };

  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--port" && argv[index + 1]) {
      args.port = Number.parseInt(argv[index + 1], 10) || args.port;
      index += 1;
    }
    if (arg === "--sessions-root" && argv[index + 1]) {
      args.sessionsRoot = argv[index + 1];
      index += 1;
    }
  }

  return args;
}

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  response.end(JSON.stringify(payload, null, 2));
}

function sendError(response, statusCode, message) {
  sendJson(response, statusCode, { error: message });
}

async function serveStatic(requestPath, response) {
  const filePath = path.resolve(
    publicDir,
    requestPath === "/" ? "index.html" : requestPath.slice(1)
  );

  if (!filePath.startsWith(`${publicDir}${path.sep}`) && filePath !== path.join(publicDir, "index.html")) {
    sendError(response, 403, "forbidden_path");
    return;
  }

  let fileInfo;
  try {
    fileInfo = await stat(filePath);
  } catch {
    sendError(response, 404, "not_found");
    return;
  }

  if (!fileInfo.isFile()) {
    sendError(response, 404, "not_found");
    return;
  }

  const extension = path.extname(filePath);
  const stream = createReadStream(filePath);

  stream.on("error", () => {
    response.destroy();
  });

  response.writeHead(200, {
    "Content-Type": MIME_TYPES.get(extension) || "application/octet-stream",
    "Cache-Control": "no-store"
  });
  stream.pipe(response);
}

async function readRequestJson(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }

  if (chunks.length === 0) {
    return {};
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function buildSessionPayload(filePath, limit = 250) {
  const { summary, events } = await readSessionFile(filePath);
  return {
    sourcePath: filePath,
    summary: summarizeEventsForConsole(summary),
    events: events.slice(-limit)
  };
}

function parseSafeCommand(command) {
  const text = String(command || "").trim();
  if (!text || !SAFE_VALIDATION_PATTERN.test(text)) {
    return null;
  }

  const parts = text.split(/\s+/);
  if (!SAFE_COMMAND_HEADS.has(parts[0])) {
    return null;
  }

  if (!parts.every((part) => SAFE_COMMAND_PATTERN.test(part))) {
    return null;
  }

  return {
    command: parts[0],
    args: parts.slice(1)
  };
}

async function runSessionCommand(sessionPath, command) {
  const parsedCommand = parseSafeCommand(command);
  if (!parsedCommand) {
    return {
      ok: false,
      command,
      output: "Command rejected. Only direct validation commands without shell operators are allowed."
    };
  }

  const { summary } = await readSessionFile(sessionPath);
  const cwd = summary.cwd || process.cwd();

  try {
    const result = await execFileAsync(parsedCommand.command, parsedCommand.args, {
      cwd,
      timeout: 120000,
      maxBuffer: 1024 * 1024
    });
    return {
      ok: true,
      command,
      cwd,
      output: `${result.stdout || ""}${result.stderr || ""}`.trim()
    };
  } catch (error) {
    return {
      ok: false,
      command,
      cwd,
      output: `${error.stdout || ""}${error.stderr || ""}${error.message ? `\n${error.message}` : ""}`.trim()
    };
  }
}

async function handleApiRequest(request, url, response, options) {
  if (url.pathname === "/api/sessions") {
    const limit = Number.parseInt(url.searchParams.get("limit") || "20", 10);
    const files = (await findSessionFiles(options.sessionsRoot)).slice(
      0,
      Number.isFinite(limit) && limit > 0 ? limit : 20
    );

    const sessions = await Promise.all(
      files.map(async (file) => {
        const { summary } = await readSessionFile(file.path);
        return {
          sourcePath: file.path,
          ...summarizeEventsForConsole(summary)
        };
      })
    );

    sendJson(response, 200, {
      sessionsRoot: options.sessionsRoot,
      sessions
    });
    return;
  }

  if (url.pathname === "/api/sessions/latest") {
    const latest = await findLatestSessionFile(options.sessionsRoot);
    if (!latest) {
      sendJson(response, 200, {
        sourcePath: null,
        summary: null,
        events: []
      });
      return;
    }

    const payload = await buildSessionPayload(latest.path);
    sendJson(response, 200, payload);
    return;
  }

  if (url.pathname === "/api/session") {
    const sourcePath = url.searchParams.get("path");
    if (!sourcePath) {
      sendError(response, 400, "missing_session_path");
      return;
    }

    const limit = Number.parseInt(url.searchParams.get("limit") || "250", 10);
    const payload = await buildSessionPayload(
      sourcePath,
      Number.isFinite(limit) && limit > 0 ? limit : 250
    );
    sendJson(response, 200, payload);
    return;
  }

  if (url.pathname === "/api/architecture") {
    const sourcePath = url.searchParams.get("path");
    if (!sourcePath) {
      sendError(response, 400, "missing_session_path");
      return;
    }

    const payload = await buildArchitectureMap(sourcePath);
    sendJson(response, 200, payload);
    return;
  }

  if (url.pathname === "/api/session-insights" && request.method === "GET") {
    const sourcePath = url.searchParams.get("path");
    if (!sourcePath) {
      sendError(response, 400, "missing_session_path");
      return;
    }

    const payload = await buildSessionInsights(sourcePath);
    sendJson(response, 200, payload);
    return;
  }

  if (url.pathname === "/api/change-explanation" && request.method === "GET") {
    const sessionPath = url.searchParams.get("sessionPath");
    const filePath = url.searchParams.get("filePath");
    if (!sessionPath || !filePath) {
      sendError(response, 400, "missing_change_explanation_params");
      return;
    }

    const payload = await buildChangeExplanation(sessionPath, filePath);
    sendJson(response, 200, payload);
    return;
  }

  if (
    url.pathname === "/api/change-explanation/refresh" &&
    request.method === "POST"
  ) {
    const body = await readRequestJson(request);
    if (!body.sessionPath || !body.filePath) {
      sendError(response, 400, "missing_change_explanation_params");
      return;
    }

    const payload = await buildChangeExplanation(body.sessionPath, body.filePath, {
      forceRefresh: true
    });
    sendJson(response, 200, payload);
    return;
  }

  if (url.pathname === "/api/session-action" && request.method === "POST") {
    const body = await readRequestJson(request);
    if (!body.sessionPath || body.actionType !== "run_command") {
      sendError(response, 400, "unsupported_session_action");
      return;
    }

    const payload = await runSessionCommand(
      body.sessionPath,
      body.actionPayload?.command
    );
    sendJson(response, 200, payload);
    return;
  }

  sendError(response, 404, "unknown_api_route");
}

export function createDashboardServer(options) {
  return createServer(async (request, response) => {
    const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);

    try {
      if (url.pathname.startsWith("/api/")) {
        await handleApiRequest(request, url, response, options);
        return;
      }

      if (url.pathname === "/healthz") {
        sendJson(response, 200, { ok: true });
        return;
      }

      await serveStatic(url.pathname, response);
    } catch (error) {
      sendError(
        response,
        500,
        error instanceof Error ? error.message : "request_failed"
      );
    }
  });
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isDirectRun) {
  const args = parseArgs(process.argv);
  const server = createDashboardServer({
    sessionsRoot: args.sessionsRoot
  });

  server.listen(args.port, () => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : args.port;
    console.log(`mr-anderson dashboard: http://localhost:${port}`);
    console.log(`sessions root: ${args.sessionsRoot}`);
  });

  process.on("SIGINT", () => {
    server.close(() => process.exit(0));
  });
}
