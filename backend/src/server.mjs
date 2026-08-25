import { createServer } from "node:http";
import { createReadStream, existsSync } from "node:fs";
import { appendFile, chmod, mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { basename, dirname, extname, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import ffmpegPath from "ffmpeg-static";
import ffprobeStatic from "ffprobe-static";

const backendDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const storageDir = resolve(process.env.MOTEXTURE_STORAGE_DIR || resolve(backendDir, "storage"));
const assetDir = resolve(storageDir, "assets");
const outputDir = resolve(storageDir, "outputs");
const frameDir = resolve(storageDir, "frames");
const posterDir = resolve(storageDir, "posters");
const eventsPath = resolve(storageDir, "events.ndjson");
const statePath = resolve(storageDir, "state.json");
const studySettingsPath = resolve(storageDir, "study-settings.json");
const adminPagePath = resolve(backendDir, "admin", "index.html");
const homebrewFfmpegPath = "/opt/homebrew/bin/ffmpeg";
const homebrewFfprobePath = "/opt/homebrew/bin/ffprobe";

const config = {
  port: Number(process.env.PORT || 3000),
  publicBaseUrl: String(process.env.PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/$/, ""),
  frontendOrigin: String(process.env.FRONTEND_ORIGIN || "http://localhost:5173"),
  runningHubBaseUrl: String(process.env.RUNNINGHUB_BASE_URL || "https://www.runninghub.cn").replace(/\/$/, ""),
  runningHubApiKey: String(process.env.RUNNINGHUB_API_KEY || "").trim(),
  runningHubWorkflowId: String(process.env.RUNNINGHUB_WAN_MOVE_WORKFLOW_ID || "2081628606010322945").trim(),
  runningHubInstanceType: String(process.env.RUNNINGHUB_INSTANCE_TYPE || "plus").trim(),
  arkBaseUrl: String(process.env.ARK_BASE_URL || "https://ark.cn-beijing.volces.com").replace(/\/$/, ""),
  arkApiKey: String(process.env.ARK_API_KEY || "").trim(),
  seedanceModel: String(process.env.SEEDANCE_MODEL || "doubao-seedance-2-0-260128").trim(),
  frontendDistDir: process.env.FRONTEND_DIST_DIR ? resolve(process.env.FRONTEND_DIST_DIR) : "",
  ffmpegPath: String(process.env.FFMPEG_PATH || (existsSync(homebrewFfmpegPath) ? homebrewFfmpegPath : ffmpegPath) || "ffmpeg"),
  ffprobePath: String(process.env.FFPROBE_PATH || (existsSync(homebrewFfprobePath) ? homebrewFfprobePath : ffprobeStatic?.path) || "ffprobe"),
};

const seedanceModels = new Set([
  "doubao-seedance-2-0-260128",
  "doubao-seedance-2-0-mini-260615",
]);
const cameraControlWorkflowIds = new Set([
  "2081628606010322945",
  "2082475201786372097",
]);
const combinedCameraWorkflowId = "2082475201786372097";

function runningHubCameraTrackCode(frameCount) {
  return `import json, math
a = str(inputs['In01']).split('|')
b = str(inputs['In02']).split('|')
c = str(inputs['In03']).split('|')
enabled = a[0].lower() in ('true', '1', 'yes', 'on')
frames = ${frameCount}

# Object/Gesture Motion must not inject twenty stationary camera tracks.
# WanMoveTracksFromCoords requires at least one track, so use one neutral
# corner anchor instead of the former 20-track camera grid.
if not enabled:
    outputs[0] = json.dumps([[{'x': 0.0, 'y': 0.0} for _ in range(frames)]])
else:
    camera_dx = float(a[1]) * max(0.0, float(b[2]))
    camera_dy = float(a[2]) * max(0.0, float(b[2]))
    zoom_target = 1.0 + (float(b[0]) - 1.0) * max(0.0, float(b[2]))
    roll_target = float(b[1]) * max(0.0, float(b[2]))
    easing = c[0].lower()
    width = float(c[1])
    height = float(c[2])
    cols, rows = 4, 5

    def ease(t):
        if easing == 'linear':
            return t
        if easing == 'ease_in':
            return t * t
        if easing == 'ease_out':
            return 1.0 - (1.0 - t) * (1.0 - t)
        if easing == 'sine':
            return 0.5 - 0.5 * math.cos(math.pi * t)
        return t * t * (3.0 - 2.0 * t)

    margin_x = width * (60.0 / 480.0)
    margin_top = height * (100.0 / 848.0)
    margin_bottom = height * (108.0 / 848.0)
    xs = [margin_x + i * (width - 2.0 * margin_x) / (cols - 1) for i in range(cols)]
    ys = [margin_top + j * (height - margin_top - margin_bottom) / (rows - 1) for j in range(rows)]
    cx, cy = width * 0.5, height * 0.5
    tracks = []
    for y0 in ys:
        for x0 in xs:
            track = []
            for frame in range(frames):
                u = ease(frame / max(1, frames - 1))
                scale = 1.0 + (zoom_target - 1.0) * u
                theta = -math.radians(roll_target * u)
                vx = (x0 - cx) * scale
                vy = (y0 - cy) * scale
                x = cx + vx * math.cos(theta) - vy * math.sin(theta) - camera_dx * u
                y = cy + vx * math.sin(theta) + vy * math.cos(theta) - camera_dy * u
                track.append({'x': round(x, 4), 'y': round(y, 4)})
            tracks.append(track)
    outputs[0] = json.dumps(tracks)`;
}

const defaultStudySettings = {
  runningHubApiKey: config.runningHubApiKey,
  seedanceApiKey: config.arkApiKey,
  runningHubWorkflowId: config.runningHubWorkflowId,
  seedanceModel: config.seedanceModel,
  runningHubPrompt: "Animate the selected subject according to the captured motion while preserving its identity, composition, and visual style.",
  negativePrompt: "overexposed, static, blurry details, subtitles, low quality, jpeg artifacts, deformed hands, fused fingers, bad face, distorted body, still image, no motion",
  semanticPrompts: {
    open_palm: "让主体展开、舒展并表现出开放、欢迎的动作，画面情绪更明亮。",
    pinch: "让主体或关键元素收拢、聚焦并产生精细而克制的变化。",
    fist: "让主体表现出蓄力、坚定和强烈冲击感，动作更有力量。",
  },
  width: 896,
  height: 504,
  frames: 81,
  frameRate: 16,
};
let studySettings = structuredClone(defaultStudySettings);

const sessions = new Map();
const assets = new Map();
const jobs = new Map();
const versions = new Map();
const works = new Map();
const participantNames = new Map();
const participantTasks = new Map();
const events = [];
const requestToJob = new Map();

const defaultParticipantTaskAssignments = new Map([
  ["P01", "A"],
  ["P02", "B"],
  ["P03", "B"],
  ["P04", "A"],
  ["P05", "A"],
  ["P06", "C"],
  ["P07", "A"],
  ["P08", "C"],
  ["P09", "B"],
  ["P10", "C"],
  ["P11", "A"],
  ["P12", "C"],
  ["P13", "A"],
  ["P14", "A"],
  ["P15", "B"],
  ["P16", "A"],
  ["P17", "A"],
  ["P18", "C"],
]);
const legacyParticipantCodeAliases = new Map([
  ["13", "P13"],
  ["P6", "P16"],
]);

async function loadState() {
  try {
    const state = JSON.parse(await readFile(statePath, "utf8"));
    for (const [id, session] of state.sessions || []) sessions.set(id, session);
    for (const [id, asset] of state.assets || []) assets.set(id, asset);
    for (const [id, job] of state.jobs || []) jobs.set(id, job);
    for (const [id, version] of state.versions || []) versions.set(id, version);
    for (const [id, work] of state.works || []) works.set(id, work);
    for (const [code, name] of state.participantNames || []) participantNames.set(code, name);
    for (const [code, task] of state.participantTasks || []) participantTasks.set(code, task);
  } catch {
    // First run or partial local state is fine for this prototype.
  }
  try {
    const storedSettings = JSON.parse(await readFile(studySettingsPath, "utf8"));
    studySettings = {
      ...defaultStudySettings,
      ...storedSettings,
      semanticPrompts: {
        ...defaultStudySettings.semanticPrompts,
        ...(storedSettings.semanticPrompts || {}),
      },
    };
  } catch {
    // Environment defaults are used until the local admin saves settings.
  }
  try {
    const rawEvents = await readFile(eventsPath, "utf8");
    for (const line of rawEvents.split("\n")) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        // A partial final line must not prevent the study from starting.
      }
    }
  } catch {
    // First run has no event log yet.
  }
}

async function saveState() {
  await mkdir(storageDir, { recursive: true });
  await writeFile(statePath, JSON.stringify({
    sessions: [...sessions.entries()],
    assets: [...assets.entries()],
    jobs: [...jobs.entries()],
    versions: [...versions.entries()],
    works: [...works.entries()],
    participantNames: [...participantNames.entries()],
    participantTasks: [...participantTasks.entries()],
  }, null, 2));
}

function nowIso() {
  return new Date().toISOString();
}

async function saveStudySettings() {
  await mkdir(storageDir, { recursive: true });
  await writeFile(studySettingsPath, JSON.stringify(studySettings, null, 2));
  await chmod(studySettingsPath, 0o600).catch(() => undefined);
}

async function appendStudyEvent(event) {
  const record = { ...event, createdAt: event.createdAt || nowIso() };
  events.push(record);
  await mkdir(storageDir, { recursive: true });
  await appendFile(eventsPath, `${JSON.stringify(record)}\n`);
  return record;
}

function publicStudySettings() {
  const maskSecret = (value) => {
    const secret = String(value || "");
    if (!secret) return "";
    return `••••••••${secret.length > 4 ? secret.slice(-4) : ""}`;
  };
  return {
    runningHubConfigured: Boolean(studySettings.runningHubApiKey),
    seedanceConfigured: Boolean(studySettings.seedanceApiKey),
    runningHubKeyMasked: maskSecret(studySettings.runningHubApiKey),
    seedanceKeyMasked: maskSecret(studySettings.seedanceApiKey),
    runningHubWorkflowId: studySettings.runningHubWorkflowId,
    seedanceModel: studySettings.seedanceModel,
    runningHubPrompt: studySettings.runningHubPrompt,
    negativePrompt: studySettings.negativePrompt,
    semanticPrompts: studySettings.semanticPrompts,
    width: studySettings.width,
    height: studySettings.height,
    frames: studySettings.frames,
    frameRate: studySettings.frameRate,
  };
}

function clampInteger(value, fallback, min, max) {
  const number = Math.round(Number(value));
  return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
}

