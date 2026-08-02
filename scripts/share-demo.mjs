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
const skipTunnel = process.env.SHARE_SKIP_TUNNEL === "1";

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
  ".wasm": "application/wasm",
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
      // The public study build omits the local console and Settings entry.
      VITE_PARTICIPANT_MODE: "1",
    },
  });
}

async function backendIsReady() {
  try {
    const response = await fetch(new URL("/api/session/current", backendUrl), {
      signal: AbortSignal.timeout(3000),
    });
    return response.status < 500;
  } catch {
    return false;
  }
}

let ownedBackend = null;
let backendRetryTimer = null;
let shuttingDown = false;

function startOwnedBackend() {
  const child = spawn(process.execPath, ["backend/src/server.mjs"], {
    cwd: projectDir,
    stdio: "inherit",
  });
  ownedBackend = child;
  child.once("exit", () => {
    if (shuttingDown || ownedBackend !== child) return;
    ownedBackend = null;
    console.error("Local study backend stopped. Restarting in 1 second...");
    backendRetryTimer = setTimeout(async () => {
      backendRetryTimer = null;
      if (shuttingDown || await backendIsReady()) return;
      startOwnedBackend();
    }, 1000);
  });
  return child;
}

async function ensureBackendIsReady() {
  if (await backendIsReady()) return;
  console.log("Starting the local study backend...");
  const child = startOwnedBackend();
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
    if (await backendIsReady()) return;
    if (child.exitCode !== null) break;
  }
  throw new Error(`The local backend could not start at ${backendUrl.origin}.`);
}

function proxyToBackend(req, res) {
  const target = new URL(req.url || "/", backendUrl);
  const headers = {
    ...req.headers,
    host: backendUrl.host,
    "x-forwarded-host": req.headers.host || "",
    "x-forwarded-proto": "https",
    "x-motexture-public-proxy": "1",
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
      res.writeHead(503, { "content-type": "application/json; charset=utf-8", "retry-after": "1" });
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
  let responsePath = filePath;
  let contentEncoding = null;
  if (/\bgzip\b/i.test(String(req.headers["accept-encoding"] || "")) && (extension === ".wasm" || extension === ".task")) {
    try {
      const compressedPath = `${filePath}.gz`;
      await stat(compressedPath);
      responsePath = compressedPath;
      contentEncoding = "gzip";
    } catch {
      // Fall back to the uncompressed asset.
    }
  }
  res.writeHead(200, {
    "cache-control": extension === ".html" ? "no-store" : "public, max-age=31536000, immutable",
    "content-type": mimeTypes[extension] || "application/octet-stream",
    ...(contentEncoding ? { "content-encoding": contentEncoding, vary: "Accept-Encoding" } : {}),
    "x-content-type-options": "nosniff",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(responsePath)
    .on("error", () => {
      if (!res.headersSent) res.writeHead(404);
      res.end("Not found");
    })
    .pipe(res);
}

async function startOrigin() {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url || "/", localShareUrl).pathname;
    if (pathname === "/admin" || pathname.startsWith("/admin/") || pathname.startsWith("/api/admin/")) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    if (pathname === "/settings" || pathname.startsWith("/settings/")) {
      res.writeHead(302, { location: "/create" });
      res.end();
      return;
    }
    if (pathname.startsWith("/api/") || pathname.startsWith("/media/") || pathname === "/study/session/start") {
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

let activeTunnel = null;
let tunnelRetryTimer = null;

function startTunnel() {
  const child = spawn("cloudflared", [
    "tunnel",
    "--url", localShareUrl,
    "--protocol", "http2",
    "--no-autoupdate",
  ], {
    cwd: projectDir,
    stdio: ["inherit", "pipe", "pipe"],
  });

  let outputBuffer = "";
  let announcedUrl = "";
  const handleOutput = (chunk, output) => {
    const text = chunk.toString();
    output.write(text);
    outputBuffer = `${outputBuffer}${text}`.slice(-8192);
    const publicUrl = outputBuffer.match(/https:\/\/(?!api\.)[a-z0-9-]{8,}\.trycloudflare\.com/i)?.[0];
    if (publicUrl && publicUrl !== announcedUrl) {
      announcedUrl = publicUrl;
      console.log(`\nPublic demo: ${publicUrl}/edit/motion`);
      console.log("Local study console: http://127.0.0.1:3000/admin");
      console.log("Keep this process running while people use the demo. Press Ctrl+C to stop sharing.\n");
    }
  };
  child.stdout.on("data", (chunk) => handleOutput(chunk, process.stdout));
  child.stderr.on("data", (chunk) => handleOutput(chunk, process.stderr));
  child.once("error", (error) => {
    console.error(`Unable to start the public tunnel: ${error.message}`);
  });
  child.once("exit", () => {
    if (shuttingDown) return;
    console.error("Public tunnel disconnected. Retrying in 3 seconds...");
    tunnelRetryTimer = setTimeout(() => {
      tunnelRetryTimer = null;
      activeTunnel = startTunnel();
    }, 3000);
  });
  return child;
}

await buildFrontend();
await ensureBackendIsReady();
const origin = await startOrigin();
console.log(`Local share origin: ${localShareUrl}`);
if (skipTunnel) {
  console.log("External tunnel disabled; use the configured Tailscale Funnel URL.");
} else {
  activeTunnel = startTunnel();
}

function shutdown(signal = "SIGTERM") {
  if (shuttingDown) return;
  shuttingDown = true;
  if (tunnelRetryTimer) clearTimeout(tunnelRetryTimer);
  if (backendRetryTimer) clearTimeout(backendRetryTimer);
  if (activeTunnel && activeTunnel.exitCode === null) activeTunnel.kill(signal);
  if (ownedBackend && ownedBackend.exitCode === null) ownedBackend.kill(signal);
  origin.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
