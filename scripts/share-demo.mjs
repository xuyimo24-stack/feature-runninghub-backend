import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { spawn } from "node:child_process";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const projectDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const distDir = resolve(projectDir, "dist");
const backendUrl = new URL(process.env.SHARE_BACKEND_URL || "http://127.0.0.1:3000");
const sharePort = Number(process.env.SHARE_PORT || 4173);
const localShareUrl = `http://127.0.0.1:${sharePort}`;

const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mp4": "video/mp4",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webm": "video/webm",
  ".webp": "image/webp",
};

function run(command, args, options = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, {
      cwd: projectDir,
      stdio: "inherit",
      ...options,
    });
    child.once("error", rejectRun);
    child.once("exit", (code, signal) => {
      if (code === 0) return resolveRun();
      rejectRun(new Error(`${command} ${args.join(" ")} failed (${signal || code})`));
    });
  });
}

async function buildFrontend() {
  if (process.env.SHARE_SKIP_BUILD === "1") return;
  console.log("Building the public demo...");
  await run("npm", ["run", "build"], {
    env: {
      ...process.env,
      // "/" is normalized to an empty API base URL by the client, so public
      // visitors use the same origin for both the UI and API.
      VITE_API_BASE_URL: "/",
    },
  });
}

async function assertBackendIsReady() {
  try {
    const response = await fetch(new URL("/api/session/current", backendUrl), {
      signal: AbortSignal.timeout(3000),
    });
    if (response.status >= 500) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    throw new Error(
      `The local backend is not reachable at ${backendUrl.origin}. Start it with "npm run dev:backend" and try again.`,
      { cause: error },
    );
  }
}

function proxyToBackend(req, res) {
  const target = new URL(req.url || "/", backendUrl);
  const headers = {
    ...req.headers,
    host: backendUrl.host,
    "x-forwarded-host": req.headers.host || "",
    "x-forwarded-proto": "https",
  };
  const proxyRequest = httpRequest(target, {
    method: req.method,
    headers,
  }, (proxyResponse) => {
    res.writeHead(proxyResponse.statusCode || 502, proxyResponse.headers);
    proxyResponse.pipe(res);
  });
  proxyRequest.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
    }
    res.end(JSON.stringify({ error: { code: "BACKEND_UNAVAILABLE", message: "本地后端暂时不可用。" } }));
  });
  req.pipe(proxyRequest);
}

async function serveFrontend(req, res) {
  const url = new URL(req.url || "/", localShareUrl);
  let requestedPath;
  try {
    requestedPath = decodeURIComponent(url.pathname);
  } catch {
    requestedPath = "/";
  }

  const relativePath = requestedPath === "/" ? "index.html" : requestedPath.replace(/^\/+/, "");
  let filePath = resolve(distDir, relativePath);
  if (!filePath.startsWith(`${distDir}${sep}`)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  try {
    const fileStat = await stat(filePath);
    if (fileStat.isDirectory()) filePath = resolve(filePath, "index.html");
  } catch {
    // History API fallback for routes such as /edit/motion.
    filePath = resolve(distDir, "index.html");
  }

  const extension = extname(filePath).toLowerCase();
  res.writeHead(200, {
    "cache-control": filePath.endsWith("index.html") ? "no-store" : "public, max-age=31536000, immutable",
    "content-type": mimeTypes[extension] || "application/octet-stream",
    "x-content-type-options": "nosniff",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(filePath)
    .on("error", () => {
      if (!res.headersSent) res.writeHead(404);
      res.end("Not found");
    })
    .pipe(res);
}

async function startOrigin() {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url || "/", localShareUrl).pathname;
    if (pathname.startsWith("/api/") || pathname.startsWith("/media/")) {
      proxyToBackend(req, res);
      return;
    }
    void serveFrontend(req, res);
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(sharePort, "127.0.0.1", resolveListen);
  });
  return server;
}

function startTunnel() {
  const child = spawn("cloudflared", [
    "tunnel",
    "--no-autoupdate",
    "--url",
    localShareUrl,
  ], {
    cwd: projectDir,
    stdio: ["inherit", "pipe", "pipe"],
  });

  const handleOutput = (chunk, output) => {
    const text = chunk.toString();
    output.write(text);
    const publicUrl = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i)?.[0];
    if (publicUrl) {
      console.log(`\nPublic demo: ${publicUrl}/edit/motion`);
      console.log("Keep this process running while people use the demo. Press Ctrl+C to stop sharing.\n");
    }
  };
  child.stdout.on("data", (chunk) => handleOutput(chunk, process.stdout));
  child.stderr.on("data", (chunk) => handleOutput(chunk, process.stderr));
  return child;
}

await buildFrontend();
await assertBackendIsReady();
const origin = await startOrigin();
console.log(`Local share origin: ${localShareUrl}`);
const tunnel = startTunnel();

let shuttingDown = false;
function shutdown(signal = "SIGTERM") {
  if (shuttingDown) return;
  shuttingDown = true;
  tunnel.kill(signal);
  origin.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
tunnel.once("error", (error) => {
  console.error(`Unable to start cloudflared: ${error.message}`);
  shutdown();
});
tunnel.once("exit", (code) => {
  if (!shuttingDown && code !== 0) process.exitCode = code || 1;
  origin.close();
});