function updateStudySettings(input) {
  const next = input && typeof input === "object" ? input : {};
  const semanticPrompts = next.semanticPrompts && typeof next.semanticPrompts === "object"
    ? next.semanticPrompts
    : {};
  const nextRunningHubKey = String(next.runningHubApiKey || "").trim();
  const nextSeedanceKey = String(next.seedanceApiKey || "").trim();
  studySettings = {
    ...studySettings,
    runningHubApiKey: next.clearRunningHubApiKey
      ? ""
      : (!nextRunningHubKey.startsWith("••••••••") && nextRunningHubKey) || studySettings.runningHubApiKey,
    seedanceApiKey: next.clearSeedanceApiKey
      ? ""
      : (!nextSeedanceKey.startsWith("••••••••") && nextSeedanceKey) || studySettings.seedanceApiKey,
    runningHubWorkflowId: /^\d{10,}$/.test(String(next.runningHubWorkflowId || "").trim())
      ? String(next.runningHubWorkflowId).trim()
      : studySettings.runningHubWorkflowId,
    seedanceModel: seedanceModels.has(String(next.seedanceModel || "").trim())
      ? String(next.seedanceModel).trim()
      : studySettings.seedanceModel,
    runningHubPrompt: String(next.runningHubPrompt ?? studySettings.runningHubPrompt).trim() || defaultStudySettings.runningHubPrompt,
    negativePrompt: String(next.negativePrompt ?? studySettings.negativePrompt).trim(),
    semanticPrompts: {
      open_palm: String(semanticPrompts.open_palm ?? studySettings.semanticPrompts.open_palm).trim() || defaultStudySettings.semanticPrompts.open_palm,
      pinch: String(semanticPrompts.pinch ?? studySettings.semanticPrompts.pinch).trim() || defaultStudySettings.semanticPrompts.pinch,
      fist: String(semanticPrompts.fist ?? studySettings.semanticPrompts.fist).trim() || defaultStudySettings.semanticPrompts.fist,
    },
    width: clampInteger(next.width, studySettings.width, 64, 2048),
    height: clampInteger(next.height, studySettings.height, 64, 2048),
    frames: clampInteger(next.frames, studySettings.frames, 2, 241),
    frameRate: clampInteger(next.frameRate, studySettings.frameRate, 1, 60),
  };
  return publicStudySettings();
}

async function ensureExecutable(filePath) {
  if (!filePath || !filePath.includes("/")) return;
  try {
    await chmod(filePath, 0o755);
  } catch {
    // The bundled binary may already be executable or managed by the OS.
  }
}

function makeId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function safeName(name, fallback) {
  return basename(String(name || fallback)).replace(/[/:\\]/g, "-").trim() || fallback;
}

function safeDecode(value) {
  try {
    return decodeURIComponent(String(value || ""));
  } catch {
    return String(value || "");
  }
}

function safeRelativeName(name, fallback) {
  const parts = String(name || "")
    .split(/[\\/]+/)
    .map((part) => safeName(safeDecode(part), ""))
    .filter(Boolean);
  return parts.length ? parts.join("/") : fallback;
}

function outputRelativeNameFromUrl(outputUrl, fallback = "output.mp4") {
  const text = String(outputUrl || "");
  const marker = "/media/outputs/";
  const index = text.indexOf(marker);
  return safeRelativeName(index >= 0 ? text.slice(index + marker.length) : basename(text), fallback);
}

function resolveOutputPath(relativeName, fallback = "output.mp4") {
  return resolve(outputDir, ...safeRelativeName(relativeName, fallback).split("/"));
}

function extensionFromMime(mimeType, fallback = ".bin") {
  return {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "application/json": ".json",
  }[mimeType] || fallback;
}

function json(res, status, payload, headers = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

function error(res, status, code, message) {
  json(res, status, { error: { code, message } });
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin && (origin === config.frontendOrigin || origin.startsWith("http://localhost:") || origin.startsWith("http://127.0.0.1:"))) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "Origin");
  }
  res.setHeader("access-control-allow-credentials", "true");
  res.setHeader("access-control-allow-methods", "GET,POST,PATCH,PUT,DELETE,OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type,x-client-request-id");
}

function parseCookies(req) {
  return Object.fromEntries(
    String(req.headers.cookie || "")
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const index = part.indexOf("=");
        return [decodeURIComponent(part.slice(0, index)), decodeURIComponent(part.slice(index + 1))];
      })
  );
}

async function readRequestText(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req) {
  const raw = await readRequestText(req);
  return raw ? JSON.parse(raw) : {};
}

async function readFormData(req) {
  const request = new Request(`http://localhost${req.url}`, {
    method: req.method,
    headers: req.headers,
    body: Readable.toWeb(req),
    duplex: "half",
  });
  return request.formData();
}

function sessionFromRequest(req) {
  const cookies = parseCookies(req);
  return sessions.get(cookies.motion_session) || null;
}

function requireSession(req, res) {
  const session = sessionFromRequest(req);
  if (!session) {
    error(res, 401, "SESSION_NOT_FOUND", "当前会话不存在，请重新输入参与者编号。");
    return null;
  }
  return session;
}

async function createParticipantSession(participantCode) {
  const code = String(participantCode || "").trim();
  if (!/^[\w-]{1,64}$/.test(code)) return null;
  const sessionId = makeId("session");
  const session = {
    participant: { id: `participant_${code}`, code },
    project: { id: `project_${code}`, title: "Study Project" },
  };
  sessions.set(sessionId, session);
  await saveState();
  await appendStudyEvent({
    projectId: session.project.id,
    eventType: "session_started",
    eventData: { participantCode: code, sessionId },
  });
  return { session, sessionId };
}

function ensureProjectSession(projectId) {
  if (!projectId) return null;
  const existing = [...sessions.values()].find((session) => session.project.id === projectId);
  if (existing) return existing;
  const code = String(projectId).replace(/^project_/, "") || "local";
  const session = {
    participant: { id: `participant_${code}`, code },
    project: { id: projectId, title: "Study Project" },
  };
  sessions.set(makeId("session"), session);
  void saveState();
  return session;
}

function apiKeyFromRequest() {
  return String(studySettings.runningHubApiKey || "").trim();
}

function seedanceApiKeyFromRequest() {
  return String(studySettings.seedanceApiKey || "").trim();
}

function isLocalAddress(address) {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function isLocalAdminRequest(req) {
  const host = String(req.headers.host || "").toLowerCase();
  return isLocalAddress(req.socket.remoteAddress)
    && !req.headers["x-forwarded-host"]
    && (host.startsWith("127.0.0.1:") || host.startsWith("localhost:") || host === "127.0.0.1" || host === "localhost");
}

function participantCodeForProject(projectId) {
  return [...sessions.values()].find((session) => session.project.id === projectId)?.participant.code
    || String(projectId || "").replace(/^project_/, "")
    || "unknown";
}

function participantNameForCode(code) {
  return participantNames.get(code) || code;
}

function normalizedParticipantNumber(code) {
  const rawCode = String(code || "").trim().toUpperCase();
  if (legacyParticipantCodeAliases.has(rawCode)) return legacyParticipantCodeAliases.get(rawCode);
  const displayValue = participantNameForCode(code);
  const displayMatch = String(displayValue || "").trim().match(/^P?0*(\d{1,2})$/i);
  if (displayMatch) return `P${displayMatch[1].padStart(2, "0")}`;
  const rawMatch = rawCode.match(/^P?0*(\d{1,2})$/);
  return rawMatch ? `P${rawMatch[1].padStart(2, "0")}` : null;
}

function participantTaskForCode(code) {
  const storedTask = String(participantTasks.get(code) || "").trim().toUpperCase();
  if (["A", "B", "C"].includes(storedTask)) return storedTask;
  const participantNumber = normalizedParticipantNumber(code);
  return participantNumber ? defaultParticipantTaskAssignments.get(participantNumber) || null : null;
}

function studyOverview() {
  const summaries = new Map();
  const ensureSummary = (code, projectId = `project_${code}`) => {
    if (!summaries.has(code)) {
      summaries.set(code, {
        participantCode: code,
        participantName: participantNameForCode(code),
        participantTask: participantTaskForCode(code),
        projectId,
        firstSeenAt: null,
        lastSeenAt: null,
        sessionCount: 0,
        eventCount: 0,
        generationAttempts: 0,
        generationSucceeded: 0,
        generationFailed: 0,
        versionCount: 0,
        workCount: 0,
        confirmedGestures: 0,
        modes: {},
      });
    }
    return summaries.get(code);
  };

  for (const session of sessions.values()) {
    ensureSummary(session.participant.code, session.project.id).sessionCount += 1;
  }
  for (const event of events) {
    const code = participantCodeForProject(event.projectId);
    const summary = ensureSummary(code, event.projectId);
    summary.eventCount += 1;
    summary.firstSeenAt = !summary.firstSeenAt || event.createdAt < summary.firstSeenAt ? event.createdAt : summary.firstSeenAt;
    summary.lastSeenAt = !summary.lastSeenAt || event.createdAt > summary.lastSeenAt ? event.createdAt : summary.lastSeenAt;
    if (event.eventType === "gesture_confirmed") summary.confirmedGestures += 1;
  }
  for (const job of jobs.values()) {
    const projectId = job.projectId || versions.get(job.versionId)?.projectId;
    const code = participantCodeForProject(projectId);
    const summary = ensureSummary(code, projectId);
    summary.generationAttempts += 1;
    if (job.status === "SUCCEEDED") summary.generationSucceeded += 1;
    if (job.status === "FAILED") summary.generationFailed += 1;
    summary.modes[job.mode] = (summary.modes[job.mode] || 0) + 1;
    summary.firstSeenAt = !summary.firstSeenAt || job.createdAt < summary.firstSeenAt ? job.createdAt : summary.firstSeenAt;
    const jobLastSeen = job.completedAt || job.createdAt;
    summary.lastSeenAt = !summary.lastSeenAt || jobLastSeen > summary.lastSeenAt ? jobLastSeen : summary.lastSeenAt;
  }
  for (const version of versions.values()) ensureSummary(participantCodeForProject(version.projectId), version.projectId).versionCount += 1;
  for (const work of works.values()) ensureSummary(participantCodeForProject(work.projectId), work.projectId).workCount += 1;

  return {
    generatedAt: nowIso(),
    totals: {
      participants: summaries.size,
      sessions: sessions.size,
      events: events.length,
      jobs: jobs.size,
      versions: versions.size,
      works: works.size,
    },
    settings: publicStudySettings(),
    participants: [...summaries.values()].sort((a, b) => String(b.lastSeenAt || "").localeCompare(String(a.lastSeenAt || ""))),
  };
}

function csvCell(value) {
  const text = typeof value === "object" && value !== null ? JSON.stringify(value) : String(value ?? "");
  return `"${text.replaceAll('"', '""')}"`;
}

function overviewCsv() {
  const overview = studyOverview();
  const columns = [
    "participantCode", "participantName", "participantTask", "projectId", "firstSeenAt", "lastSeenAt", "sessionCount",
    "eventCount", "generationAttempts", "generationSucceeded", "generationFailed",
    "versionCount", "workCount", "confirmedGestures", "modes",
  ];
  return [
    columns.map(csvCell).join(","),
    ...overview.participants.map((participant) => columns.map((column) => csvCell(participant[column])).join(",")),
  ].join("\n");
}

function durationBetween(start, end) {
  const startMs = Date.parse(String(start || ""));
  const endMs = Date.parse(String(end || ""));
  return Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : null;
}

function normalizeStudyTelemetry(value) {
  const source = value && typeof value === "object" ? value : {};
  const cleanDate = (date) => Number.isFinite(Date.parse(String(date || ""))) ? String(date) : undefined;
  const cleanDuration = (duration) => Number.isFinite(Number(duration)) ? Math.max(0, Math.round(Number(duration))) : undefined;
  const cleanInput = (input) => input && typeof input === "object" ? {
    startedAt: cleanDate(input.startedAt),
    lastInputAt: cleanDate(input.lastInputAt),
    inputToSubmitMs: cleanDuration(input.inputToSubmitMs),
    changeCount: Number.isFinite(Number(input.changeCount)) ? Math.max(0, Math.round(Number(input.changeCount))) : undefined,
  } : undefined;
  return {
    pageOpenedAt: cleanDate(source.pageOpenedAt),
    phaseEnteredAt: cleanDate(source.phaseEnteredAt),
    clientSubmittedAt: cleanDate(source.clientSubmittedAt),
    promptStartedAt: cleanDate(source.promptStartedAt),
    promptLastInputAt: cleanDate(source.promptLastInputAt),
    promptTypingMs: cleanDuration(source.promptTypingMs),
    promptChangeCount: Number.isFinite(Number(source.promptChangeCount)) ? Math.max(0, Math.round(Number(source.promptChangeCount))) : undefined,
    promptInputToSubmitMs: cleanDuration(source.promptInputToSubmitMs),
    controlTarget: ["object", "camera", "semantic"].includes(source.controlTarget) ? source.controlTarget : undefined,
    objectInput: cleanInput(source.objectInput),
    cameraInput: cleanInput(source.cameraInput),
  };
}

function publicAsset(asset) {
  if (!asset) return null;
  return {
    id: asset.id,
    projectId: asset.projectId,
    originalName: asset.originalName,
    mimeType: asset.mimeType,
    previewUrl: asset.previewUrl,
  };
}

function participantStudyDetail(participantCode) {
  const code = String(participantCode || "").trim();
  const projectIds = new Set([...sessions.values()]
    .filter((session) => session.participant.code === code)
    .map((session) => session.project.id));
  if (!projectIds.size) projectIds.add(`project_${code}`);
  const belongs = (projectId) => projectIds.has(projectId) || participantCodeForProject(projectId) === code;
  const participantEvents = events.filter((event) => belongs(event.projectId)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const participantVersions = [...versions.values()].filter((version) => belongs(version.projectId));
  const versionsByJob = new Map(participantVersions.map((version) => [version.sourceJobId, version]));
  const participantJobs = [...jobs.values()]
    .filter((job) => belongs(job.projectId || versionsByJob.get(job.id)?.projectId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((job) => {
      const version = job.versionId ? versions.get(job.versionId) : versionsByJob.get(job.id);
      const reference = publicAsset(assets.get(job.studyData?.referenceAssetId));
      const promptOriginal = job.studyData?.promptOriginal
        ?? (job.mode === "text_edit" ? version?.instruction : version?.brief)
        ?? "";
      return {
        id: job.id,
        mode: job.mode,
        status: job.status,
        createdAt: job.createdAt,
        completedAt: job.completedAt,
        generationWaitMs: durationBetween(job.createdAt, job.completedAt),
        error: job.error || null,
        remoteTaskId: job.remoteTaskId || null,
        study: job.studyData ? {
          ...job.studyData,
          promptOriginal,
        } : { promptOriginal },
        reference,
        version: version ? {
          id: version.id,
          title: version.title,
          sourceType: version.sourceType,
          createdAt: version.createdAt,
          brief: version.brief,
          instruction: version.instruction,
          outputUrl: version.outputUrl,
          motionMapUrl: version.motionMapUrl || null,
          posterUrl: version.posterUrl || null,
          archivedAt: version.archivedAt || null,
        } : null,
      };
    });
  return {
    participantCode: code,
    participantName: participantNameForCode(code),
    participantTask: participantTaskForCode(code),
    projectIds: [...projectIds],
    generatedAt: nowIso(),
    events: participantEvents,
    jobs: participantJobs,
    versions: participantVersions.map((version) => ({
      id: version.id,
      title: version.title,
      sourceType: version.sourceType,
      createdAt: version.createdAt,
      brief: version.brief,
      instruction: version.instruction,
      outputUrl: version.outputUrl,
      motionMapUrl: version.motionMapUrl || null,
      posterUrl: version.posterUrl || null,
      archivedAt: version.archivedAt || null,
    })),
    works: [...works.values()].filter((work) => belongs(work.projectId)).map((work) => ({
      id: work.id,
      title: work.title,
      createdAt: work.createdAt,
      outputUrl: work.outputUrl,
      posterUrl: work.posterUrl || null,
    })),
    assets: [...assets.values()].filter((asset) => belongs(asset.projectId)).map(publicAsset),
  };
}

function applyServerStudySettings(input) {
  const next = {
    ...input,
    settings: {
      ...(input.settings || {}),
      width: studySettings.width,
      height: studySettings.height,
      frames: studySettings.frames,
      frameRate: studySettings.frameRate,
      workflowId: studySettings.runningHubWorkflowId,
      seedanceModel: studySettings.seedanceModel,
    },
  };
  if (input.mode === "motion_edit") {
    next.brief = Object.prototype.hasOwnProperty.call(input, "brief")
      ? String(input.brief ?? "")
      : studySettings.runningHubPrompt;
    next.negativePrompt = Object.prototype.hasOwnProperty.call(input, "negativePrompt")
      ? String(input.negativePrompt ?? "")
      : studySettings.negativePrompt;
  }
  if (input.mode === "gesture_semantic") {
    const prompt = String(input.brief || "").trim();
    const strength = clampInteger(input.semanticStrength, 0, 0, 100);
    next.brief = `${prompt}\nApply this effect at ${strength}% strength. Keep the effect natural and do not display this instruction as text.`;
    next.semanticStrength = strength;
    delete next.target;
    delete next.gesture;
  }
  return next;
}

function mediaUrl(kind, fileName) {
  return `/media/${kind}/${safeRelativeName(fileName, "file").split("/").map(encodeURIComponent).join("/")}`;
}

async function probeVideoDimensions(filePath) {
  return new Promise((resolveProbe) => {
    const ffprobe = spawn(config.ffprobePath, [
      "-v", "error",
      "-select_streams", "v:0",
      "-show_entries", "stream=width,height:format=duration",
      "-of", "json",
      filePath,
    ]);
    let stdout = "";
    ffprobe.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    ffprobe.on("error", () => resolveProbe(null));
    ffprobe.on("close", (code) => {
      if (code !== 0) return resolveProbe(null);
      try {
        const parsed = JSON.parse(stdout);
        const stream = parsed?.streams?.[0];
        const width = Number(stream?.width);
        const height = Number(stream?.height);
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return resolveProbe(null);
        const duration = Number(parsed?.format?.duration);
        return resolveProbe({
          videoWidth: width,
          videoHeight: height,
          pixelCount: width * height,
          ...(Number.isFinite(duration) && duration > 0 ? { duration } : {}),
        });
      } catch {
        return resolveProbe(null);
      }
    });
  });
}

async function enrichVersionMediaInfo(version) {
  if (!version || version.outputType !== "video") return version;
  if (version.videoWidth && version.videoHeight && version.pixelCount && Number(version.duration) > 0) return version;
  const outputName = outputRelativeNameFromUrl(version.outputUrl, version.fileName || "output.mp4");
  if (!outputName) return version;
  const dimensions = await probeVideoDimensions(resolveOutputPath(outputName));
  if (!dimensions) return version;
  Object.assign(version, dimensions);
  return version;
}

async function sendFile(req, res, filePath, mimeType = "application/octet-stream", cacheControl = "public, max-age=31536000, immutable") {
  try {
    const fileStat = await stat(filePath);
    const size = fileStat.size;
    const baseHeaders = {
      "accept-ranges": "bytes",
      "cache-control": cacheControl,
      "content-type": mimeType,
    };
    const range = String(req.headers.range || "").match(/^bytes=(\d*)-(\d*)$/);
    if (range) {
      const requestedStart = range[1] ? Number(range[1]) : null;
      const requestedEnd = range[2] ? Number(range[2]) : null;
      const start = requestedStart === null ? Math.max(0, size - (requestedEnd || 0)) : requestedStart;
      const end = requestedStart === null ? size - 1 : Math.min(requestedEnd ?? size - 1, size - 1);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= size) {
        res.writeHead(416, { ...baseHeaders, "content-range": `bytes */${size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        ...baseHeaders,
        "content-length": end - start + 1,
        "content-range": `bytes ${start}-${end}/${size}`,
      });
      if (req.method === "HEAD") return res.end();
      createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { ...baseHeaders, "content-length": size });
    if (req.method === "HEAD") return res.end();
    createReadStream(filePath).pipe(res);
  } catch {
    error(res, 404, "MEDIA_NOT_FOUND", "文件不存在。");
  }
}

async function proxyRemoteMedia(req, res, remoteUrl) {
  try {
    const requestHeaders = {};
    if (req.headers.range) requestHeaders.Range = req.headers.range;
    const response = await fetch(remoteUrl, {
      method: req.method === "HEAD" ? "HEAD" : "GET",
      headers: requestHeaders,
      redirect: "follow",
    });
    if (!response.ok && response.status !== 206) return error(res, 502, "REMOTE_MEDIA_FAILED", `远程视频暂时不可用：${response.status}`);
    const responseHeaders = {
      "accept-ranges": response.headers.get("accept-ranges") || "bytes",
      "cache-control": "public, max-age=60",
      "content-type": response.headers.get("content-type") || "video/mp4",
    };
    for (const header of ["content-length", "content-range", "etag", "last-modified"]) {
      const value = response.headers.get(header);
      if (value) responseHeaders[header] = value;
    }
    res.writeHead(response.status, responseHeaders);
    if (req.method === "HEAD" || !response.body) return res.end();
    Readable.fromWeb(response.body)
      .on("error", () => res.destroy())
      .pipe(res);
  } catch {
    if (!res.headersSent) return error(res, 502, "REMOTE_MEDIA_UNAVAILABLE", "远程视频连接暂时不可用。");
    res.destroy();
  }
}

function mimeFromFileName(fileName, fallback = "application/octet-stream") {
  const ext = extname(fileName).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".webm") return "video/webm";
  if (ext === ".json") return "application/json";
  if (ext === ".html") return "text/html; charset=utf-8";
  if (ext === ".js") return "text/javascript; charset=utf-8";
  if (ext === ".css") return "text/css; charset=utf-8";
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".ico") return "image/x-icon";
  return fallback;
}

async function sendFrontendFile(req, res, pathname) {
  if (req.method !== "GET" && req.method !== "HEAD") return error(res, 405, "METHOD_NOT_ALLOWED", "请求方法不支持。");
  const safeBase = resolve(config.frontendDistDir);
  const requestedPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  let filePath = resolve(safeBase, requestedPath);
  if (!filePath.startsWith(safeBase)) return error(res, 403, "FORBIDDEN", "资源不可访问。");
  try {
    const fileStat = await stat(filePath);
    if (fileStat.isDirectory()) filePath = resolve(filePath, "index.html");
  } catch {
    filePath = resolve(safeBase, "index.html");
  }
  return sendFile(res, filePath, mimeFromFileName(filePath, "text/html; charset=utf-8"));
}

async function listExtractedFrames(versionId) {
  const directory = resolve(frameDir, safeName(versionId, "version"));
  try {
    const files = (await readdir(directory)).filter((file) => /^frame_\d+\.jpg$/i.test(file)).sort();
    return files.map((file, index) => ({
      index: index + 1,
      time: Number((index / 24).toFixed(4)),
      url: mediaUrl(`frames/${safeName(versionId, "version")}`, file),
    }));
  } catch {
    return [];
  }
}

async function ensureVersionVideoPath(version) {
  const outputName = outputRelativeNameFromUrl(version.outputUrl, version.fileName || "output.mp4");
  const inputPath = resolveOutputPath(outputName);
  try {
    await stat(inputPath);
    return inputPath;
  } catch {
    // Older versions may not have been downloaded locally, so recover from
    // the provider URL before attempting to extract frames.
  }

  const remoteUrl = String(version.remoteOutputUrl || "");
  if (!/^https?:\/\//i.test(remoteUrl)) throw new Error("视频文件不存在，无法抽取帧。");
  const response = await fetch(remoteUrl);
  if (!response.ok) throw new Error(`视频文件下载失败：${response.status}`);
  await mkdir(dirname(inputPath), { recursive: true });
  await writeFile(inputPath, Buffer.from(await response.arrayBuffer()));
  await optimizeMp4ForStreaming(inputPath, response.headers.get("content-type") || "video/mp4");
  return inputPath;
}

async function runFfmpeg(args) {
  await ensureExecutable(config.ffmpegPath);
  await new Promise((resolveRun, rejectRun) => {
    const ffmpeg = spawn(config.ffmpegPath, args);
    let stderr = "";
    ffmpeg.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    ffmpeg.on("error", rejectRun);
    ffmpeg.on("close", (code) => {
      if (code === 0) return resolveRun();
      return rejectRun(new Error(stderr.trim() || `视频剪辑失败（ffmpeg exit ${code}）。`));
    });
  });
}

async function optimizeMp4ForStreaming(filePath, mimeType = "video/mp4") {
  if (mimeType !== "video/mp4" && extname(filePath).toLowerCase() !== ".mp4") return;
  const temporaryPath = `${filePath}.faststart.mp4`;
  await runFfmpeg([
    "-hide_banner", "-loglevel", "error", "-y",
    "-i", filePath,
    "-map", "0",
    "-c", "copy",
    "-movflags", "+faststart",
    temporaryPath,
  ]);
  await rename(temporaryPath, filePath);
}

async function createVideoPoster(videoPath, posterPath) {
  await mkdir(dirname(posterPath), { recursive: true });
  await runFfmpeg([
    "-hide_banner", "-loglevel", "error", "-y",
    "-ss", "0.15",
    "-i", videoPath,
    "-frames:v", "1",
    "-vf", "scale=640:-2",
    "-q:v", "3",
    posterPath,
  ]);
}

async function ensureVersionPoster(version) {
  if (!version || version.outputType !== "video") return version;
  const posterName = `${safeName(version.id, "version")}.jpg`;
  const posterPath = resolve(posterDir, posterName);
  try {
    await stat(posterPath);
  } catch {
    const previewName = outputRelativeNameFromUrl(version.previewUrl || version.motionMapUrl || version.outputUrl, "");
    if (!previewName) return version;
    await createVideoPoster(resolveOutputPath(previewName), posterPath).catch(() => undefined);
  }
  try {
    await stat(posterPath);
    version.posterUrl = mediaUrl("posters", posterName);
  } catch {
    // A missing poster must not hide an otherwise valid generated video.
  }
  return version;
}

async function ensureWorkPoster(work) {
  if (!work?.outputUrl) return work;
  const posterName = `${safeName(work.id, "work")}.jpg`;
  const posterPath = resolve(posterDir, posterName);
  try {
    await stat(posterPath);
  } catch {
    const outputName = outputRelativeNameFromUrl(work.outputUrl, "");
    if (!outputName) return work;
    await createVideoPoster(resolveOutputPath(outputName), posterPath).catch(() => undefined);
  }
  try {
    await stat(posterPath);
    work.posterUrl = mediaUrl("posters", posterName);
  } catch {
    // Work playback still remains available if poster extraction fails.
  }
  return work;
}

function clipTime(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  const safe = Number.isFinite(parsed) ? parsed : fallback;
  return Math.min(Math.max(safe, minimum), maximum);
}

async function createWorkVideo(input) {
  const projectId = String(input?.projectId || "").trim();
  const requestedClips = Array.isArray(input?.clips) ? input.clips : [];
  if (!projectId) throw new Error("作品缺少项目 ID。");
  if (!requestedClips.length) throw new Error("请至少选择一个版本进行剪辑。");
  if (requestedClips.length > 12) throw new Error("一次最多可剪辑 12 个版本。");
  ensureProjectSession(projectId);

  const clips = [];
  for (const requestedClip of requestedClips) {
    const version = versions.get(String(requestedClip?.versionId || ""));
    if (!version || version.projectId !== projectId || version.outputType !== "video") {
      throw new Error("所选版本不可用于剪辑。");
    }
    const inputPath = await ensureVersionVideoPath(version);
    const media = await probeVideoDimensions(inputPath);
    const sourceDuration = Number(media?.duration || version.duration);
    if (!Number.isFinite(sourceDuration) || sourceDuration <= 0) {
      throw new Error(`无法读取“${version.title}”的视频时长。`);
    }
    const start = clipTime(requestedClip.start, 0, 0, Math.max(0, sourceDuration - 0.05));
    const end = clipTime(requestedClip.end, sourceDuration, start + 0.05, sourceDuration);
    clips.push({ version, inputPath, start, end, duration: end - start });
  }

  const id = makeId("work");
  const relativeName = `works/${id}.mp4`;
  const outputPath = resolveOutputPath(relativeName);
  await mkdir(dirname(outputPath), { recursive: true });
  const filterParts = clips.map((clip, index) => (
    `[${index}:v]trim=start=${clip.start.toFixed(3)}:end=${clip.end.toFixed(3)},setpts=PTS-STARTPTS,scale=848:480:force_original_aspect_ratio=decrease,pad=848:480:(ow-iw)/2:(oh-ih)/2:color=black,fps=24,format=yuv420p[v${index}]`
  ));
  const concatInputs = clips.map((_, index) => `[v${index}]`).join("");
  const filterGraph = `${filterParts.join(";")};${concatInputs}concat=n=${clips.length}:v=1:a=0[outv]`;
  await runFfmpeg([
    "-hide_banner", "-loglevel", "error", "-y",
    ...clips.flatMap((clip) => ["-i", clip.inputPath]),
    "-filter_complex", filterGraph,
    "-map", "[outv]",
    "-an",
    "-c:v", "libx264",
    "-preset", "fast",
    "-crf", "20",
    "-movflags", "+faststart",
    outputPath,
  ]);
  const media = await probeVideoDimensions(outputPath);
  const work = {
    id,
    projectId,
    title: String(input?.title || "Untitled Work").trim().slice(0, 100) || "Untitled Work",
    outputUrl: mediaUrl("outputs", relativeName),
    outputType: "video",
    mimeType: "video/mp4",
    fileName: basename(relativeName),
    duration: Number(media?.duration || clips.reduce((total, clip) => total + clip.duration, 0)),
    clips: clips.map((clip) => ({
      versionId: clip.version.id,
      start: clip.start,
      end: clip.end,
      duration: clip.duration,
      title: clip.version.title,
      sourceType: clip.version.sourceType,
    })),
    createdAt: nowIso(),
  };
  await ensureWorkPoster(work);
  works.set(work.id, work);
  await saveState();
  return work;
}

async function extractVersionFrames(versionId) {
  const version = versions.get(versionId);
  if (!version || version.outputType !== "video") throw new Error("视频版本不存在。");
  const inputPath = await ensureVersionVideoPath(version);
  const safeVersionId = safeName(versionId, "version");
  const targetDir = resolve(frameDir, safeVersionId);
  await mkdir(targetDir, { recursive: true });
  const existing = await listExtractedFrames(versionId);
  if (existing.length) return existing;
  await ensureExecutable(config.ffmpegPath);
  const pattern = resolve(targetDir, "frame_%06d.jpg");
  await new Promise((resolveFrames, rejectFrames) => {
    const ffmpeg = spawn(config.ffmpegPath, [
      "-hide_banner",
      "-loglevel", "error",
      "-y",
      "-i", inputPath,
      "-vf", "fps=24,scale=848:480:force_original_aspect_ratio=increase,crop=848:480",
      "-q:v", "2",
      pattern,
    ]);
    let stderr = "";
    ffmpeg.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    ffmpeg.on("error", rejectFrames);
    ffmpeg.on("close", (code) => {
      if (code === 0) resolveFrames();
      else rejectFrames(new Error(stderr || `ffmpeg 抽帧失败：${code}`));
    });
  });
  const frames = await listExtractedFrames(versionId);
  if (!frames.length) throw new Error("没有抽取到视频帧。");
  return frames;
}

function setJobStatus(job, status, patch = {}) {
  Object.assign(job, { status, ...patch });
  void saveState();
}

function titleForMode(input) {
  const labels = {
    initial: "Initial motion",
    text_edit: "Text edit",
    motion_edit: "Gesture edit",
    gesture_semantic: "Gesture semantics",
    combined_edit: "Combined edit",
  };
  return `${labels[input.mode] || "Motion"} - ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;
}

function versionForJob(input, job, outputUrl, outputType = "video", mimeType = "video/mp4", patch = {}) {
  return {
    id: makeId("version"),
    projectId: input.projectId,
    sourceJobId: job.id,
    parentVersionId: input.baseVersionId || null,
    title: titleForMode(input),
    sourceType: input.mode,
    target: input.target,
    brief: input.brief,
    instruction: input.instruction,
    outputUrl,
    outputType,
    mimeType,
    fileName: basename(outputUrl),
    createdAt: nowIso(),
    ...patch,
  };
}

async function deleteVersionFiles(version) {
  const outputNames = new Set([
    outputRelativeNameFromUrl(version.outputUrl || "", ""),
    outputRelativeNameFromUrl(version.motionMapUrl || "", ""),
    outputRelativeNameFromUrl(version.previewUrl || "", ""),
  ].filter(Boolean));
  for (const outputName of outputNames) await unlink(resolveOutputPath(outputName)).catch(() => undefined);
  await rm(resolve(frameDir, safeName(version.id, "version")), { recursive: true, force: true }).catch(() => undefined);
  await unlink(resolve(posterDir, `${safeName(version.id, "version")}.jpg`)).catch(() => undefined);
}

async function deleteParticipantData(participantCode) {
  const code = String(participantCode || "").trim();
  const projectIds = new Set([...sessions.values()]
    .filter((session) => session.participant.code === code)
    .map((session) => session.project.id));
  projectIds.add(`project_${code}`);
  const belongs = (projectId) => projectIds.has(projectId) || participantCodeForProject(projectId) === code;
  const participantVersions = [...versions.values()].filter((version) => belongs(version.projectId));
  const participantWorks = [...works.values()].filter((work) => belongs(work.projectId));
  const participantAssets = [...assets.values()].filter((asset) => belongs(asset.projectId));
  const participantSessionIds = [...sessions.entries()]
    .filter(([, session]) => session.participant.code === code || projectIds.has(session.project.id))
    .map(([sessionId]) => sessionId);
  const participantJobs = [...jobs.values()].filter((job) => {
    const version = job.versionId ? versions.get(job.versionId) : null;
    return belongs(job.projectId || version?.projectId);
  });

  for (const version of participantVersions) await deleteVersionFiles(version);
  for (const work of participantWorks) {
    const outputName = outputRelativeNameFromUrl(work.outputUrl, work.fileName || "");
    if (outputName) await rm(resolveOutputPath(outputName), { force: true }).catch(() => undefined);
    await unlink(resolve(posterDir, `${safeName(work.id, "work")}.jpg`)).catch(() => undefined);
  }
  for (const asset of participantAssets) {
    const localPath = resolve(String(asset.localPath || ""));
    if (localPath.startsWith(`${assetDir}/`)) await unlink(localPath).catch(() => undefined);
  }

  const deletedJobIds = new Set(participantJobs.map((job) => job.id));
  for (const sessionId of participantSessionIds) sessions.delete(sessionId);
  for (const asset of participantAssets) assets.delete(asset.id);
  for (const job of participantJobs) jobs.delete(job.id);
  for (const version of participantVersions) versions.delete(version.id);
  for (const work of participantWorks) works.delete(work.id);
  for (const [requestId, jobId] of requestToJob) if (deletedJobIds.has(jobId)) requestToJob.delete(requestId);
  participantNames.delete(code);
  participantTasks.delete(code);

  const remainingEvents = events.filter((event) => !belongs(event.projectId));
  const deletedEventCount = events.length - remainingEvents.length;
  events.splice(0, events.length, ...remainingEvents);
  await mkdir(storageDir, { recursive: true });
  await writeFile(eventsPath, events.length ? `${events.map((event) => JSON.stringify(event)).join("\n")}\n` : "");
  await saveState();

  return {
    sessions: participantSessionIds.length,
    events: deletedEventCount,
    jobs: participantJobs.length,
    versions: participantVersions.length,
    works: participantWorks.length,
    assets: participantAssets.length,
  };
}

function extractGestureTracks(gesture) {
  return [
    { side: "left", hand: gesture?.leftHand },
    { side: "right", hand: gesture?.rightHand },
  ].flatMap(({ side, hand }) => {
    if (!hand) return [];
    if (Array.isArray(hand.pathSegments) && hand.pathSegments.length) {
      return hand.pathSegments.filter((track) => track?.length >= 2).map((points) => ({ side, points }));
    }
    return hand.pathPoints?.length >= 2 ? [{ side, points: hand.pathPoints }] : [];
  });
}

function scheduleGestureTracks(tracks, trackingMode) {
  const normalizeTrack = (track, startTime) => {
    const points = [...track.points].sort((a, b) => Number(a.t || 0) - Number(b.t || 0));
    const firstTime = Number(points[0]?.t || 0);
    return {
      ...track,
      points: points.map((point) => ({
        ...point,
        t: Math.max(0, Number(point.t || 0) - firstTime + startTime),
      })),
    };
  };

  if (trackingMode === "both") {
    // Both-hand mode treats every captured stroke as a concurrent motion track.
    return tracks.map((track) => normalizeTrack(track, 0));
  }

  // Single-hand modes preserve stroke order and prevent later strokes from
  // overlapping earlier ones, while retaining any pause made while drawing.
  let previousEndTime = 0;
  return [...tracks]
    .sort((a, b) => Number(a.points[0]?.t || 0) - Number(b.points[0]?.t || 0))
    .map((track) => {
      const recordedStartTime = Math.max(0, Number(track.points[0]?.t || 0));
      const startTime = Math.max(recordedStartTime, previousEndTime);
      const scheduledTrack = normalizeTrack(track, startTime);
      previousEndTime = Math.max(previousEndTime, Number(scheduledTrack.points.at(-1)?.t || startTime));
      return scheduledTrack;
    });
}

function interpolatePointAtTime(points, targetTime) {
  if (!points.length) return { x: 0.5, y: 0.5 };
  if (points.length === 1) return points[0];
  const sortedPoints = [...points].sort((a, b) => Number(a.t || 0) - Number(b.t || 0));
  if (targetTime <= Number(sortedPoints[0].t || 0)) return sortedPoints[0];
  if (targetTime >= Number(sortedPoints.at(-1).t || 0)) return sortedPoints.at(-1);
  let nextIndex = sortedPoints.findIndex((point) => Number(point.t || 0) >= targetTime);
  if (nextIndex <= 0) nextIndex = 1;
  const previous = sortedPoints[nextIndex - 1];
  const next = sortedPoints[nextIndex] || previous;
  const span = Math.max(1, Number(next.t || 0) - Number(previous.t || 0));
  const local = Math.max(0, Math.min(1, (targetTime - Number(previous.t || 0)) / span));
  return {
    x: Number(previous.x) + (Number(next.x) - Number(previous.x)) * local,
    y: Number(previous.y) + (Number(next.y) - Number(previous.y)) * local,
  };
}

function workflowSettings(input) {
  const settings = input?.settings || {};
  const whole = (value, fallback, min, max) => {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.max(min, Math.min(max, Math.round(number)));
  };
  const rawWorkflowId = String(settings.workflowId || config.runningHubWorkflowId).trim();
  const workflowId = rawWorkflowId.match(/\/workflow\/(\d+)/)?.[1] || rawWorkflowId;
  const width = whole(settings.width, 896, 896, 2048);
  const height = whole(settings.height, 504, 504, 2048);
  const seedanceSafeSize = width * height >= 409600 ? { width, height } : { width: 896, height: 504 };
  return {
    width: seedanceSafeSize.width,
    height: seedanceSafeSize.height,
    frames: whole(settings.frames, 81, 2, 241),
    frameRate: whole(settings.frameRate, 16, 1, 60),
    workflowId,
  };
}

function gestureToWanMoveSpline(gesture, settings) {
  const targetWidth = settings.width;
  const targetHeight = settings.height;
  const frameCount = settings.frames;
  const tracks = scheduleGestureTracks(extractGestureTracks(gesture), gesture?.trackingMode);
  if (!tracks.length && !gesture?.cameraMotion?.enabled) throw new Error("缺少手势轨迹。");
  if (!tracks.length) {
    return {
      coordinates: "[]",
      pointsStore: "[]",
    };
  }
  const durationMs = Math.max(1, Number(gesture?.durationMs || 0), ...tracks.map((track) => Number(track.points.at(-1)?.t || 0)));
  const colors = { left: "#7258d6", right: "#f0b83f" };
  const names = { left: "Left hand track", right: "Right hand track" };
  const sideCounts = { left: 0, right: 0 };
  const coordinates = tracks.map((track) =>
    Array.from({ length: frameCount }, (_, index) => {
      const targetTime = frameCount <= 1 ? 0 : durationMs * index / (frameCount - 1);
      const point = interpolatePointAtTime(track.points, targetTime);
      return {
        x: Math.max(0, Math.min(targetWidth, Number(point.x) * targetWidth)),
        y: Math.max(0, Math.min(targetHeight, Number(point.y) * targetHeight)),
      };
    })
  );
  const pointsStore = tracks.map((track) => {
    sideCounts[track.side] += 1;
    return {
      points: track.points.map((point) => ({
        x: Math.max(0, Math.min(targetWidth, Number(point.x) * targetWidth)),
        y: Math.max(0, Math.min(targetHeight, Number(point.y) * targetHeight)),
      })),
      color: colors[track.side] || "#2f80ed",
      name: `${names[track.side] || "Hand track"} ${sideCounts[track.side]}`,
    };
  });
  return {
    coordinates: JSON.stringify(coordinates),
    pointsStore: JSON.stringify(pointsStore),
  };
}

function normalizeCameraMotion(gesture) {
  const source = gesture?.cameraMotion;
  if (!source) return null;
  const number = (value, fallback, min, max) => {
    const next = Number(value);
    if (!Number.isFinite(next)) return fallback;
    return Math.max(min, Math.min(max, next));
  };
  return {
    enabled: Boolean(source.enabled),
    panX: Math.round(number(source.panX, 0, -80, 80)),
    panY: Math.round(number(source.panY, 0, -80, 80)),
    zoom: Number(number(source.zoom, 1, 0.9, 1.15).toFixed(2)),
    roll: Number(number(source.roll, 0, -8, 8).toFixed(1)),
    strength: Number(number(source.strength, 0.5, 0, 1).toFixed(2)),
    easing: Math.round(number(source.easing, 3, 0, 4)),
  };
}

function runningHubError(result, fallback) {
  const raw = result?.errorMessage || result?.failedReason?.message || result?.msg || result?.message || fallback;
  if (String(raw).includes("WORKFLOW_NOT_SAVED_OR_NOT_RUNNING")) {
    return "RunningHub workflow 还没有保存或处于可运行状态。请在 RunningHub 打开这个 workflow，保存并手动运行成功一次后，再回到这里点击 Generate。";
  }
  if (String(raw).includes("TASK_CREATE_FAILED_BY_NOT_ENOUGH_POWER_VALUE")) {
    return "RunningHub 账号算力值或余额不足，任务没有被创建。请让研究管理员确认本机控制台里的 RunningHub 账号还有可用 RH 币/算力，或降低分辨率、帧数后再生成。";
  }
  if (String(raw).includes("TASK_QUEUE_MAXED")) {
    return "RunningHub 当前任务队列已满，新的 Motion Edit 任务暂时不能创建。请稍等几分钟再试，或到 RunningHub 任务列表取消正在排队/运行的任务。";
  }
  if (/node|field|字段|节点/i.test(String(raw))) {
    return `${raw}。如果这是 prompt 字段报错，请由研究管理员在本机控制台核对正向/负向 prompt 的节点配置。`;
  }
  return raw;
}

function isRunningHubWorkflowFailure(error) {
  return /WORKFLOW_NOT_EXISTS|WORKFLOW_NOT_SAVED_OR_NOT_RUNNING|工作流运行失败|workflow.*fail|task.*fail|运行失败/i.test(String(error?.message || error || ""));
}

async function runningHubJson(path, body, apiKey) {
  const response = await fetch(`${config.runningHubBaseUrl}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(runningHubError(result, `RunningHub 请求失败：${response.status}`));
  return result;
}

async function uploadRunningHubImage(asset, apiKey) {
  const buffer = await readFile(asset.localPath);
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: asset.mimeType }), asset.originalName);
  const response = await fetch(`${config.runningHubBaseUrl}/openapi/v2/media/upload/binary`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result?.data?.fileName) {
    throw new Error(runningHubError(result, `RunningHub 图片上传失败：${response.status}`));
  }
  return result.data.fileName;
}

async function downloadRunningHubOutput(url, job, label = "") {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`RunningHub 视频下载失败：${response.status}`);
  const contentType = response.headers.get("content-type") || "video/mp4";
  const suffix = label ? `-${safeName(label, "extra").replace(/\.[^.]+$/, "")}` : "";
  const category = label ? "runninghub/motion-map" : "runninghub/final";
  const outputName = `${job.id}${suffix}${extensionFromMime(contentType, ".mp4")}`;
  const outputRelativeName = `${category}/${outputName}`;
  await mkdir(resolve(outputDir, ...category.split("/")), { recursive: true });
  const target = resolveOutputPath(outputRelativeName);
  await writeFile(target, Buffer.from(await response.arrayBuffer()));
  await optimizeMp4ForStreaming(target, contentType);
  return {
    outputUrl: mediaUrl("outputs", outputRelativeName),
    remoteOutputUrl: url,
    mimeType: contentType,
  };
}

async function assetAsDataUrl(asset) {
  const buffer = await readFile(asset.localPath);
  return `data:${asset.mimeType || "application/octet-stream"};base64,${buffer.toString("base64")}`;
}

function absoluteMediaUrl(relativeUrl) {
  if (!relativeUrl || /^(https?:|data:|blob:)/i.test(relativeUrl)) return relativeUrl;
  return `${config.publicBaseUrl}${relativeUrl.startsWith("/") ? relativeUrl : `/${relativeUrl}`}`;
}

function collectUrlsDeep(value, urls = []) {
  if (!value) return urls;
  if (typeof value === "string") {
    if (/^https?:\/\//i.test(value)) urls.push(value);
    return urls;
  }
  if (Array.isArray(value)) {
    value.forEach((item) => collectUrlsDeep(item, urls));
    return urls;
  }
  if (typeof value === "object") {
    Object.values(value).forEach((item) => collectUrlsDeep(item, urls));
  }
  return urls;
}

function seedanceError(result, fallback) {
  const raw = result?.error?.message || result?.errorMessage || result?.message || result?.msg || fallback;
  if (/video pixel count|409600/i.test(String(raw))) {
    return "Text Edit 选择的参考视频分辨率太低，Seedance mini 要求参考视频至少 409600 像素。请在 Choose Version 里选择 896x504、1280x720 或更高分辨率的新版本。";
  }
  if (/video_url.*resource download failed|resource download failed/i.test(String(raw))) {
    return "Seedance 无法下载 Text Edit 选择的参考视频。通常是视频地址过期、不是公网地址，或云端无法访问。请重新选择一个有远程地址的版本，或重新生成 Motion Edit 后再选择它。";
  }
  if (/reference_video.*网页 URL|video_url.*web/i.test(String(raw))) {
    return "Seedance 的参考视频必须是公网 URL。当前选择的视频只有本地文件，不能直接用于 Text Edit；请重新生成这个 Motion Edit 版本后再选择它，系统会保存 RunningHub 返回的公网视频地址。";
  }
  return String(raw);
}

function isSeedanceDurationError(error) {
  const message = String(error?.message || error || "").toLowerCase();
  return message.includes("duration") && (message.includes("not valid") || message.includes("invalid") || message.includes("无效"));
}

function normalizeSeedanceModel(model) {
  const requested = String(model || config.seedanceModel).trim();
  return seedanceModels.has(requested) ? requested : "doubao-seedance-2-0-260128";
}

async function seedanceJson(path, options, apiKey) {
  const response = await fetch(`${config.arkBaseUrl}${path}`, {
    ...options,
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      ...options.headers,
    },
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(seedanceError(result, `Seedance 请求失败：${response.status}`));
  return result;
}

async function createSeedanceTask({ content, duration, model }, apiKey) {
  const body = {
    model: normalizeSeedanceModel(model),
    content,
    generate_audio: true,
    ratio: "16:9",
    watermark: false,
  };
  if (duration) body.duration = duration;
  return seedanceJson("/api/v3/contents/generations/tasks", {
    method: "POST",
    body: JSON.stringify(body),
  }, apiKey);
}

async function downloadRemoteVideo(url, job, providerName) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${providerName} 视频下载失败：${response.status}`);
  const contentType = response.headers.get("content-type") || "video/mp4";
  const category = `${safeName(providerName, "provider").toLowerCase()}/final`;
  const outputName = `${job.id}${extensionFromMime(contentType, ".mp4")}`;
  const outputRelativeName = `${category}/${outputName}`;
  await mkdir(resolve(outputDir, ...category.split("/")), { recursive: true });
  const target = resolveOutputPath(outputRelativeName);
  await writeFile(target, Buffer.from(await response.arrayBuffer()));
  await optimizeMp4ForStreaming(target, contentType);
  return {
    outputUrl: mediaUrl("outputs", outputRelativeName),
    remoteOutputUrl: url,
    mimeType: contentType,
  };
}

function seedanceTaskId(result) {
  return result?.id || result?.task_id || result?.taskId || result?.data?.id || result?.data?.task_id || result?.data?.taskId;
}

function seedanceStatus(result) {
  return String(result?.status || result?.data?.status || result?.task_status || result?.data?.task_status || "").toLowerCase();
}

function seedanceOutputUrl(result) {
  const urls = collectUrlsDeep(result).filter((url) => /\.(mp4|mov|webm)(\?|$)/i.test(url) || /video/i.test(url));
  return urls.at(-1) || collectUrlsDeep(result).at(-1);
}

function normalizeSeedanceDuration(value) {
  const requested = Number(value || 4);
  if (!Number.isFinite(requested)) return 4;
  return Math.max(4, Math.min(15, Math.round(requested)));
}

async function runSeedance(input, apiKey, job) {
  if (!apiKey) throw new Error("研究管理员尚未在本机控制台配置 Doubao Seedance API Key。");
  const duration = normalizeSeedanceDuration(input?.settings?.durationSeconds);
  const model = normalizeSeedanceModel(input?.settings?.seedanceModel);
  const prompt = [input.brief, input.instruction].filter(Boolean).join("\n").trim();
  if (!prompt) throw new Error("缺少 Seedance 提示词。");

  const content = [{ type: "text", text: prompt }];
  if (input.mode === "initial" || input.mode === "gesture_semantic") {
    if (!input.referenceAssetId) throw new Error(input.mode === "gesture_semantic" ? "Gesture Semantics 需要先选择一个输入帧。" : "Seedance Create 需要先上传 reference 图片。");
    const asset = assets.get(input.referenceAssetId);
    if (!asset) throw new Error("引用图资源不存在。");
    content.push({
      type: "image_url",
      image_url: { url: await assetAsDataUrl(asset) },
      role: "reference_image",
    });
  } else if (input.mode === "text_edit") {
    const baseVersion = versions.get(input.baseVersionId);
    if (!baseVersion?.outputUrl) throw new Error("Text Edit 需要先有 Create 生成的视频。");
    const referenceVideoUrl = baseVersion.remoteOutputUrl || absoluteMediaUrl(baseVersion.outputUrl);
    if (!/^https?:\/\//i.test(referenceVideoUrl) || /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(referenceVideoUrl)) {
      throw new Error("Text Edit 选择的视频只有本地地址，Seedance 无法下载。请重新生成这个 Motion Edit 版本，或选择一个 Create/Text Edit 生成的版本作为参考视频。");
    }
    content.push({
      type: "video_url",
      video_url: { url: referenceVideoUrl },
      role: "reference_video",
    });
    if (input.referenceAssetId) {
      const asset = assets.get(input.referenceAssetId);
      if (asset) content.push({
        type: "image_url",
        image_url: { url: await assetAsDataUrl(asset) },
        role: "reference_image",
      });
    }
  } else {
    throw new Error("Seedance 只用于 Create、Text Edit 和 Gesture Semantics。");
  }

  let createResult;
  try {
    createResult = await createSeedanceTask({ content, duration, model }, apiKey);
  } catch (error) {
    if (!isSeedanceDurationError(error)) throw error;
    try {
      createResult = await createSeedanceTask({ content, duration: 5, model }, apiKey);
    } catch (fallbackError) {
      if (!isSeedanceDurationError(fallbackError)) throw fallbackError;
      createResult = await createSeedanceTask({ content, model }, apiKey);
    }
  }
  const taskId = seedanceTaskId(createResult);
  if (!taskId) throw new Error(seedanceError(createResult, "Seedance 没有返回任务 ID。"));

  const deadline = Date.now() + 35 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 5000));
    const query = await seedanceJson(`/api/v3/contents/generations/tasks/${encodeURIComponent(taskId)}`, { method: "GET" }, apiKey);
    const status = seedanceStatus(query);
    if (["failed", "fail", "error", "cancelled", "canceled"].includes(status) || query?.error) {
      throw new Error(seedanceError(query, "Seedance 任务失败。"));
    }
    if (["succeeded", "success", "completed", "done"].includes(status)) {
      const videoUrl = seedanceOutputUrl(query);
      if (!videoUrl) throw new Error("Seedance 任务完成，但没有返回视频 URL。");
      return downloadRemoteVideo(videoUrl, job, "Seedance");
    }
  }
  throw new Error("Seedance 生成超过 35 分钟，已停止等待。");
}

async function runRunningHub(input, apiKey, job) {
  if (!apiKey) throw new Error("研究管理员尚未在本机控制台配置 RunningHub API Key。");
  if (!input.referenceAssetId) throw new Error("RunningHub Wan-Move 需要先上传 reference 图片。");
  const asset = assets.get(input.referenceAssetId);
  if (!asset) throw new Error("引用图资源不存在。");
  const settings = workflowSettings(input);
  if (!/^\d{10,}$/.test(settings.workflowId)) throw new Error("RunningHub Workflow ID 格式不正确，请由研究管理员在本机控制台更新。");
  const uploadedImage = await uploadRunningHubImage(asset, apiKey);
  const spline = gestureToWanMoveSpline(input.gesture, settings);
  const cameraMotion = normalizeCameraMotion(input.gesture);
  const prompt = [input.brief, input.instruction].filter(Boolean).join("\n");
  const negativePrompt = String(input.negativePrompt || "").trim();
  const cameraNodeInfoList = cameraControlWorkflowIds.has(settings.workflowId) && cameraMotion ? [
    { nodeId: "139", fieldName: "boolean", fieldValue: cameraMotion.enabled },
    { nodeId: "152", fieldName: "float", fieldValue: cameraMotion.panX },
    { nodeId: "153", fieldName: "float", fieldValue: cameraMotion.panY },
    { nodeId: "154", fieldName: "float", fieldValue: cameraMotion.zoom },
    { nodeId: "155", fieldName: "float", fieldValue: cameraMotion.roll },
    { nodeId: "156", fieldName: "float", fieldValue: cameraMotion.strength },
    { nodeId: "145", fieldName: "num", fieldValue: cameraMotion.easing },
    ...(settings.workflowId === combinedCameraWorkflowId ? [
      { nodeId: "151", fieldName: "code_input", fieldValue: runningHubCameraTrackCode(settings.frames) },
    ] : []),
  ] : [];
  const nodeInfoList = [
    { nodeId: "58", fieldName: "image", fieldValue: uploadedImage },
    { nodeId: "68", fieldName: "width", fieldValue: settings.width },
    { nodeId: "68", fieldName: "height", fieldValue: settings.height },
    { nodeId: "16", fieldName: "positive_prompt", fieldValue: prompt },
    ...(negativePrompt ? [
      { nodeId: "16", fieldName: "negative_prompt", fieldValue: negativePrompt },
    ] : []),
    { nodeId: "107", fieldName: "value", fieldValue: settings.frames },
    { nodeId: "77", fieldName: "points_store", fieldValue: spline.pointsStore },
    { nodeId: "77", fieldName: "coordinates", fieldValue: spline.coordinates },
    { nodeId: "77", fieldName: "mask_width", fieldValue: settings.width },
    { nodeId: "77", fieldName: "mask_height", fieldValue: settings.height },
    { nodeId: "30", fieldName: "frame_rate", fieldValue: settings.frameRate },
    { nodeId: "90", fieldName: "frame_rate", fieldValue: settings.frameRate },
    { nodeId: "92", fieldName: "frame_rate", fieldValue: settings.frameRate },
    ...cameraNodeInfoList,
  ];
  const stableNodeInfoList = [
    { nodeId: "58", fieldName: "image", fieldValue: uploadedImage },
    { nodeId: "68", fieldName: "width", fieldValue: settings.width },
    { nodeId: "68", fieldName: "height", fieldValue: settings.height },
    { nodeId: "16", fieldName: "positive_prompt", fieldValue: prompt },
    { nodeId: "77", fieldName: "points_store", fieldValue: spline.pointsStore },
    { nodeId: "77", fieldName: "coordinates", fieldValue: spline.coordinates },
    { nodeId: "77", fieldName: "mask_width", fieldValue: settings.width },
    { nodeId: "77", fieldName: "mask_height", fieldValue: settings.height },
  ];

  const runWorkflow = async (workflowId, nodes) => {
    const createResult = await runningHubJson("/task/openapi/create", {
      apiKey,
      workflowId,
      instanceType: config.runningHubInstanceType,
      nodeInfoList: nodes,
    }, apiKey);
    const taskId = createResult?.data?.taskId || createResult?.taskId;
    if (!taskId) throw new Error(runningHubError(createResult, "RunningHub 没有返回任务 ID。"));
    job.remoteTaskId = taskId;
    job.remoteWorkflowId = workflowId;
    void saveState();

    const deadline = Date.now() + 35 * 60 * 1000;
    while (Date.now() < deadline) {
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 2000));
      const query = await runningHubJson("/openapi/v2/query", { taskId }, apiKey);
      const status = String(query?.status || query?.data?.status || "").toUpperCase();
      if (status === "FAILED" || query?.errorCode) {
        throw new Error(`${runningHubError(query, "RunningHub 任务失败。")}（RunningHub taskId: ${taskId}）`);
      }
      if (status === "SUCCESS") {
        const results = Array.isArray(query.results) ? query.results : Array.isArray(query?.data?.results) ? query.data.results : [];
        const videos = results.filter((item) => item?.url && /video|mp4|mov|webm/i.test(String(item.outputType || item.url)));
        const preferred = videos.find((item) => String(item.nodeId || "") === "92") || videos.at(-1);
        if (!preferred?.url) throw new Error(`RunningHub 任务完成，但没有返回视频。（RunningHub taskId: ${taskId}）`);
        const motionMap = videos.find((item) => String(item.nodeId || "") === "30" && item.url !== preferred.url)
          || videos.find((item) => String(item.nodeId || "") === "90" && item.url !== preferred.url)
          || videos.find((item) => item.url !== preferred.url);
        job.remoteOutputUrl = preferred.url;
        job.remoteMotionMapUrl = motionMap?.url || null;
        void saveState();
        return {
          outputUrl: mediaUrl("jobs", `${job.id}/output`),
          remoteOutputUrl: preferred.url,
          mimeType: "video/mp4",
          motionMapUrl: motionMap?.url ? mediaUrl("jobs", `${job.id}/motion-map`) : null,
          motionMapRemoteUrl: motionMap?.url || null,
          localize: async () => {
            const [output, mapOutput] = await Promise.all([
              downloadRunningHubOutput(preferred.url, job),
              motionMap?.url ? downloadRunningHubOutput(motionMap.url, job, "motion-map") : Promise.resolve(null),
            ]);
            if (mapOutput) {
              output.motionMapUrl = mapOutput.outputUrl;
              output.motionMapRemoteUrl = mapOutput.remoteOutputUrl;
            }
            return output;
          },
        };
      }
    }
    throw new Error(`RunningHub 生成超过 35 分钟，已停止等待。（RunningHub taskId: ${taskId}）`);
  };

  const defaultWorkflowId = String(config.runningHubWorkflowId).trim();
  const primaryNodeInfoList = settings.workflowId === defaultWorkflowId ? stableNodeInfoList : nodeInfoList;

  try {
    return await runWorkflow(settings.workflowId, primaryNodeInfoList);
  } catch (error) {
    if (
      cameraControlWorkflowIds.has(settings.workflowId)
      || settings.workflowId === defaultWorkflowId
      || !isRunningHubWorkflowFailure(error)
    ) throw error;
    return runWorkflow(defaultWorkflowId, stableNodeInfoList);
  }
}

async function runJob(job, input, keys) {
  try {
    setJobStatus(job, "SUBMITTING");
    setJobStatus(job, "QUEUED", { queuePosition: 1 });
    setJobStatus(job, "RUNNING", { queuePosition: null });

    const result = input.mode === "motion_edit"
      ? await runRunningHub(input, keys.runningHub, job)
      : await runSeedance(input, keys.seedance, job);

    setJobStatus(job, "PROCESSING_OUTPUT");
    let version = versionForJob(input, job, result.outputUrl, "video", result.mimeType || "video/mp4", {
      remoteOutputUrl: result.remoteOutputUrl,
      previewUrl: result.motionMapUrl || result.outputUrl,
      previewRemoteUrl: result.motionMapRemoteUrl || result.remoteOutputUrl,
      motionMapUrl: result.motionMapUrl || null,
      motionMapRemoteUrl: result.motionMapRemoteUrl || null,
      provider: input.mode === "motion_edit" ? "runninghub" : "seedance",
      model: input.mode === "motion_edit" ? null : normalizeSeedanceModel(input?.settings?.seedanceModel),
      localArchiveStatus: result.localize ? "pending" : "ready",
    });
    if (!result.localize) {
      version = await enrichVersionMediaInfo(version);
      await ensureVersionPoster(version);
    }
    versions.set(version.id, version);
    setJobStatus(job, "SUCCEEDED", { completedAt: nowIso() });
    job.versionId = version.id;
    await appendStudyEvent({
      projectId: input.projectId,
      eventType: "generation_succeeded",
      eventData: { jobId: job.id, mode: input.mode, versionId: version.id },
    });
    await saveState();
    if (result.localize) {
      void result.localize()
        .then(async (localized) => {
          const storedVersion = versions.get(version.id);
          if (!storedVersion) return;
          job.localOutputUrl = localized.outputUrl;
          job.localMotionMapUrl = localized.motionMapUrl || null;
          Object.assign(storedVersion, {
            outputUrl: localized.outputUrl,
            remoteOutputUrl: localized.remoteOutputUrl || result.remoteOutputUrl,
            previewUrl: localized.motionMapUrl || localized.outputUrl,
            previewRemoteUrl: localized.motionMapRemoteUrl || localized.remoteOutputUrl || result.remoteOutputUrl,
            motionMapUrl: localized.motionMapUrl || null,
            motionMapRemoteUrl: localized.motionMapRemoteUrl || result.motionMapRemoteUrl || null,
            mimeType: localized.mimeType || storedVersion.mimeType,
            fileName: basename(localized.outputUrl),
            localArchiveStatus: "ready",
          });
          await enrichVersionMediaInfo(storedVersion);
          await ensureVersionPoster(storedVersion);
          await appendStudyEvent({
            projectId: input.projectId,
            eventType: "generation_archived_locally",
            eventData: { jobId: job.id, versionId: storedVersion.id },
          });
          await saveState();
        })
        .catch(async (archiveError) => {
          const storedVersion = versions.get(version.id);
          if (storedVersion) storedVersion.localArchiveStatus = "failed";
          await appendStudyEvent({
            projectId: input.projectId,
            eventType: "generation_local_archive_failed",
            eventData: { jobId: job.id, versionId: version.id, message: archiveError?.message || "Local archive failed" },
          });
          await saveState();
        });
    }
  } catch (jobError) {
    setJobStatus(job, "FAILED", {
      completedAt: nowIso(),
      error: { code: "GENERATION_FAILED", message: jobError.message || "动画生成失败，请重试。" },
    });
    await appendStudyEvent({
      projectId: input.projectId,
      eventType: "generation_failed",
      eventData: { jobId: job.id, mode: input.mode, message: jobError.message || "Generation failed" },
    });
  }
}

async function handleApi(req, res, pathname) {
  if (req.method === "GET" && pathname === "/api/study/semantic-prompts") {
    return json(res, 200, { semanticPrompts: studySettings.semanticPrompts }, { "cache-control": "no-store" });
  }
  if (pathname.startsWith("/api/admin/")) {
    if (!isLocalAdminRequest(req)) return error(res, 404, "NOT_FOUND", "接口不存在。");
    if (req.method === "GET" && pathname === "/api/admin/overview") {
      return json(res, 200, studyOverview(), { "cache-control": "no-store" });
    }
    const participantDetailMatch = pathname.match(/^\/api\/admin\/participants\/([^/]+)$/);
    if (participantDetailMatch) {
      const participantCode = decodeURIComponent(participantDetailMatch[1]);
      if (!/^[\w-]{1,64}$/.test(participantCode)) return error(res, 400, "INVALID_PARTICIPANT_CODE", "参与者编号格式不正确。");
      const participantExists = studyOverview().participants.some((participant) => participant.participantCode === participantCode);
      if (!participantExists) return error(res, 404, "PARTICIPANT_NOT_FOUND", "参与者不存在。");
      if (req.method === "GET") {
        return json(res, 200, participantStudyDetail(participantCode), { "cache-control": "no-store" });
      }
      if (req.method === "PATCH") {
        const body = await readJson(req);
        const participantName = String(body.participantName || "").trim();
        if (!participantName || participantName.length > 80) return error(res, 400, "INVALID_PARTICIPANT_NAME", "参与者名称应为 1–80 个字符。");
        participantNames.set(participantCode, participantName);
        await saveState();
        return json(res, 200, { participantCode, participantName }, { "cache-control": "no-store" });
      }
      if (req.method === "DELETE") {
        const deleted = await deleteParticipantData(participantCode);
        return json(res, 200, { ok: true, participantCode, deleted }, { "cache-control": "no-store" });
      }
    }
    if (req.method === "PUT" && pathname === "/api/admin/settings") {
      const settings = updateStudySettings(await readJson(req));
      await saveStudySettings();
      await appendStudyEvent({ projectId: "admin", eventType: "settings_updated", eventData: { source: "local_admin" } });
      return json(res, 200, { settings }, { "cache-control": "no-store" });
    }
    if (req.method === "GET" && pathname === "/api/admin/export.json") {
      return json(res, 200, {
        ...studyOverview(),
        events,
        participantDetails: studyOverview().participants.map((participant) => participantStudyDetail(participant.participantCode)),
      }, {
        "cache-control": "no-store",
        "content-disposition": `attachment; filename="motexture-study-${new Date().toISOString().slice(0, 10)}.json"`,
      });
    }
    if (req.method === "GET" && pathname === "/api/admin/export.csv") {
      res.writeHead(200, {
        "cache-control": "no-store",
        "content-disposition": `attachment; filename="motexture-study-${new Date().toISOString().slice(0, 10)}.csv"`,
        "content-type": "text/csv; charset=utf-8",
      });
      res.end(`\uFEFF${overviewCsv()}\n`);
      return;
    }
    return error(res, 404, "NOT_FOUND", "接口不存在。");
  }

  if (req.method === "POST" && pathname === "/api/session/start") {
    const body = await readJson(req);
    const created = await createParticipantSession(body.participantCode);
    if (!created) return error(res, 400, "INVALID_PARTICIPANT_CODE", "参与者编号格式不正确。");
    return json(res, 200, created.session, {
      "set-cookie": `motion_session=${encodeURIComponent(created.sessionId)}; HttpOnly; Path=/; SameSite=Lax`,
    });
  }

  if (req.method === "GET" && pathname === "/api/session/current") {
    const session = requireSession(req, res);
    if (!session) return;
    return json(res, 200, session);
  }

  if (req.method === "POST" && pathname === "/api/assets") {
    const form = await readFormData(req);
    const file = form.get("file");
    const projectId = String(form.get("projectId") || "").trim();
    if (!file || typeof file === "string" || !projectId) return error(res, 400, "INVALID_ASSET_UPLOAD", "缺少上传文件或 projectId。");
    ensureProjectSession(projectId);
    const mimeType = file.type || "application/octet-stream";
    const originalName = safeName(file.name, `asset${extensionFromMime(mimeType)}`);
    const id = makeId("asset");
    const storedName = `${id}${extensionFromMime(mimeType, extname(originalName) || ".bin")}`;
    const localPath = resolve(assetDir, storedName);
    await writeFile(localPath, Buffer.from(await file.arrayBuffer()));
    const asset = { id, projectId, originalName, mimeType, previewUrl: mediaUrl("assets", storedName), localPath, storedName };
    assets.set(id, asset);
    await saveState();
    return json(res, 200, {
      asset: {
        id: asset.id,
        projectId: asset.projectId,
        originalName: asset.originalName,
        mimeType: asset.mimeType,
        previewUrl: asset.previewUrl,
      },
    });
  }

  if (req.method === "POST" && pathname === "/api/jobs") {
    const clientInput = await readJson(req);
    const input = applyServerStudySettings(clientInput);
    if (!input.clientRequestId || !input.projectId || !input.mode || !input.brief) return error(res, 400, "INVALID_JOB_INPUT", "创建任务缺少必要字段。");
    ensureProjectSession(input.projectId);
    if (requestToJob.has(input.clientRequestId)) return json(res, 202, { job: jobs.get(requestToJob.get(input.clientRequestId)) });
    const job = {
      id: makeId("job"),
      projectId: input.projectId,
      mode: input.mode,
      status: "PENDING",
      queuePosition: 1,
      error: null,
      createdAt: nowIso(),
      completedAt: null,
      studyData: {
        ...normalizeStudyTelemetry(clientInput.study),
        promptOriginal: clientInput.mode === "text_edit"
          ? String(clientInput.instruction || "")
          : clientInput.mode === "initial" || clientInput.mode === "gesture_semantic"
            ? String(clientInput.brief || "")
            : clientInput.mode === "motion_edit"
              ? String(clientInput.brief ?? "")
              : "",
        negativePromptOriginal: clientInput.mode === "motion_edit" ? String(clientInput.negativePrompt ?? "") : "",
        serverPrompt: String(input.brief || ""),
        referenceAssetId: input.referenceAssetId || null,
        baseVersionId: input.baseVersionId || null,
        target: input.target || null,
        semanticStrength: input.mode === "gesture_semantic" ? input.semanticStrength : null,
        trackingMode: input.gesture?.trackingMode || null,
        gesture: input.mode === "motion_edit" ? structuredClone(input.gesture || {}) : null,
      },
    };
    jobs.set(job.id, job);
    requestToJob.set(input.clientRequestId, job.id);
    await saveState();
    await appendStudyEvent({
      projectId: input.projectId,
      eventType: "generation_started",
      eventData: {
        jobId: job.id,
        mode: input.mode,
        promptInputToSubmitMs: job.studyData.promptInputToSubmitMs,
        objectInputToSubmitMs: job.studyData.objectInput?.inputToSubmitMs,
        cameraInputToSubmitMs: job.studyData.cameraInput?.inputToSubmitMs,
      },
    });
    runJob(job, input, { runningHub: apiKeyFromRequest(), seedance: seedanceApiKeyFromRequest() });
    return json(res, 202, { job });
  }

  const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
  if (req.method === "GET" && jobMatch) {
    const job = jobs.get(decodeURIComponent(jobMatch[1]));
    if (!job) return error(res, 404, "JOB_NOT_FOUND", "任务不存在。");
    const version = job.versionId ? await enrichVersionMediaInfo(versions.get(job.versionId) || null) : null;
    return json(res, 200, { job, version });
  }

  const cancelMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
  if (req.method === "POST" && cancelMatch) {
    const job = jobs.get(decodeURIComponent(cancelMatch[1]));
    if (!job) return error(res, 404, "JOB_NOT_FOUND", "任务不存在。");
    if (!["SUCCEEDED", "FAILED", "CANCELLED"].includes(job.status)) setJobStatus(job, "CANCELLED", { completedAt: nowIso(), queuePosition: null });
    return json(res, 200, { job });
  }

  const versionsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/versions$/);
  if (req.method === "GET" && versionsMatch) {
    const projectId = decodeURIComponent(versionsMatch[1]);
    ensureProjectSession(projectId);
    const list = await Promise.all([...versions.values()].filter((version) => version.projectId === projectId && !version.archivedAt).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(async (version) => ensureVersionPoster(await enrichVersionMediaInfo(version))));
    await saveState();
    return json(res, 200, { versions: list });
  }

  const archivedVersionsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/versions\/archived$/);
  if (req.method === "GET" && archivedVersionsMatch) {
    const projectId = decodeURIComponent(archivedVersionsMatch[1]);
    ensureProjectSession(projectId);
    const list = await Promise.all([...versions.values()].filter((version) => version.projectId === projectId && version.archivedAt).sort((a, b) => String(b.archivedAt).localeCompare(String(a.archivedAt))).map(async (version) => ensureVersionPoster(await enrichVersionMediaInfo(version))));
    await saveState();
    return json(res, 200, { versions: list });
  }

  const archiveVersionMatch = pathname.match(/^\/api\/versions\/([^/]+)\/archive$/);
  if (req.method === "POST" && archiveVersionMatch) {
    const versionId = decodeURIComponent(archiveVersionMatch[1]);
    const version = versions.get(versionId);
    if (!version) return error(res, 404, "VERSION_NOT_FOUND", "版本不存在。");
    version.archivedAt = nowIso();
    await saveState();
    return json(res, 200, { version });
  }

  const deleteVersionMatch = pathname.match(/^\/api\/versions\/([^/]+)$/);
  if (req.method === "DELETE" && deleteVersionMatch) {
    const versionId = decodeURIComponent(deleteVersionMatch[1]);
    const version = versions.get(versionId);
    if (!version) return error(res, 404, "VERSION_NOT_FOUND", "版本不存在。");
    versions.delete(versionId);
    for (const job of jobs.values()) if (job.versionId === versionId) delete job.versionId;
    await deleteVersionFiles(version);
    await saveState();
    return json(res, 200, { ok: true });
  }

  const versionFramesMatch = pathname.match(/^\/api\/versions\/([^/]+)\/frames$/);
  if (req.method === "GET" && versionFramesMatch) {
    const versionId = decodeURIComponent(versionFramesMatch[1]);
    try {
      const frames = await extractVersionFrames(versionId);
      return json(res, 200, { frames });
    } catch (frameError) {
      return error(res, 400, "FRAME_EXTRACTION_FAILED", frameError.message || "视频抽帧失败。");
    }
  }

  const projectWorksMatch = pathname.match(/^\/api\/projects\/([^/]+)\/works$/);
  if (req.method === "GET" && projectWorksMatch) {
    const projectId = decodeURIComponent(projectWorksMatch[1]);
    ensureProjectSession(projectId);
    const list = await Promise.all([...works.values()]
      .filter((work) => work.projectId === projectId)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map(ensureWorkPoster));
    return json(res, 200, { works: list });
  }

  if (req.method === "POST" && pathname === "/api/works") {
    try {
      const work = await createWorkVideo(await readJson(req));
      return json(res, 201, { work });
    } catch (workError) {
      return error(res, 400, "WORK_CREATION_FAILED", workError.message || "作品剪辑失败。");
    }
  }

  const deleteWorkMatch = pathname.match(/^\/api\/works\/([^/]+)$/);
  if (req.method === "DELETE" && deleteWorkMatch) {
    const work = works.get(decodeURIComponent(deleteWorkMatch[1]));
    if (!work) return error(res, 404, "WORK_NOT_FOUND", "作品不存在。");
    works.delete(work.id);
    await rm(resolveOutputPath(outputRelativeNameFromUrl(work.outputUrl, work.fileName || "work.mp4")), { force: true });
    await unlink(resolve(posterDir, `${safeName(work.id, "work")}.jpg`)).catch(() => undefined);
    await saveState();
    return json(res, 200, { ok: true });
  }

  if (req.method === "POST" && pathname === "/api/events") {
    const session = requireSession(req, res);
    if (!session) return;
    const body = await readJson(req);
    await appendStudyEvent({
      projectId: session.project.id,
      eventType: String(body.eventType || "unknown").slice(0, 80),
      eventData: body.eventData && typeof body.eventData === "object" ? body.eventData : undefined,
    });
    return json(res, 204, {});
  }

  return error(res, 404, "NOT_FOUND", "接口不存在。");
}

async function handleRequest(req, res) {
  applyCors(req, res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    const url = new URL(req.url, config.publicBaseUrl);
    const pathname = decodeURIComponent(url.pathname);
    if (req.method === "POST" && pathname === "/study/session/start") {
      const form = new URLSearchParams(await readRequestText(req));
      const created = await createParticipantSession(form.get("participantCode"));
      if (!created) {
        res.writeHead(303, { location: "/versions?participantError=invalid" });
        res.end();
        return;
      }
      res.writeHead(303, {
        location: "/versions",
        "set-cookie": `motion_session=${encodeURIComponent(created.sessionId)}; HttpOnly; Path=/; SameSite=Lax`,
      });
      res.end();
      return;
    }
    if (pathname.startsWith("/api/")) return await handleApi(req, res, pathname);
    if (pathname === "/admin" || pathname === "/admin/") {
      if (!isLocalAdminRequest(req)) return error(res, 404, "NOT_FOUND", "资源不存在。");
      if (req.method !== "GET") return error(res, 405, "METHOD_NOT_ALLOWED", "请求方法不支持。");
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-frame-options", "DENY");
      return await sendFile(req, res, adminPagePath, "text/html; charset=utf-8", "no-store");
    }
    const assetMatch = pathname.match(/^\/media\/assets\/(.+)$/);
    if (["GET", "HEAD"].includes(req.method) && assetMatch) return await sendFile(req, res, resolve(assetDir, safeName(assetMatch[1], "asset.bin")), mimeFromFileName(assetMatch[1]));
    const jobMediaMatch = pathname.match(/^\/media\/jobs\/([^/]+)\/(output|motion-map)$/);
    if (["GET", "HEAD"].includes(req.method) && jobMediaMatch) {
      const job = jobs.get(safeName(jobMediaMatch[1], "job"));
      if (!job) return error(res, 404, "JOB_MEDIA_NOT_FOUND", "视频任务不存在。");
      const isMotionMap = jobMediaMatch[2] === "motion-map";
      const localUrl = isMotionMap ? job.localMotionMapUrl : job.localOutputUrl;
      if (localUrl) {
        const outputName = outputRelativeNameFromUrl(localUrl, "");
        if (outputName) return await sendFile(req, res, resolveOutputPath(outputName), mimeFromFileName(outputName, "video/mp4"));
      }
      const remoteUrl = isMotionMap ? job.remoteMotionMapUrl : job.remoteOutputUrl;
      if (!/^https?:\/\//i.test(String(remoteUrl || ""))) return error(res, 404, "JOB_MEDIA_NOT_READY", "视频尚未准备完成。");
      return await proxyRemoteMedia(req, res, remoteUrl);
    }
    const outputMatch = pathname.match(/^\/media\/outputs\/(.+)$/);
    if (["GET", "HEAD"].includes(req.method) && outputMatch) return await sendFile(req, res, resolveOutputPath(outputMatch[1]), mimeFromFileName(outputMatch[1], "video/mp4"));
    const frameMatch = pathname.match(/^\/media\/frames\/([^/]+)\/(.+)$/);
    if (["GET", "HEAD"].includes(req.method) && frameMatch) return await sendFile(req, res, resolve(frameDir, safeName(frameMatch[1], "version"), safeName(frameMatch[2], "frame.jpg")), "image/jpeg");
    const posterMatch = pathname.match(/^\/media\/posters\/(.+)$/);
    if (["GET", "HEAD"].includes(req.method) && posterMatch) return await sendFile(req, res, resolve(posterDir, safeName(posterMatch[1], "poster.jpg")), "image/jpeg");
    if (config.frontendDistDir) return await sendFrontendFile(req, res, pathname);
    return error(res, 404, "NOT_FOUND", "资源不存在。");
  } catch (requestError) {
    if (res.headersSent) {
      res.end();
      return;
    }
    return error(res, 500, "INTERNAL_ERROR", requestError.message || "后端内部错误。");
  }
}

export async function startBackendServer() {
  await mkdir(assetDir, { recursive: true });
  await mkdir(outputDir, { recursive: true });
  await mkdir(frameDir, { recursive: true });
  await mkdir(posterDir, { recursive: true });
  await loadState();
  const server = createServer(handleRequest);
  await new Promise((resolveListen) => {
    server.listen(config.port, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : config.port;
  console.log(`MotionLab backend listening on http://127.0.0.1:${port}`);
  return { server, port };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await startBackendServer();
}
