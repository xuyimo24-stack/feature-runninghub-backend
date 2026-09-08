import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { ApiRequestError } from "./api/client";
import { useJobPolling } from "./hooks/useJobPolling";
import { useParticipantSession } from "./hooks/useParticipantSession";
import { useProjectVersions } from "./hooks/useProjectVersions";
import { JOB_STATUS_LABELS, type CameraMotionData, type GestureData, type GesturePoint, type GetJobResponse, type JobMode, type MotionVersion, type MotionWork, type WorkClipInput } from "./types";
import { createClientRequestId } from "./utils/create-client-request-id";
import { AI_WORKFLOW_API_KEY_STORAGE, AI_WORKFLOW_FRAME_RATE_STORAGE, AI_WORKFLOW_FRAMES_STORAGE, AI_WORKFLOW_HEIGHT_STORAGE, AI_WORKFLOW_ID_STORAGE, AI_WORKFLOW_NEGATIVE_PROMPT_STORAGE, AI_WORKFLOW_PROMPT_STORAGE, AI_WORKFLOW_WIDTH_STORAGE, GESTURE_SEMANTIC_FIST_PROMPT_STORAGE, GESTURE_SEMANTIC_OPEN_PALM_PROMPT_STORAGE, GESTURE_SEMANTIC_PINCH_PROMPT_STORAGE, SEEDANCE_API_KEY_STORAGE, SEEDANCE_MODEL_STORAGE } from "./utils/ai-workflow-api-key";
import { exportProjectJson } from "./utils/export-project-json";
import { cacheParticipantMedia, participantCachedMediaUrl } from "./utils/participant-media-cache";

type Page = "create" | "text" | "motion" | "versions" | "works" | "settings";
type HandSide = "left" | "right";
type HandTrackingMode = HandSide | "both";
type MotionControlTarget = "object" | "camera" | "semantic";
type InputTimingTracker = { startedAt?: string; lastInputAt?: string; changeCount: number };
type SemanticGestureId = "open_palm" | "pinch" | "fist";
type SemanticGestureObservation = {
  id: SemanticGestureId;
  side: HandSide;
  intensity: number;
  confidence: number;
} | null;
type SemanticPrompts = Record<SemanticGestureId, string>;

const PARTICIPANT_MODE = import.meta.env.VITE_PARTICIPANT_MODE === "1";
const CLIENT_PAGE_OPENED_AT = new Date(performance.timeOrigin || Date.now() - performance.now()).toISOString();
const CLIENT_LOAD_ID = `load_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
type GestureTracks = Partial<Record<HandSide, GesturePoint[][]>>;
type TrackedHand = { side: HandSide; landmarks: HandLandmark[] };
type SelectedPath = { side: HandSide; index: number } | null;
type CameraGestureAnchor =
  | {
    kind: "single";
    side: HandSide;
    center: { x: number; y: number };
    initial: CameraMotionData;
  }
  | {
    kind: "dual";
    center: { x: number; y: number };
    distance: number;
    angle: number;
    initial: CameraMotionData;
  }
  | null;
type ReferenceCropDraft = {
  file: File;
  url: string;
  naturalWidth: number;
  naturalHeight: number;
  cropX: number;
  cropY: number;
  cropWidth: number;
  cropHeight: number;
} | null;
type CropDragAction = "move" | "nw" | "ne" | "sw" | "se";
type CropDragState = {
  action: CropDragAction;
  startX: number;
  startY: number;
  origin: NonNullable<ReferenceCropDraft>;
};
type FrameChoice = {
  index: number;
  time: number;
  url: string;
};

interface SelectedSegment {
  start: number;
  end: number;
  duration: number;
}

const TOTAL_DURATION = 8;
const STAGE_VIEWBOX_WIDTH = 848;
const STAGE_VIEWBOX_HEIGHT = 480;
const DEFAULT_TARGET_ID = "paper";

const DEFAULT_MOTION_PROMPT = "Animate the selected subject according to the captured motion while preserving its identity, composition, and visual style.";
const DEFAULT_NEGATIVE_PROMPT = "overexposed, static, blurry details, subtitles, low quality, jpeg artifacts, deformed hands, fused fingers, bad face, distorted body, still image, no motion";
const DEFAULT_WORKFLOW_WIDTH = 896;
const DEFAULT_WORKFLOW_HEIGHT = 504;
const DEFAULT_WORKFLOW_FRAMES = 81;
const DEFAULT_WORKFLOW_FRAME_RATE = 16;
const DEFAULT_RUNNINGHUB_WORKFLOW_ID = "2081628606010322945";
const LEGACY_RUNNINGHUB_WORKFLOW_ID = "2072960520847712257";
const DEFAULT_CAMERA_MOTION: CameraMotionData = {
  enabled: false,
  panX: 0,
  panY: 0,
  zoom: 1,
  roll: 0,
  strength: 1,
  easing: 3,
};
const DEFAULT_SEEDANCE_MODEL = "doubao-seedance-2-0-260128";
const SEEDANCE_MIN_REFERENCE_PIXELS = 409600;
const SEEDANCE_MODELS = [
  { id: "doubao-seedance-2-0-260128", label: "Doubao Seedance 2.0" },
  { id: "doubao-seedance-2-0-mini-260615", label: "Doubao Seedance 2.0 Mini" },
];
const DEFAULT_SEMANTIC_PROMPTS: SemanticPrompts = {
  open_palm: "让主体展开、舒展并表现出开放、欢迎的动作，画面情绪更明亮。",
  pinch: "让主体或关键元素收拢、聚焦并产生精细而克制的变化。",
  fist: "让主体表现出蓄力、坚定和强烈冲击感，动作更有力量。",
};
const SEMANTIC_GESTURE_LABELS: Record<SemanticGestureId, string> = {
  open_palm: "Open Palm",
  pinch: "Pinch",
  fist: "Fist",
};
const SEMANTIC_GESTURE_DESCRIPTIONS: Record<SemanticGestureId, string> = {
  open_palm: "Expand, reveal, or create a welcoming motion.",
  pinch: "Gather, focus, or refine a precise detail.",
  fist: "Add force, impact, or a sense of resolve.",
};

function sourceTypeLabel(sourceType: JobMode) {
  if (sourceType === "initial") return "Initial Motion";
  if (sourceType === "text_edit") return "Text Edit";
  if (sourceType === "gesture_semantic") return "Gesture Semantics";
  return "Motion Edit";
}

function pageForJobMode(mode: JobMode): Page {
  if (mode === "initial") return "create";
  if (mode === "text_edit") return "text";
  return "motion";
}

function normalizeRunningHubWorkflowId(value: string) {
  const trimmed = value.trim();
  const workflowMatch = trimmed.match(/\/workflow\/(\d+)/);
  if (workflowMatch) return workflowMatch[1];
  const numberMatch = trimmed.match(/^\d{10,}$/);
  return numberMatch ? numberMatch[0] : "";
}

function readStoredNumber(key: string, fallback: number) {
  const value = Number(localStorage.getItem(key));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function clampWholeNumber(value: number, fallback: number, min: number, max: number) {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function clampNumber(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function normalizeAngleDelta(value: number) {
  let next = value;
  while (next > 180) next -= 360;
  while (next < -180) next += 360;
  return next;
}

function applyGestureDeadZone(value: number, threshold: number) {
  if (Math.abs(value) <= threshold) return 0;
  return Math.sign(value) * (Math.abs(value) - threshold);
}

function smoothGestureValue(current: number, target: number, amount: number, maxStep: number) {
  return current + clampNumber((target - current) * amount, -maxStep, maxStep);
}

function cameraStageOffset(cameraMotion: CameraMotionData) {
  return {
    x: cameraMotion.panX / DEFAULT_WORKFLOW_WIDTH * STAGE_VIEWBOX_WIDTH,
    y: cameraMotion.panY / DEFAULT_WORKFLOW_HEIGHT * STAGE_VIEWBOX_HEIGHT,
  };
}

function cameraSvgTransform(cameraMotion?: CameraMotionData) {
  if (!cameraMotion?.enabled) return undefined;
  const offset = cameraStageOffset(cameraMotion);
  const centerX = STAGE_VIEWBOX_WIDTH / 2;
  const centerY = STAGE_VIEWBOX_HEIGHT / 2;
  return `translate(${offset.x} ${offset.y}) translate(${centerX} ${centerY}) rotate(${cameraMotion.roll}) scale(${cameraMotion.zoom}) translate(${-centerX} ${-centerY})`;
}

function mapScreenPointToCameraBase(point: { x: number; y: number }, cameraMotion: CameraMotionData) {
  if (!cameraMotion.enabled) return point;
  const centerX = STAGE_VIEWBOX_WIDTH / 2;
  const centerY = STAGE_VIEWBOX_HEIGHT / 2;
  const offset = cameraStageOffset(cameraMotion);
  const radians = cameraMotion.roll * Math.PI / 180;
  const cosine = Math.cos(radians);
  const sine = Math.sin(radians);
  const zoom = Math.max(0.001, cameraMotion.zoom);
  const screenX = point.x * STAGE_VIEWBOX_WIDTH - centerX - offset.x;
  const screenY = point.y * STAGE_VIEWBOX_HEIGHT - centerY - offset.y;
  const baseX = centerX + (cosine * screenX + sine * screenY) / zoom;
  const baseY = centerY + (-sine * screenX + cosine * screenY) / zoom;
  return {
    x: clampNumber(baseX / STAGE_VIEWBOX_WIDTH, 0, 1),
    y: clampNumber(baseY / STAGE_VIEWBOX_HEIGHT, 0, 1),
  };
}

function heightForPresetWidth(width: number) {
  return clampWholeNumber(width * DEFAULT_WORKFLOW_HEIGHT / DEFAULT_WORKFLOW_WIDTH, DEFAULT_WORKFLOW_HEIGHT, DEFAULT_WORKFLOW_HEIGHT, 2048);
}

function widthForPresetHeight(height: number) {
  return clampWholeNumber(height * DEFAULT_WORKFLOW_WIDTH / DEFAULT_WORKFLOW_HEIGHT, DEFAULT_WORKFLOW_WIDTH, DEFAULT_WORKFLOW_WIDTH, 2048);
}

function videoPixelCount(version?: MotionVersion | null) {
  return version?.pixelCount || ((version?.videoWidth || 0) * (version?.videoHeight || 0));
}

function isSeedanceReferenceVideoCompatible(version?: MotionVersion | null) {
  return Boolean(version && isDisplayableOutput(version.outputUrl) && version.outputType === "video" && videoPixelCount(version) >= SEEDANCE_MIN_REFERENCE_PIXELS);
}

function centeredCropForRatio(naturalWidth: number, naturalHeight: number, ratio: number) {
  let cropWidth = naturalWidth;
  let cropHeight = naturalWidth / ratio;
  if (cropHeight > naturalHeight) {
    cropHeight = naturalHeight;
    cropWidth = naturalHeight * ratio;
  }
  return {
    cropWidth,
    cropHeight,
    cropX: (naturalWidth - cropWidth) / 2,
    cropY: (naturalHeight - cropHeight) / 2,
  };
}

function croppedFileName(name: string) {
  return `${name.replace(/\.(png|jpe?g|webp)$/i, "") || "reference"}-16x9.png`;
}

function constrainCropToDraft(draft: NonNullable<ReferenceCropDraft>, nextCrop: { cropX: number; cropY: number; cropWidth: number; cropHeight: number }) {
  const ratio = draft.cropWidth / draft.cropHeight;
  const maxCropWidth = Math.min(draft.naturalWidth, draft.naturalHeight * ratio);
  const minCropWidth = Math.min(maxCropWidth, Math.max(64, maxCropWidth * 0.16));
  const cropWidth = Math.max(minCropWidth, Math.min(maxCropWidth, nextCrop.cropWidth));
  const cropHeight = cropWidth / ratio;
  return {
    ...draft,
    cropWidth,
    cropHeight,
    cropX: Math.max(0, Math.min(draft.naturalWidth - cropWidth, nextCrop.cropX)),
    cropY: Math.max(0, Math.min(draft.naturalHeight - cropHeight, nextCrop.cropY)),
  };
}

function resizeCropFromCorner(origin: NonNullable<ReferenceCropDraft>, action: Exclude<CropDragAction, "move">, pointerX: number, pointerY: number, preferHorizontal: boolean) {
  const ratio = origin.cropWidth / origin.cropHeight;
  const minWidth = Math.min(origin.naturalWidth, Math.max(64, Math.min(origin.naturalWidth, origin.naturalHeight * ratio) * 0.16));
  const anchors = {
    nw: { x: origin.cropX + origin.cropWidth, y: origin.cropY + origin.cropHeight },
    ne: { x: origin.cropX, y: origin.cropY + origin.cropHeight },
    sw: { x: origin.cropX + origin.cropWidth, y: origin.cropY },
    se: { x: origin.cropX, y: origin.cropY },
  };
  const anchor = anchors[action];
  const rawWidths = {
    nw: { x: anchor.x - pointerX, y: (anchor.y - pointerY) * ratio },
    ne: { x: pointerX - anchor.x, y: (anchor.y - pointerY) * ratio },
    sw: { x: anchor.x - pointerX, y: (pointerY - anchor.y) * ratio },
    se: { x: pointerX - anchor.x, y: (pointerY - anchor.y) * ratio },
  };
  const rawWidth = preferHorizontal ? rawWidths[action].x : rawWidths[action].y;
  const maxWidths = {
    nw: Math.min(anchor.x, anchor.y * ratio),
    ne: Math.min(origin.naturalWidth - anchor.x, anchor.y * ratio),
    sw: Math.min(anchor.x, (origin.naturalHeight - anchor.y) * ratio),
    se: Math.min(origin.naturalWidth - anchor.x, (origin.naturalHeight - anchor.y) * ratio),
  };
  const cropWidth = Math.max(minWidth, Math.min(maxWidths[action], rawWidth));
  const cropHeight = cropWidth / ratio;
  const positions = {
    nw: { cropX: anchor.x - cropWidth, cropY: anchor.y - cropHeight },
    ne: { cropX: anchor.x, cropY: anchor.y - cropHeight },
    sw: { cropX: anchor.x - cropWidth, cropY: anchor.y },
    se: { cropX: anchor.x, cropY: anchor.y },
  };
  return { ...origin, ...positions[action], cropWidth, cropHeight };
}

type HandLandmark = { x: number; y: number; z?: number };
function landmarkDistance(a: HandLandmark, b: HandLandmark) {
  return Math.hypot(a.x - b.x, a.y - b.y, (a.z ?? 0) - (b.z ?? 0));
}

function landmarkAngle(center: HandLandmark, a: HandLandmark, b: HandLandmark) {
  const ax = a.x - center.x;
  const ay = a.y - center.y;
  const az = (a.z ?? 0) - (center.z ?? 0);
  const bx = b.x - center.x;
  const by = b.y - center.y;
  const bz = (b.z ?? 0) - (center.z ?? 0);
  const denominator = Math.max(0.000001, Math.hypot(ax, ay, az) * Math.hypot(bx, by, bz));
  const cosine = clampNumber((ax * bx + ay * by + az * bz) / denominator, -1, 1);
  return Math.acos(cosine) * 180 / Math.PI;
}

function handLandmarkArea(landmarks: HandLandmark[]) {
  if (!landmarks.length) return 0;
  const xs = landmarks.map((point) => point.x);
  const ys = landmarks.map((point) => point.y);
  return (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
}

function classifySemanticGesture(landmarks: HandLandmark[], side: HandSide): SemanticGestureObservation {
  const wrist = landmarks[0];
  const middleMcp = landmarks[9];
  const thumbTip = landmarks[4];
  const indexTip = landmarks[8];
  if (!wrist || !middleMcp || !thumbTip || !indexTip) return null;
  const scale = Math.max(0.001, landmarkDistance(wrist, middleMcp));
  const pinchNorm = landmarkDistance(thumbTip, indexTip) / scale;
  const fingerChains: Array<[number, number, number]> = [[5, 6, 8], [9, 10, 12], [13, 14, 16], [17, 18, 20]];
  const straightness = fingerChains.map(([mcp, pip, tip]) => {
    if (!landmarks[mcp] || !landmarks[pip] || !landmarks[tip]) return 0;
    return clampNumber((landmarkAngle(landmarks[pip], landmarks[mcp], landmarks[tip]) - 65) / 100, 0, 1);
  });
  const fingerReach = fingerChains.map(([mcp, , tip]) => {
    if (!landmarks[mcp] || !landmarks[tip]) return 2;
    return landmarkDistance(landmarks[tip], wrist) / Math.max(0.001, landmarkDistance(landmarks[mcp], wrist));
  });
  const averageStraightness = straightness.reduce((sum, value) => sum + value, 0) / straightness.length;
  const foldedCount = straightness.filter((value) => value < 0.42).length;
  const foldedByReach = fingerReach.filter((value) => value < 1.65).length;
  const reachCurl = fingerReach.reduce((sum, value) => sum + clampNumber((1.8 - value) / 0.9, 0, 1), 0) / fingerReach.length;

  // A closed fist often brings the thumb and index finger close together, so test it before pinch.
  if ((foldedCount >= 3 || foldedByReach >= 3) && averageStraightness < 0.65) {
    const confidence = clampNumber(Math.max((0.68 - averageStraightness) / 0.55, reachCurl), 0, 1);
    return { id: "fist", side, intensity: Math.round(clampNumber(confidence * 100, 5, 100)), confidence: Math.max(0.56, confidence) };
  }
  if (pinchNorm < 0.62) {
    return { id: "pinch", side, intensity: Math.round(clampNumber((0.7 - pinchNorm) / 0.55 * 100, 5, 100)), confidence: clampNumber((0.7 - pinchNorm) / 0.55, 0, 1) };
  }
  if (averageStraightness > 0.62) {
    const confidence = clampNumber((averageStraightness - 0.55) / 0.45, 0, 1);
    return { id: "open_palm", side, intensity: Math.round(clampNumber(confidence * 100, 5, 100)), confidence };
  }
  return null;
}
type HandLandmarkerResult = {
  landmarks?: HandLandmark[][];
  handednesses?: Array<Array<{ categoryName?: string }>>;
};
type HandLandmarkerInstance = {
  detectForVideo: (video: HTMLVideoElement, timestamp: number) => HandLandmarkerResult;
};
type HandLandmarkerDelegate = "GPU" | "CPU";
type LoadedHandLandmarker = {
  detector: HandLandmarkerInstance;
  delegate: HandLandmarkerDelegate;
};

let gpuHandLandmarkerPromise: Promise<LoadedHandLandmarker> | null = null;
let cpuHandLandmarkerPromise: Promise<LoadedHandLandmarker> | null = null;
const GPU_HAND_TRACKING_TIMEOUT_MS = 12000;
const CPU_HAND_TRACKING_TIMEOUT_MS = 20000;
const GPU_HAND_DETECTION_INTERVAL_MS = 1000 / 30;
const CPU_HAND_DETECTION_INTERVAL_MS = 1000 / 15;
const MOBILE_CPU_HAND_DETECTION_INTERVAL_MS = 1000 / 10;

function isMobileRuntime() {
  return /Android|iPhone|iPad|iPod|Mobile|MicroMessenger/i.test(navigator.userAgent)
    || (navigator.maxTouchPoints > 1 && window.innerWidth <= 900);
}

function isEmbeddedMobileBrowser() {
  return /MicroMessenger|Weibo|QQ\//i.test(navigator.userAgent);
}

const handConnections = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [0, 9], [9, 10], [10, 11], [11, 12],
  [0, 13], [13, 14], [14, 15], [15, 16],
  [0, 17], [17, 18], [18, 19], [19, 20],
  [5, 9], [9, 13], [13, 17],
];

async function createHandLandmarker(delegate: HandLandmarkerDelegate): Promise<LoadedHandLandmarker> {
  const { FilesetResolver, HandLandmarker } = await import("@mediapipe/tasks-vision");
  const runtimeRoot = `/vendor/mediapipe-tasks-vision/${import.meta.env.VITE_MEDIAPIPE_RUNTIME_VERSION}`;
  const vision = await FilesetResolver.forVisionTasks(`${runtimeRoot}/wasm`);
  const detector = await HandLandmarker.createFromOptions(vision, {
    baseOptions: {
      modelAssetPath: `${runtimeRoot}/models/hand_landmarker.task`,
      delegate,
    },
    runningMode: "VIDEO",
    numHands: 2,
  }) as HandLandmarkerInstance;
  return { detector, delegate };
}

async function getHandLandmarker(preferredDelegate: HandLandmarkerDelegate = "GPU"): Promise<LoadedHandLandmarker> {
  if (preferredDelegate === "CPU") {
    if (!cpuHandLandmarkerPromise) cpuHandLandmarkerPromise = createHandLandmarker("CPU");
    try {
      return await cpuHandLandmarkerPromise;
    } catch (error) {
      cpuHandLandmarkerPromise = null;
      throw error;
    }
  }

  if (!gpuHandLandmarkerPromise) gpuHandLandmarkerPromise = createHandLandmarker("GPU");
  try {
    return await gpuHandLandmarkerPromise;
  } catch (error) {
    gpuHandLandmarkerPromise = null;
    throw error;
  }
}

async function getHandLandmarkerWithTimeout(delegate: HandLandmarkerDelegate): Promise<LoadedHandLandmarker> {
  const timeoutMs = delegate === "GPU" ? GPU_HAND_TRACKING_TIMEOUT_MS : CPU_HAND_TRACKING_TIMEOUT_MS;
  let timeoutId = 0;
  try {
    return await Promise.race([
      getHandLandmarker(delegate),
      new Promise<never>((_, reject) => {
        timeoutId = window.setTimeout(() => reject(new Error(`${delegate} hand tracking initialization timed out.`)), timeoutMs);
      }),
    ]);
  } catch (error) {
    if (delegate === "GPU") gpuHandLandmarkerPromise = null;
    else cpuHandLandmarkerPromise = null;
    throw error;
  } finally {
    if (timeoutId) window.clearTimeout(timeoutId);
  }
}

async function getOptimizedCameraStream() {
  const mobile = isMobileRuntime();
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: {
        width: { ideal: mobile ? 480 : 640, max: mobile ? 480 : 640 },
        height: { ideal: mobile ? 360 : 480, max: mobile ? 360 : 480 },
        frameRate: { ideal: mobile ? 18 : 24, max: mobile ? 20 : 30 },
        facingMode: "user",
      },
      audio: false,
    });
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== "OverconstrainedError") throw error;
    return navigator.mediaDevices.getUserMedia({ video: true, audio: false });
  }
}

function drawHandSkeleton(context: CanvasRenderingContext2D, hands: HandLandmark[][], width: number, height: number) {
  context.save();
  context.clearRect(0, 0, width, height);
  context.lineCap = "round";
  context.lineJoin = "round";
  context.lineWidth = 3;
  context.strokeStyle = "#29f2ff";
  context.fillStyle = "#ffffff";
  hands.forEach((hand) => {
    handConnections.forEach(([fromIndex, toIndex]) => {
      const from = hand[fromIndex];
      const to = hand[toIndex];
      if (!from || !to) return;
      context.beginPath();
      context.moveTo((1 - from.x) * width, from.y * height);
      context.lineTo((1 - to.x) * width, to.y * height);
      context.stroke();
    });
    hand.forEach((point, index) => {
      context.beginPath();
      context.arc((1 - point.x) * width, point.y * height, index === 0 ? 4.4 : 3.2, 0, Math.PI * 2);
      context.fill();
    });
  });
  context.restore();
}

function pageFromPath(pathname: string): Page {
  if (pathname.startsWith("/edit/text")) return "text";
  if (pathname.startsWith("/edit/motion")) return "motion";
  if (pathname.startsWith("/versions")) return "versions";
  if (pathname.startsWith("/works")) return "works";
  if (pathname.startsWith("/settings")) return PARTICIPANT_MODE ? "create" : "settings";
  return "create";
}

function pathForPage(page: Page) {
  return page === "create" ? "/create" : page === "text" ? "/edit/text" : page === "motion" ? "/edit/motion" : page === "versions" ? "/versions" : page === "works" ? "/works" : "/settings";
}

function formatTime(totalSeconds: number) {
  const totalHundredths = Math.round(totalSeconds * 100);
  const minutes = Math.floor(totalHundredths / 6000);
  const seconds = Math.floor((totalHundredths % 6000) / 100);
  const hundredths = totalHundredths % 100;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(hundredths).padStart(2, "0")}`;
}

function formatShortTime(totalSeconds: number) {
  const safe = Math.max(0, totalSeconds);
  const minutes = Math.floor(safe / 60);
  const seconds = Math.floor(safe % 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function frameTimesForDuration(duration: number, count: number) {
  const safeDuration = Math.max(0.1, duration || TOTAL_DURATION);
  return Array.from({ length: count }, (_, index) => {
    if (count === 1) return 0;
    return Math.min(Math.max(0, safeDuration - 0.02), safeDuration * index / (count - 1));
  });
}

async function withApiRetry<T>(operation: () => Promise<T>, attempts = 3): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt < attempts - 1) await new Promise((resolveWait) => window.setTimeout(resolveWait, 450 * (attempt + 1)));
    }
  }
  throw lastError;
}

function Icon({ name }: { name: "create" | "text" | "motion" | "versions" | "works" | "export" | "settings" | "camera" | "object" | "tip" | "spark" }) {
  const paths: Record<string, React.ReactNode> = {
    create: <><path d="M3 11.5 12 4l9 7.5" /><path d="M5.5 10.5V20h13v-9.5M9 20v-6h6v6" /></>,
    text: <><path d="M5 5h14M12 5v14M8 19h8" /></>,
    motion: <><path d="M8 12V7.5a1.5 1.5 0 0 1 3 0V11m0-4.5a1.5 1.5 0 0 1 3 0V11m0-3a1.5 1.5 0 0 1 3 0v4m0-2a1.5 1.5 0 0 1 3 0v4c0 4-3 7-7 7h-1c-3 0-5-2-6-4l-2-4a1.7 1.7 0 0 1 3-1l1 1" /></>,
    versions: <><path d="M4 12a8 8 0 1 0 2.3-5.7L4 8.5" /><path d="M4 4v4.5h4.5M12 8v5l3 2" /></>,
    works: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M8 4v16M16 4v16" /></>,
    export: <><path d="M12 3v12m0-12 4 4m-4-4L8 7" /><path d="M5 13v7h14v-7" /></>,
    settings: <><path d="M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z" /><path d="M19.4 15a1.8 1.8 0 0 0 .36 1.98l.04.04a2.1 2.1 0 0 1-2.97 2.97l-.04-.04a1.8 1.8 0 0 0-1.98-.36 1.8 1.8 0 0 0-1.09 1.65V21.3a2.1 2.1 0 0 1-4.2 0v-.06a1.8 1.8 0 0 0-1.09-1.65 1.8 1.8 0 0 0-1.98.36l-.04.04a2.1 2.1 0 0 1-2.97-2.97l.04-.04A1.8 1.8 0 0 0 3.8 15a1.8 1.8 0 0 0-1.65-1.09H2.1a2.1 2.1 0 0 1 0-4.2h.06A1.8 1.8 0 0 0 3.8 8.62a1.8 1.8 0 0 0-.36-1.98l-.04-.04a2.1 2.1 0 0 1 2.97-2.97l.04.04a1.8 1.8 0 0 0 1.98.36 1.8 1.8 0 0 0 1.09-1.65V2.1a2.1 2.1 0 0 1 4.2 0v.06a1.8 1.8 0 0 0 1.09 1.65 1.8 1.8 0 0 0 1.98-.36l.04-.04a2.1 2.1 0 0 1 2.97 2.97l-.04.04a1.8 1.8 0 0 0-.36 1.98 1.8 1.8 0 0 0 1.65 1.09h.06a2.1 2.1 0 0 1 0 4.2h-.06A1.8 1.8 0 0 0 19.4 15Z" /></>,
    camera: <><path d="M3 6h18v13H3z" /><path d="m8 6 1.5-2h5L16 6" /><circle cx="12" cy="12.5" r="3" /></>,
    object: <><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z" /><path d="m4 7.5 8 4.5 8-4.5M12 12v9" /></>,
    tip: <><path d="M12 3v10" /><circle cx="12" cy="16.5" r="3.5" /></>,
    spark: <><path d="m12 2 1.5 5.5L19 9l-5.5 1.5L12 16l-1.5-5.5L5 9l5.5-1.5L12 2Z" /><path d="m18 15 .8 2.2L21 18l-2.2.8L18 21l-.8-2.2L15 18l2.2-.8L18 15Z" /></>,
  };
  return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>;
}

function ReferenceUploadPlaceholder() {
  return <div className="reference-upload-placeholder" aria-label="Reference image pending upload"><Icon name="camera" /></div>;
}

function gesturePointsToPath(points: GesturePoint[] = [], width = STAGE_VIEWBOX_WIDTH, height = STAGE_VIEWBOX_HEIGHT) {
  if (!points.length) return "";
  return points.map((point, index) => `${index === 0 ? "M" : "L"} ${point.x * width} ${point.y * height}`).join(" ");
}

function cloneGestureTracks(tracks: GestureTracks = {}): GestureTracks {
  return {
    left: tracks.left?.map((track) => [...track]),
    right: tracks.right?.map((track) => [...track]),
  };
}

function maxGestureTrackTime(tracks: GestureTracks = {}) {
  return Math.max(0, ...(["left", "right"] as HandSide[]).flatMap((side) =>
    (tracks[side] ?? []).map((track) => track[track.length - 1]?.t ?? 0)
  ));
}

function isDisplayableOutput(outputUrl?: string) {
  return Boolean(outputUrl);
}

function getVersionPreviewMedia(version: MotionVersion) {
  const previewUrl = version.previewUrl || version.motionMapUrl || version.outputUrl;
  const isMotionMapPreview = Boolean((version.previewUrl || version.motionMapUrl) && (version.previewUrl || version.motionMapUrl) !== version.outputUrl);
  const outputType = isMotionMapPreview ? "video" : version.outputType;
  return {
    previewUrl,
    imageOutput: outputType.match(/image|gif|png|jpe?g|webp/i),
    isMotionMapPreview,
  };
}

async function isMostlyDarkFrame(url: string) {
  const image = new Image();
  image.crossOrigin = "anonymous";
  await new Promise<void>((resolveImage, rejectImage) => {
    image.onload = () => resolveImage();
    image.onerror = () => rejectImage(new Error("Could not inspect frame."));
    image.src = url;
  });
  const canvas = document.createElement("canvas");
  const sampleWidth = 32;
  const sampleHeight = 18;
  canvas.width = sampleWidth;
  canvas.height = sampleHeight;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return false;
  context.drawImage(image, 0, 0, sampleWidth, sampleHeight);
  const { data } = context.getImageData(0, 0, sampleWidth, sampleHeight);
  let total = 0;
  for (let index = 0; index < data.length; index += 4) {
    total += (data[index] + data[index + 1] + data[index + 2]) / 3;
  }
  return total / (sampleWidth * sampleHeight) < 10;
}

async function extractFrameChoicesFromVideo(videoUrl: string, fallbackDuration = TOTAL_DURATION) {
  const video = document.createElement("video");
  video.crossOrigin = "anonymous";
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";

  try {
    await new Promise<void>((resolveLoaded, rejectLoaded) => {
      const timeout = window.setTimeout(() => rejectLoaded(new Error("Timed out loading the cached video.")), 20000);
      const finish = (callback: () => void) => {
        window.clearTimeout(timeout);
        video.onloadeddata = null;
        video.onerror = null;
        callback();
      };
      video.onloadeddata = () => finish(resolveLoaded);
      video.onerror = () => finish(() => rejectLoaded(new Error("Could not load the cached video.")));
      video.src = videoUrl;
      video.load();
    });

    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Math.max(0.1, fallbackDuration);
    const frameCount = Math.max(1, Math.min(240, Math.ceil(duration * 24)));
    const canvas = document.createElement("canvas");
    canvas.width = STAGE_VIEWBOX_WIDTH;
    canvas.height = STAGE_VIEWBOX_HEIGHT;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not prepare the frame extractor.");

    const seek = async (time: number) => {
      if (Math.abs(video.currentTime - time) < 0.0005 && video.readyState >= 2) return;
      await new Promise<void>((resolveSeek, rejectSeek) => {
        const timeout = window.setTimeout(() => rejectSeek(new Error("Timed out seeking the cached video.")), 8000);
        const finish = (callback: () => void) => {
          window.clearTimeout(timeout);
          video.removeEventListener("seeked", handleSeeked);
          video.removeEventListener("error", handleError);
          callback();
        };
        const handleSeeked = () => finish(resolveSeek);
        const handleError = () => finish(() => rejectSeek(new Error("Could not seek the cached video.")));
        video.addEventListener("seeked", handleSeeked);
        video.addEventListener("error", handleError);
        video.currentTime = time;
      });
    };

    const frames: FrameChoice[] = [];
    for (let index = 0; index < frameCount; index += 1) {
      const time = Math.min(Math.max(0, duration - 0.02), index / 24);
      await seek(time);
      const sourceWidth = video.videoWidth || STAGE_VIEWBOX_WIDTH;
      const sourceHeight = video.videoHeight || STAGE_VIEWBOX_HEIGHT;
      const targetRatio = STAGE_VIEWBOX_WIDTH / STAGE_VIEWBOX_HEIGHT;
      let sourceX = 0;
      let sourceY = 0;
      let cropWidth = sourceWidth;
      let cropHeight = sourceHeight;
      if (sourceWidth / sourceHeight > targetRatio) {
        cropWidth = sourceHeight * targetRatio;
        sourceX = (sourceWidth - cropWidth) / 2;
      } else {
        cropHeight = sourceWidth / targetRatio;
        sourceY = (sourceHeight - cropHeight) / 2;
      }
      context.drawImage(video, sourceX, sourceY, cropWidth, cropHeight, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolveBlob) => canvas.toBlob(resolveBlob, "image/jpeg", 0.88));
      if (blob) frames.push({ index: index + 1, time: Number(time.toFixed(4)), url: URL.createObjectURL(blob) });
    }
    if (!frames.length) throw new Error("No frames could be extracted from the cached video.");
    return frames;
  } finally {
    video.removeAttribute("src");
    video.load();
  }
}

function MotionStage({
  referencePreviewUrl,
  previewUrl,
  previewType,
  mode,
  playing,
  currentTime = 0,
  segment,
  onTimeChange,
  onDurationChange,
  onPlayingChange,
  fitView,
  showPath,
  gestureTracks = {},
  trackedHands = [],
  selectedPath,
  onSelectPath,
  cameraMotion,
  pending = false,
}: {
  referencePreviewUrl?: string;
  previewUrl?: string;
  previewType?: string;
  mode: Page;
  playing: boolean;
  currentTime?: number;
  segment?: SelectedSegment | null;
  onTimeChange?: (value: number) => void;
  onDurationChange?: (value: number) => void;
  onPlayingChange?: (value: boolean) => void;
  fitView: boolean;
  showPath: boolean;
  gestureTracks?: GestureTracks;
  trackedHands?: TrackedHand[];
  selectedPath?: SelectedPath;
  onSelectPath?: (path: SelectedPath) => void;
  cameraMotion?: CameraMotionData;
  pending?: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const imageOutput = previewType?.match(/image|gif|png|jpe?g|webp/i);
  const hasReferenceImage = Boolean(referencePreviewUrl);
  const showGeneratedOutput = Boolean(isDisplayableOutput(previewUrl));
  const showVideoOutput = showGeneratedOutput && !imageOutput;
  const pathCameraTransform = cameraSvgTransform(cameraMotion);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !showVideoOutput) return;
    if (playing) void video.play().catch(() => onPlayingChange?.(false));
    else video.pause();
  }, [onPlayingChange, playing, previewUrl, showVideoOutput]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !showVideoOutput || !Number.isFinite(currentTime)) return;
    const maxTime = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : currentTime;
    const nextTime = Math.max(0, Math.min(maxTime, currentTime));
    if (Math.abs(video.currentTime - nextTime) > 0.12) video.currentTime = nextTime;
  }, [currentTime, previewUrl, showVideoOutput]);

  return (
    <div className={`motion-stage mode-${mode} ${fitView ? "fit-view" : ""}`} data-testid="motion-stage">
      {showGeneratedOutput && (imageOutput ? <img className="generated-output" src={previewUrl} alt="Generated motion result" /> : <video
        ref={videoRef}
        className="generated-output"
        src={previewUrl}
        muted
        playsInline
        preload="auto"
        onLoadedMetadata={(event) => {
          const duration = event.currentTarget.duration;
          if (Number.isFinite(duration) && duration > 0) onDurationChange?.(duration);
          const initialTime = Math.max(0, Math.min(duration || TOTAL_DURATION, segment?.start ?? currentTime));
          event.currentTarget.currentTime = initialTime;
          onTimeChange?.(initialTime);
        }}
        onTimeUpdate={(event) => {
          const nextTime = event.currentTarget.currentTime;
          if (segment && nextTime >= segment.end) {
            event.currentTarget.pause();
            event.currentTarget.currentTime = segment.start;
            onTimeChange?.(segment.start);
            onPlayingChange?.(false);
            return;
          }
          onTimeChange?.(nextTime);
        }}
        onEnded={() => onPlayingChange?.(false)}
      />)}
      {!showGeneratedOutput && pending && <div className="motion-pending-screen" />}
      {!showGeneratedOutput && <>
        {!pending && hasReferenceImage && <>
          {cameraMotion?.enabled && <img className="stage-reference-backdrop" src={referencePreviewUrl} alt="" aria-hidden="true" />}
          <img
            className="stage-reference-image"
            src={referencePreviewUrl}
            alt="Uploaded reference"
            style={cameraMotion?.enabled ? {
              transform: `translate(${cameraMotion.panX / DEFAULT_WORKFLOW_WIDTH * 100}%, ${cameraMotion.panY / DEFAULT_WORKFLOW_HEIGHT * 100}%) rotate(${cameraMotion.roll}deg) scale(${cameraMotion.zoom})`,
            } : undefined}
          />
        </>}
      </>}
      {(showPath || trackedHands.length > 0) && <svg className={`motion-path ${mode === "motion" ? "mapped" : ""}`} viewBox={`0 0 ${STAGE_VIEWBOX_WIDTH} ${STAGE_VIEWBOX_HEIGHT}`} aria-hidden="true">
        {trackedHands.map((hand) => <g key={hand.side} className={`stage-hand-skeleton ${hand.side}-hand-skeleton`}>
          {handConnections.map(([fromIndex, toIndex]) => {
            const from = hand.landmarks[fromIndex];
            const to = hand.landmarks[toIndex];
            return from && to ? <line key={`${fromIndex}-${toIndex}`} x1={(1 - from.x) * STAGE_VIEWBOX_WIDTH} y1={from.y * STAGE_VIEWBOX_HEIGHT} x2={(1 - to.x) * STAGE_VIEWBOX_WIDTH} y2={to.y * STAGE_VIEWBOX_HEIGHT} /> : null;
          })}
          {hand.landmarks.map((point, index) => <circle key={index} cx={(1 - point.x) * STAGE_VIEWBOX_WIDTH} cy={point.y * STAGE_VIEWBOX_HEIGHT} r={index === 4 || index === 8 ? 4.6 : 3.2} />)}
        </g>)}
        {showPath && <g className="camera-bound-paths" transform={pathCameraTransform}>
          {gestureTracks.left?.map((track, index) => {
            const path = gesturePointsToPath(track);
            return path ? <path key={`left-${index}`} className={`left-hand-path ${selectedPath?.side === "left" && selectedPath.index === index ? "selected-path" : ""}`} d={path} onClick={(event) => { event.stopPropagation(); onSelectPath?.({ side: "left", index }); }} /> : null;
          })}
          {gestureTracks.right?.map((track, index) => {
            const path = gesturePointsToPath(track);
            return path ? <path key={`right-${index}`} className={`right-hand-path ${selectedPath?.side === "right" && selectedPath.index === index ? "selected-path" : ""}`} d={path} onClick={(event) => { event.stopPropagation(); onSelectPath?.({ side: "right", index }); }} /> : null;
          })}
          {gestureTracks.left?.map((track, index) => track.length >= 2 ? <g key={`left-node-${index}`} className={selectedPath?.side === "left" && selectedPath.index === index ? "selected-path-nodes" : ""}><circle className="left-hand-node" cx={track[0].x * STAGE_VIEWBOX_WIDTH} cy={track[0].y * STAGE_VIEWBOX_HEIGHT} r="8" /><circle className="left-hand-node" cx={track[track.length - 1].x * STAGE_VIEWBOX_WIDTH} cy={track[track.length - 1].y * STAGE_VIEWBOX_HEIGHT} r="8" /></g> : null)}
          {gestureTracks.right?.map((track, index) => track.length >= 2 ? <g key={`right-node-${index}`} className={selectedPath?.side === "right" && selectedPath.index === index ? "selected-path-nodes" : ""}><circle className="right-hand-node" cx={track[0].x * STAGE_VIEWBOX_WIDTH} cy={track[0].y * STAGE_VIEWBOX_HEIGHT} r="8" /><circle className="right-hand-node" cx={track[track.length - 1].x * STAGE_VIEWBOX_WIDTH} cy={track[track.length - 1].y * STAGE_VIEWBOX_HEIGHT} r="8" /></g> : null)}
        </g>}
      </svg>}
    </div>
  );
}

function PlaybackControls({
  time,
  setTime,
  playing,
  setPlaying,
  duration = TOTAL_DURATION,
  segment,
  onFullscreen,
}: {
  time: number;
  setTime: (value: number) => void;
  playing: boolean;
  setPlaying: (value: boolean) => void;
  duration?: number;
  segment?: SelectedSegment | null;
  onFullscreen?: () => void;
}) {
  const min = segment?.start ?? 0;
  const max = segment ? Math.min(segment.end, duration || segment.end) : duration || TOTAL_DURATION;
  return <div className="playback-controls">
    <input aria-label="Playback position" type="range" min={min} max={max} step="0.01" value={Math.min(max, Math.max(min, time))} onChange={(event) => setTime(Number(event.target.value))} />
    <div className="transport-row">
      <div className="transport-buttons">
        <button aria-label="Previous frame" onClick={() => setTime(Math.max(min, time - 0.12))}>◀|</button>
        <button className="play-button" aria-label={playing ? "Pause" : "Play"} onClick={() => setPlaying(!playing)}>{playing ? "Ⅱ" : "▶"}</button>
        <button aria-label="Next frame" onClick={() => setTime(Math.min(max, time + 0.12))}>|▶</button>
      </div>
      <div className="time-readout"><strong>{formatTime(time)}</strong><span>/ {formatTime(duration || TOTAL_DURATION)}</span></div>
      <div className="player-tools"><button type="button" aria-label="Fullscreen preview" onClick={onFullscreen}>⛶</button></div>
    </div>
  </div>;
}

function VideoFilmstrip({
  videoUrl,
  duration,
  currentTime,
  segment,
  onSeek,
  onSelectSegment,
}: {
  videoUrl?: string;
  duration: number;
  currentTime: number;
  segment: SelectedSegment | null;
  onSeek: (value: number) => void;
  onSelectSegment: (segment: SelectedSegment) => void;
}) {
  const [frames, setFrames] = useState<FrameChoice[]>([]);
  const frameUrlsRef = useRef<string[]>([]);
  const buildIdRef = useRef(0);
  const safeDuration = Math.max(0.1, duration || TOTAL_DURATION);

  useEffect(() => () => {
    frameUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
  }, []);

  useEffect(() => {
    frameUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    frameUrlsRef.current = [];
    setFrames([]);
    if (!videoUrl) return;
    const buildId = buildIdRef.current + 1;
    buildIdRef.current = buildId;
    const video = document.createElement("video");
    video.crossOrigin = "anonymous";
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.src = videoUrl;

    const seek = (time: number) => new Promise<void>((resolveSeek) => {
      const done = () => {
        video.removeEventListener("seeked", done);
        resolveSeek();
      };
      video.addEventListener("seeked", done);
      video.currentTime = Math.max(0, Math.min(Math.max(0.1, video.duration || safeDuration) - 0.02, time));
    });

    const build = async () => {
      await new Promise<void>((resolveLoaded, rejectLoaded) => {
        video.onloadedmetadata = () => resolveLoaded();
        video.onerror = () => rejectLoaded(new Error("Could not load video."));
      });
      const actualDuration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : safeDuration;
      const nextFrames: FrameChoice[] = [];
      for (const [index, frameTime] of frameTimesForDuration(actualDuration, 10).entries()) {
        if (buildIdRef.current !== buildId) return;
        await seek(frameTime);
        const canvas = document.createElement("canvas");
        canvas.width = 160;
        canvas.height = 90;
        const context = canvas.getContext("2d");
        if (!context) continue;
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise<Blob | null>((resolveBlob) => canvas.toBlob(resolveBlob, "image/jpeg", 0.82));
        if (!blob) continue;
        const url = URL.createObjectURL(blob);
        frameUrlsRef.current.push(url);
        nextFrames.push({ index: index + 1, time: frameTime, url });
      }
      if (buildIdRef.current === buildId) setFrames(nextFrames);
    };
    void build().catch(() => {
      if (buildIdRef.current === buildId) setFrames([]);
    });
  }, [safeDuration, videoUrl]);

  const selectFrame = (frameTime: number) => {
    const segmentDuration = Math.min(2.7, safeDuration);
    const start = Math.max(0, Math.min(Math.max(0, safeDuration - segmentDuration), frameTime));
    const end = Math.min(safeDuration, start + segmentDuration);
    onSeek(frameTime);
    onSelectSegment({ start: Number(start.toFixed(2)), end: Number(end.toFixed(2)), duration: Number((end - start).toFixed(2)) });
  };

  return <>
    <div className="time-ruler">{frameTimesForDuration(safeDuration, 9).map((value) => <span key={value}>{formatShortTime(value)}</span>)}</div>
    <div className="thumbnail-track">{frames.length ? frames.map((frame) => <button key={`${videoUrl}-${frame.time}`} aria-label={`Select segment near ${formatTime(frame.time)}`} onClick={() => selectFrame(frame.time)}><img src={frame.url} alt={`Frame ${formatTime(frame.time)}`} /><span>{formatShortTime(frame.time)}</span></button>) : Array.from({ length: 10 }, (_, index) => <button key={index} disabled aria-label="Loading video frame"><span className="thumbnail-pending" /></button>)}{segment && <div className="selected-range" style={{ left: `${segment.start / safeDuration * 100}%`, width: `${segment.duration / safeDuration * 100}%` }}><b>{formatTime(segment.start)}</b><b>{formatTime(segment.end)}</b></div>}<div className="playhead" style={{ left: `${Math.min(safeDuration, Math.max(0, currentTime)) / safeDuration * 100}%` }} /></div>
  </>;
}

function SessionGate({ onStart, error }: { onStart: (code: string) => Promise<void>; error: string }) {
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  if (PARTICIPANT_MODE) return <main className="session-gate participant-session-gate"><form action="/study/session/start" method="post">
    <span>MOTIONLAB STUDY</span><h1>Enter Participant Code</h1>
    <p>Your projects, generations, and versions remain separate from other participants.</p>
    <input name="participantCode" autoFocus required pattern="[A-Za-z0-9_-]{1,40}" value={code} onChange={(event) => setCode(event.target.value)} placeholder="e.g. P07" maxLength={40} />
    <button className="primary wide" disabled={!code.trim()}>Continue</button>
  </form></main>;
  return <main className="session-gate"><form onSubmit={async (event) => { event.preventDefault(); setSubmitting(true); await onStart(code); setSubmitting(false); }}>
    <span>MOTIONLAB STUDY</span><h1>Enter Participant Code</h1>
    <p>Your projects, generations, and versions remain separate from other participants.</p>
    <input autoFocus value={code} onChange={(event) => setCode(event.target.value)} placeholder="e.g. P07" maxLength={40} />
    {error && <div className="session-error">{error}</div>}
    <button className="primary wide" disabled={!code.trim() || submitting}>{submitting ? "Starting…" : "Continue"}</button>
  </form></main>;
}

function SideNavigation({ page, navigate, onExport }: { page: Page; navigate: (page: Page) => void; onExport: () => void }) {
  const items: Array<{ page: Page; label: string; icon: "create" | "text" | "motion" }> = [
    { page: "create", label: "Create", icon: "create" },
    { page: "text", label: "Text Edit", icon: "text" },
    { page: "motion", label: "Motion Edit", icon: "motion" },
  ];
  const activePrimaryIndex = items.findIndex((item) => item.page === page);
  return <nav className="side-navigation" aria-label="Workspace navigation">
    <div className="nav-primary" data-active-index={activePrimaryIndex >= 0 ? activePrimaryIndex : undefined}>{items.map((item) => <button aria-pressed={page === item.page} key={item.page} className={page === item.page ? "active" : ""} onClick={() => navigate(item.page)} title={item.label}><Icon name={item.icon} /><span>{item.label}</span></button>)}</div>
    <div className="nav-divider" />
    <div className="nav-secondary">
      <button className={page === "versions" ? "active" : ""} onClick={() => navigate("versions")}><Icon name="versions" /><span>Versions</span></button>
      <button className={page === "works" ? "active" : ""} onClick={() => navigate("works")}><Icon name="works" /><span>Works</span></button>
      <button onClick={onExport}><Icon name="export" /><span>Export</span></button>
    </div>
  </nav>;
}

function TopBar({ page, segment, participant, navigate, onExport }: { page: Page; segment: SelectedSegment | null; participant: string; navigate: (page: Page) => void; onExport: () => void }) {
  const title = page === "create" ? "Create" : page === "text" ? "Text Edit" : page === "motion" ? "Motion Edit" : page === "versions" ? "Versions" : page === "works" ? "Works" : "Setting";
  return <header className="top-bar">
    <div className="page-heading"><h1>{title}</h1>{page === "create" ? <span>Build initial motion</span> : page === "works" ? <span>Preview and download edited works</span> : segment && <><i>•</i><span>Segment {formatTime(segment.start)} – {formatTime(segment.end)}</span></>}</div>
    <div className="top-actions">
      {(page === "text" || page === "motion" || page === "settings") && <button className="back-button" onClick={() => navigate("create")}>↩ Back to Create</button>}
      <button className={page === "versions" ? "active" : ""} onClick={() => navigate("versions")}><Icon name="versions" /> Versions</button>
      <button onClick={onExport}><Icon name="export" /> Export</button>
      <div className="avatar" title={participant}>{participant.slice(0, 2).toUpperCase()}</div>
    </div>
  </header>;
}

function LiveCameraOverlay({
  trackingMode,
  controlTarget,
  gestureTracks,
  cameraMotion,
  onGestureTracksChange,
  onCameraMotionChange,
  onTrackedHandsChange,
  onSemanticGestureChange,
  onStudyEvent,
}: {
  trackingMode: HandTrackingMode;
  controlTarget: MotionControlTarget;
  gestureTracks: GestureTracks;
  cameraMotion: CameraMotionData;
  onGestureTracksChange: (tracks: GestureTracks) => void;
  onCameraMotionChange: (motion: CameraMotionData) => void;
  onTrackedHandsChange: (hands: TrackedHand[]) => void;
  onSemanticGestureChange: (gesture: SemanticGestureObservation) => void;
  onStudyEvent?: (eventType: string, eventData?: Record<string, unknown>) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const frameRef = useRef<number | null>(null);
  const cameraAttemptRef = useRef(0);
  const tracksRef = useRef<GestureTracks>({});
  const recordingStartedAtRef = useRef<number | null>(null);
  const trackingModeRef = useRef(trackingMode);
  const controlTargetRef = useRef(controlTarget);
  const cameraMotionRef = useRef(cameraMotion);
  const cameraGestureAnchorRef = useRef<CameraGestureAnchor>(null);
  const hadTrackedHandsRef = useRef(false);
  const semanticGestureRef = useRef<{
    candidate: SemanticGestureId | null;
    candidateSide: HandSide | null;
    frames: number;
    missingFrames: number;
    value: SemanticGestureObservation;
  }>({ candidate: null, candidateSide: null, frames: 0, missingFrames: 0, value: null });
  const pinchStatesRef = useRef<Record<HandSide, { pinching: boolean; pinchFrames: number; releaseFrames: number; startedAt: number }>>({
    left: { pinching: false, pinchFrames: 0, releaseFrames: 0, startedAt: 0 },
    right: { pinching: false, pinchFrames: 0, releaseFrames: 0, startedAt: 0 },
  });
  const [cameraState, setCameraState] = useState<"idle" | "requesting" | "active" | "denied">("idle");
  const [handTrackingState, setHandTrackingState] = useState<"idle" | "loading_gpu" | "loading_cpu" | "gpu" | "switching" | "cpu" | "failed">("idle");
  const mobileRuntime = isMobileRuntime();
  const embeddedMobileBrowser = isEmbeddedMobileBrowser();
  const stopTracking = useCallback(() => {
    if (frameRef.current) window.cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
  }, []);
  useEffect(() => {
    const preferredDelegate: HandLandmarkerDelegate = /Windows/i.test(navigator.userAgent) || mobileRuntime ? "CPU" : "GPU";
    const warmupTimer = window.setTimeout(() => {
      void getHandLandmarker(preferredDelegate).catch(() => undefined);
    }, 800);
    return () => window.clearTimeout(warmupTimer);
  }, [mobileRuntime]);
  useEffect(() => () => {
    stopTracking();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    onTrackedHandsChange([]);
    onSemanticGestureChange(null);
  }, [onSemanticGestureChange, onTrackedHandsChange, stopTracking]);
  useEffect(() => {
    trackingModeRef.current = trackingMode;
    cameraGestureAnchorRef.current = null;
    pinchStatesRef.current = {
      left: { pinching: false, pinchFrames: 0, releaseFrames: 0, startedAt: 0 },
      right: { pinching: false, pinchFrames: 0, releaseFrames: 0, startedAt: 0 },
    };
  }, [trackingMode]);
  useEffect(() => {
    controlTargetRef.current = controlTarget;
    cameraGestureAnchorRef.current = null;
    pinchStatesRef.current = {
      left: { pinching: false, pinchFrames: 0, releaseFrames: 0, startedAt: 0 },
      right: { pinching: false, pinchFrames: 0, releaseFrames: 0, startedAt: 0 },
    };
    semanticGestureRef.current = { candidate: null, candidateSide: null, frames: 0, missingFrames: 0, value: null };
    hadTrackedHandsRef.current = false;
    onTrackedHandsChange([]);
    onSemanticGestureChange(null);
  }, [controlTarget, onSemanticGestureChange, onTrackedHandsChange]);
  useEffect(() => {
    cameraMotionRef.current = cameraMotion;
  }, [cameraMotion]);
  useEffect(() => {
    tracksRef.current = cloneGestureTracks(gestureTracks);
    const hasAnyTrack = Boolean(gestureTracks.left?.some((track) => track.length) || gestureTracks.right?.some((track) => track.length));
    if (!hasAnyTrack) recordingStartedAtRef.current = null;
  }, [gestureTracks]);
  const disableCamera = () => {
    cameraAttemptRef.current += 1;
    stopTracking();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    const context = canvasRef.current?.getContext("2d");
    if (context && canvasRef.current) context.clearRect(0, 0, canvasRef.current.width, canvasRef.current.height);
    hadTrackedHandsRef.current = false;
    onTrackedHandsChange([]);
    semanticGestureRef.current = { candidate: null, candidateSide: null, frames: 0, missingFrames: 0, value: null };
    onSemanticGestureChange(null);
    setCameraState("idle");
    setHandTrackingState("idle");
    onStudyEvent?.("camera_disabled");
  };
  const enableCamera = async () => {
    const cameraAttempt = cameraAttemptRef.current + 1;
    const cameraStartedAt = performance.now();
    const preferCpu = /Windows/i.test(navigator.userAgent) || mobileRuntime;
    const preferredDelegate: HandLandmarkerDelegate = preferCpu ? "CPU" : "GPU";
    cameraAttemptRef.current = cameraAttempt;
    setCameraState("requesting");
    setHandTrackingState(preferCpu ? "loading_cpu" : "loading_gpu");
    const detectorPromise = getHandLandmarkerWithTimeout(preferredDelegate)
      .then((detector) => ({ detector, error: null as unknown }))
      .catch((error: unknown) => ({ detector: null, error }));
    try {
      const stream = await getOptimizedCameraStream();
      if (cameraAttemptRef.current !== cameraAttempt) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      if (cameraAttemptRef.current !== cameraAttempt) return;
      setCameraState("active");
      const videoSettings = stream.getVideoTracks()[0]?.getSettings();
      onStudyEvent?.("camera_enabled", {
        startupMs: Math.round(performance.now() - cameraStartedAt),
        width: videoSettings?.width,
        height: videoSettings?.height,
        frameRate: videoSettings?.frameRate,
      });
      let handLandmarker: LoadedHandLandmarker;
      const preferredResult = await detectorPromise;
      if (preferredResult.detector) {
        handLandmarker = preferredResult.detector;
      } else {
        const preferredError = preferredResult.error;
        if (cameraAttemptRef.current !== cameraAttempt) return;
        if (preferCpu) {
          console.error("CPU hand tracking initialization failed.", preferredError);
          setHandTrackingState("failed");
          onStudyEvent?.("hand_tracking_failed", { stage: "cpu_initialization" });
          return;
        }
        setHandTrackingState("loading_cpu");
        onStudyEvent?.("hand_tracking_cpu_fallback_started", { reason: "gpu_initialization" });
        try {
          handLandmarker = await getHandLandmarkerWithTimeout("CPU");
          onStudyEvent?.("hand_tracking_cpu_fallback", { reason: "gpu_initialization" });
        } catch (cpuError) {
          console.error("Hand tracking initialization failed.", cpuError);
          setHandTrackingState("failed");
          onStudyEvent?.("hand_tracking_failed", { stage: "cpu_initialization_after_gpu" });
          return;
        }
      }
      if (cameraAttemptRef.current !== cameraAttempt) return;
      setHandTrackingState(handLandmarker.delegate === "CPU" ? "cpu" : "gpu");
      tracksRef.current = cloneGestureTracks(gestureTracks);
      const hasExistingTrack = Boolean(gestureTracks.left?.some((track) => track.length) || gestureTracks.right?.some((track) => track.length));
      recordingStartedAtRef.current = hasExistingTrack ? performance.now() - maxGestureTrackTime(gestureTracks) : null;
      pinchStatesRef.current = {
        left: { pinching: false, pinchFrames: 0, releaseFrames: 0, startedAt: 0 },
        right: { pinching: false, pinchFrames: 0, releaseFrames: 0, startedAt: 0 },
      };
      let consecutiveDetectionErrors = 0;
      let detectedAnyHand = false;
      let cpuFallbackPending = false;
      let cpuFallbackFailed = false;
      let runtimeFailureReported = false;
      let lastDetectionAt = 0;
      let firstHandReported = false;
      const gpuDetectionStartedAt = performance.now();
      const switchToCpu = (reason: "runtime_error" | "no_hand_detected") => {
        if (cameraAttemptRef.current !== cameraAttempt || handLandmarker.delegate === "CPU" || cpuFallbackPending || cpuFallbackFailed) return;
        cpuFallbackPending = true;
        setHandTrackingState("switching");
        onStudyEvent?.("hand_tracking_cpu_fallback_started", { reason });
        void getHandLandmarkerWithTimeout("CPU")
          .then((cpuHandLandmarker) => {
            if (cameraAttemptRef.current !== cameraAttempt) return;
            handLandmarker = cpuHandLandmarker;
            consecutiveDetectionErrors = 0;
            runtimeFailureReported = false;
            setHandTrackingState("cpu");
            onStudyEvent?.("hand_tracking_cpu_fallback", { reason });
          })
          .catch((error) => {
            if (cameraAttemptRef.current !== cameraAttempt) return;
            console.error("CPU hand tracking fallback failed.", error);
            cpuFallbackFailed = true;
            setHandTrackingState("failed");
            onStudyEvent?.("hand_tracking_failed", { stage: "cpu_fallback", reason });
          })
          .finally(() => {
            cpuFallbackPending = false;
          });
      };
      const trackFrame = () => {
        if (cameraAttemptRef.current !== cameraAttempt) return;
        const video = videoRef.current;
        const canvas = canvasRef.current;
        const context = canvas?.getContext("2d");
        if (!video || !canvas || !context || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
          if (context && canvas) context.clearRect(0, 0, canvas.width, canvas.height);
          if (hadTrackedHandsRef.current) {
            hadTrackedHandsRef.current = false;
            onTrackedHandsChange([]);
          }
          frameRef.current = window.requestAnimationFrame(trackFrame);
          return;
        }
        const detectionNow = performance.now();
        const detectionInterval = handLandmarker.delegate === "CPU"
          ? mobileRuntime ? MOBILE_CPU_HAND_DETECTION_INTERVAL_MS : CPU_HAND_DETECTION_INTERVAL_MS
          : GPU_HAND_DETECTION_INTERVAL_MS;
        if (detectionNow - lastDetectionAt < detectionInterval) {
          frameRef.current = window.requestAnimationFrame(trackFrame);
          return;
        }
        lastDetectionAt = detectionNow;
        let result: HandLandmarkerResult | null = null;
        try {
          result = handLandmarker.detector.detectForVideo(video, detectionNow);
          consecutiveDetectionErrors = 0;
        } catch {
          result = null;
          consecutiveDetectionErrors += 1;
          if (handLandmarker.delegate === "GPU" && consecutiveDetectionErrors >= 3) {
            switchToCpu("runtime_error");
          } else if (handLandmarker.delegate === "CPU" && consecutiveDetectionErrors >= 3 && !runtimeFailureReported) {
            runtimeFailureReported = true;
            setHandTrackingState("failed");
            onStudyEvent?.("hand_tracking_failed", { stage: "cpu_runtime" });
          }
        }
        const hands = result?.landmarks ?? [];
        if (hands.length) {
          detectedAnyHand = true;
          if (!firstHandReported) {
            firstHandReported = true;
            onStudyEvent?.("hand_tracking_first_detection", {
              delegate: handLandmarker.delegate,
              startupMs: Math.round(performance.now() - cameraStartedAt),
            });
          }
        } else if (
          handLandmarker.delegate === "GPU"
          && !detectedAnyHand
          && performance.now() - gpuDetectionStartedAt >= 6000
        ) {
          switchToCpu("no_hand_detected");
        }
        const currentTrackingMode = trackingModeRef.current;
        const detectedHands = hands.flatMap((hand, handIndex) => {
          const handedness = result?.handednesses?.[handIndex]?.[0]?.categoryName?.toLowerCase();
          if (handedness !== "left" && handedness !== "right") return [];
          const side = handedness as HandSide;
          return [{ side, landmarks: hand }];
        });
        const uniqueHands = (["left", "right"] as HandSide[]).flatMap((side) => {
          const best = detectedHands
            .filter((hand) => hand.side === side)
            .sort((a, b) => handLandmarkArea(b.landmarks) - handLandmarkArea(a.landmarks))[0];
          return best ? [best] : [];
        });
        const trackedHands = controlTargetRef.current === "semantic"
          ? uniqueHands.slice().sort((a, b) => handLandmarkArea(b.landmarks) - handLandmarkArea(a.landmarks)).slice(0, 1)
          : uniqueHands.filter(({ side }) => currentTrackingMode === "both" || side === currentTrackingMode);
        drawHandSkeleton(context, trackedHands.map((hand) => hand.landmarks), canvas.width, canvas.height);
        if (trackedHands.length) {
          hadTrackedHandsRef.current = true;
          onTrackedHandsChange(trackedHands);
        } else if (hadTrackedHandsRef.current) {
          hadTrackedHandsRef.current = false;
          onTrackedHandsChange([]);
        }
        if (controlTargetRef.current === "semantic") {
          const candidate = trackedHands
            .map(({ side, landmarks }) => classifySemanticGesture(landmarks, side))
            .filter((value): value is Exclude<SemanticGestureObservation, null> => Boolean(value))
            .sort((a, b) => b.confidence - a.confidence)[0] ?? null;
          const stabilizer = semanticGestureRef.current;
          if (!candidate) {
            stabilizer.missingFrames += 1;
            if (stabilizer.missingFrames >= 4 && stabilizer.value) {
              semanticGestureRef.current = { candidate: null, candidateSide: null, frames: 0, missingFrames: 0, value: null };
              onSemanticGestureChange(null);
            }
          } else {
            stabilizer.missingFrames = 0;
            if (stabilizer.candidate === candidate.id && stabilizer.candidateSide === candidate.side) {
              stabilizer.frames += 1;
            }
            else {
              stabilizer.candidate = candidate.id;
              stabilizer.candidateSide = candidate.side;
              stabilizer.frames = 1;
            }
            if (stabilizer.frames >= 3) {
              const intensity = stabilizer.value?.id === candidate.id && stabilizer.value.side === candidate.side
                ? Math.round(stabilizer.value.intensity * 0.65 + candidate.intensity * 0.35)
                : candidate.intensity;
              const next = { ...candidate, intensity };
              const changed = !stabilizer.value
                || stabilizer.value.id !== next.id
                || stabilizer.value.side !== next.side
                || Math.abs(stabilizer.value.intensity - next.intensity) >= 1;
              stabilizer.value = next;
              if (changed) onSemanticGestureChange(next);
            }
          }
        } else if (semanticGestureRef.current.value) {
          semanticGestureRef.current = { candidate: null, candidateSide: null, frames: 0, missingFrames: 0, value: null };
          onSemanticGestureChange(null);
        }
        let tracksChanged = false;
        const activePinches: Array<{ side: HandSide; point: { x: number; y: number } }> = [];
        const seenHands = new Set<HandSide>();
        trackedHands.forEach(({ side, landmarks: hand }) => {
          seenHands.add(side);
          const indexTip = hand?.[8];
          const thumbTip = hand?.[4];
          if (indexTip && thumbTip) {
            const pinchDistance = Math.hypot(indexTip.x - thumbTip.x, indexTip.y - thumbTip.y);
            const isPinching = pinchDistance < 0.065;
            const pinchState = pinchStatesRef.current[side];
            const wasPinching = pinchState.pinching;
            if (isPinching && controlTargetRef.current === "object" && recordingStartedAtRef.current === null) recordingStartedAtRef.current = performance.now();
            const screenPoint = {
              x: Math.min(1, Math.max(0, 1 - indexTip.x)),
              y: Math.min(1, Math.max(0, indexTip.y)),
            };
            const basePoint = controlTargetRef.current === "object"
              ? mapScreenPointToCameraBase(screenPoint, cameraMotionRef.current)
              : screenPoint;
            const nextPoint: GesturePoint = {
              ...basePoint,
              t: Math.max(0, Math.round(performance.now() - (recordingStartedAtRef.current ?? performance.now()))),
            };

            if (isPinching) {
              pinchState.pinchFrames += 1;
              pinchState.releaseFrames = 0;
              if (!pinchState.pinching && pinchState.pinchFrames >= 2) {
                pinchState.pinching = true;
              }
              const justStarted = !wasPinching && pinchState.pinching;
              if (pinchState.pinching) {
                activePinches.push({ side, point: screenPoint });
              }
              if (controlTargetRef.current === "object" && justStarted) {
                tracksRef.current = { ...tracksRef.current, [side]: [...(tracksRef.current[side] ?? []), [nextPoint]] };
                tracksChanged = true;
              } else if (controlTargetRef.current === "object" && pinchState.pinching) {
                const currentSegments = tracksRef.current[side] ?? [];
                const currentTrack = currentSegments[currentSegments.length - 1] ?? [];
                const previous = currentTrack[currentTrack.length - 1];
                const movedEnough = !previous || Math.hypot(nextPoint.x - previous.x, nextPoint.y - previous.y) >= 0.008;
                const waitedEnough = !previous || nextPoint.t - previous.t >= 90;
                if (movedEnough || waitedEnough) {
                  const nextSegments = currentSegments.length
                    ? [...currentSegments.slice(0, -1), [...currentTrack, nextPoint].slice(-180)]
                    : [[nextPoint]];
                  tracksRef.current = { ...tracksRef.current, [side]: nextSegments };
                  tracksChanged = true;
                }
              }
            } else {
              pinchState.pinchFrames = 0;
              pinchState.releaseFrames += 1;
              if (pinchState.releaseFrames >= 2) pinchState.pinching = false;
            }
          }
        });
        (["left", "right"] as HandSide[]).forEach((side) => {
          if (seenHands.has(side)) return;
          const pinchState = pinchStatesRef.current[side];
          pinchState.pinchFrames = 0;
          pinchState.releaseFrames += 1;
          if (pinchState.releaseFrames >= 2) pinchState.pinching = false;
        });
        if (controlTargetRef.current === "camera") {
          const commitCameraMotion = (next: CameraMotionData) => {
            const current = cameraMotionRef.current;
            const unchanged = current.enabled === next.enabled
              && current.panX === next.panX
              && current.panY === next.panY
              && current.zoom === next.zoom
              && current.roll === next.roll
              && current.strength === next.strength
              && current.easing === next.easing;
            if (unchanged) return;
            cameraMotionRef.current = next;
            onCameraMotionChange(next);
          };
          if (activePinches.length >= 2) {
            const [first, second] = activePinches;
            const center = {
              x: (first.point.x + second.point.x) / 2,
              y: (first.point.y + second.point.y) / 2,
            };
            const distance = Math.max(0.001, Math.hypot(second.point.x - first.point.x, second.point.y - first.point.y));
            const angle = Math.atan2(second.point.y - first.point.y, second.point.x - first.point.x) * 180 / Math.PI;
            const anchor = cameraGestureAnchorRef.current;
            if (!anchor || anchor.kind !== "dual") {
              cameraGestureAnchorRef.current = {
                kind: "dual",
                center,
                distance,
                angle,
                initial: { ...cameraMotionRef.current },
              };
            } else {
              const current = cameraMotionRef.current;
              const centerDeltaX = applyGestureDeadZone(center.x - anchor.center.x, 0.022);
              const centerDeltaY = applyGestureDeadZone(center.y - anchor.center.y, 0.022);
              const distanceDelta = applyGestureDeadZone(distance / anchor.distance - 1, 0.035);
              const angleDelta = applyGestureDeadZone(normalizeAngleDelta(angle - anchor.angle), 2.25);
              const targetPanX = clampNumber(anchor.initial.panX + centerDeltaX * 90, -80, 80);
              const targetPanY = clampNumber(anchor.initial.panY + centerDeltaY * 90, -80, 80);
              const targetZoom = clampNumber(anchor.initial.zoom * (1 + distanceDelta * 0.55), 0.9, 1.15);
              const targetRoll = clampNumber(anchor.initial.roll + angleDelta * 0.45, -8, 8);
              commitCameraMotion({
                ...current,
                enabled: true,
                panX: Math.round(smoothGestureValue(current.panX, targetPanX, 0.18, 2)),
                panY: Math.round(smoothGestureValue(current.panY, targetPanY, 0.18, 2)),
                zoom: Number(smoothGestureValue(current.zoom, targetZoom, 0.16, 0.006).toFixed(3)),
                roll: Number(smoothGestureValue(current.roll, targetRoll, 0.16, 0.25).toFixed(1)),
              });
            }
          } else if (activePinches.length === 1) {
            const pinch = activePinches[0];
            const anchor = cameraGestureAnchorRef.current;
            if (!anchor || anchor.kind !== "single" || anchor.side !== pinch.side) {
              cameraGestureAnchorRef.current = {
                kind: "single",
                side: pinch.side,
                center: pinch.point,
                initial: { ...cameraMotionRef.current },
              };
            } else {
              commitCameraMotion({
                ...anchor.initial,
                enabled: true,
                panX: Math.round(clampNumber(anchor.initial.panX + (pinch.point.x - anchor.center.x) * 160, -80, 80)),
                panY: Math.round(clampNumber(anchor.initial.panY + (pinch.point.y - anchor.center.y) * 160, -80, 80)),
              });
            }
          } else {
            cameraGestureAnchorRef.current = null;
          }
        } else {
          cameraGestureAnchorRef.current = null;
        }
        if (tracksChanged) {
          onGestureTracksChange({ ...tracksRef.current });
        }
        frameRef.current = window.requestAnimationFrame(trackFrame);
      };
      trackFrame();
    } catch {
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      if (videoRef.current) videoRef.current.srcObject = null;
      setCameraState("denied");
      setHandTrackingState("idle");
      onStudyEvent?.("camera_denied");
    }
  };
  const retryHandTracking = () => {
    disableCamera();
    window.setTimeout(() => {
      void enableCamera();
    }, 0);
  };
  return <aside className="live-camera">
    <div className="live-camera-title"><strong>LIVE CAMERA</strong><span>⌗</span></div>
    <div className="camera-body">
      <video ref={videoRef} muted autoPlay playsInline />
      <canvas ref={canvasRef} className="hand-tracking-canvas" width="320" height="240" />
      {cameraState === "active" && handTrackingState !== "gpu" && handTrackingState !== "idle" && <div className={`camera-tracking-status ${handTrackingState === "failed" ? "error" : ""}`}>
        <span>{handTrackingState === "loading_gpu" ? "Starting GPU hand tracking…"
          : handTrackingState === "loading_cpu" ? "Starting CPU compatibility mode…"
            : handTrackingState === "switching" ? "Switching to CPU…"
              : handTrackingState === "cpu" ? "CPU compatibility mode"
                : embeddedMobileBrowser ? "Open in Chrome or Safari for hand tracking" : "Hand tracking unavailable"}</span>
        {handTrackingState === "failed" && <button type="button" onClick={retryHandTracking}>Retry tracking</button>}
      </div>}
      {cameraState !== "active" && <div className="camera-placeholder"><div className="camera-symbol"><Icon name="camera" /></div><button onClick={enableCamera} disabled={cameraState === "requesting"}>{cameraState === "requesting" ? "Requesting…" : cameraState === "denied" ? "Retry Camera" : "Enable Camera"}</button>{(cameraState === "denied" || embeddedMobileBrowser) && <small>{embeddedMobileBrowser ? "For reliable hand tracking, open this link in Chrome or Safari." : "Camera access is required for motion input."}</small>}</div>}
      {cameraState === "active" ? <button className="camera-off-chip" type="button" onClick={disableCamera} aria-label="Turn off camera">×</button> : <span className="joint-chip">{controlTarget === "camera" ? "✦ Camera" : `✦ ${trackingMode === "both" ? "Both hands" : `${trackingMode[0].toUpperCase()}${trackingMode.slice(1)} hand`}`}</span>}
    </div>
  </aside>;
}

function TrajectoryPreview({
  controlTarget,
  gestureTracks,
  cameraMotion,
  semanticGesture,
}: {
  controlTarget: MotionControlTarget;
  gestureTracks: GestureTracks;
  cameraMotion: CameraMotionData;
  semanticGesture: SemanticGestureObservation;
}) {
  const hasLivePath = Boolean(gestureTracks.left?.some((track) => track.length) || gestureTracks.right?.some((track) => track.length));
  return <aside className="trajectory-preview">
    <div className="trajectory-title"><strong>{controlTarget === "camera" ? "CAMERA PREVIEW" : controlTarget === "semantic" ? "GESTURE PREVIEW" : "TRAJECTORY PREVIEW"}</strong><span>{controlTarget === "camera" ? cameraMotion.enabled ? "LIVE" : "READY" : controlTarget === "semantic" ? semanticGesture ? "LIVE" : "READY" : hasLivePath ? "LIVE" : "READY"}</span></div>
    {controlTarget === "camera" ? <div className="camera-motion-preview">
      <div
        className="camera-motion-frame"
        style={{
          transform: `translate(${cameraMotion.panX * 0.22}px, ${cameraMotion.panY * 0.22}px) rotate(${cameraMotion.roll}deg) scale(${cameraMotion.zoom})`,
        }}
      >
        <span />
      </div>
      <small>{cameraMotion.panX > 0 ? "+" : ""}{cameraMotion.panX}px · {cameraMotion.panY > 0 ? "+" : ""}{cameraMotion.panY}px · {cameraMotion.zoom.toFixed(2)}× · {cameraMotion.roll > 0 ? "+" : ""}{cameraMotion.roll.toFixed(1)}°</small>
    </div> : controlTarget === "semantic" ? <div className="semantic-live-preview">
      <strong>{semanticGesture ? SEMANTIC_GESTURE_LABELS[semanticGesture.id] : "Waiting for a gesture"}</strong>
      <output>{semanticGesture ? `${semanticGesture.intensity}%` : "0%"}</output>
      <div className="semantic-strength-meter"><span style={{ width: `${semanticGesture?.intensity ?? 0}%` }} /></div>
      <small>{semanticGesture ? `Gesture strength ${semanticGesture.intensity}%` : "Show an open palm, pinch, or fist to set the strength."}</small>
    </div> : <div className="trajectory-canvas">
        <svg viewBox="0 0 180 120" aria-label="Input and mapped motion trajectory">
          <path className="trajectory-grid" d="M20 15V105M60 15V105M100 15V105M140 15V105M20 25H160M20 65H160M20 105H160" />
          {gestureTracks.left?.map((track, index) => {
            const path = gesturePointsToPath(track, 180, 120);
            return path ? <path key={`left-${index}`} className="trajectory-left" d={path} /> : null;
          })}
          {gestureTracks.right?.map((track, index) => {
            const path = gesturePointsToPath(track, 180, 120);
            return path ? <path key={`right-${index}`} className="trajectory-right" d={path} /> : null;
          })}
        </svg>
        <div className="trajectory-legend"><span>Left</span><span>Right</span></div>
      </div>}
  </aside>;
}

function SemanticGestureControls({
  observation,
  confirmedObservation,
  onConfirm,
}: {
  observation: SemanticGestureObservation;
  confirmedObservation: SemanticGestureObservation;
  onConfirm: () => void;
}) {
  return <section className="semantic-gesture-controls">
    <h2><span>3</span> GESTURE SEMANTICS</h2>
    <div className="semantic-gesture-cards">
      {(Object.keys(SEMANTIC_GESTURE_LABELS) as SemanticGestureId[]).map((id) => {
        const intensity = observation?.id === id ? observation.intensity : 0;
        return <article className={`semantic-gesture-card${observation?.id === id ? " active" : ""}${confirmedObservation?.id === id ? " confirmed" : ""}`} key={id}>
        <div className="semantic-gesture-card-heading"><strong>{SEMANTIC_GESTURE_LABELS[id]}</strong><output>{observation?.id === id ? `${observation.intensity}%` : "0%"}</output></div>
        <p>{SEMANTIC_GESTURE_DESCRIPTIONS[id]}</p>
        <div className="semantic-strength-meter" aria-label={`${SEMANTIC_GESTURE_LABELS[id]} strength ${intensity}%`}>
          <span style={{ width: `${intensity}%` }} />
        </div>
      </article>;
      })}
    </div>
    <div className={`semantic-confirmation${confirmedObservation ? " confirmed" : ""}`}>
      <div>
        <strong>{confirmedObservation ? `Confirmed: ${SEMANTIC_GESTURE_LABELS[confirmedObservation.id]}` : observation ? `${SEMANTIC_GESTURE_LABELS[observation.id]} ready` : "No gesture ready"}</strong>
        <span>{confirmedObservation ? `${confirmedObservation.intensity}% locked` : observation ? `${observation.intensity}% detected` : "Show one gesture to the camera."}</span>
      </div>
      <button className="primary" type="button" disabled={!observation} onClick={onConfirm}>{confirmedObservation ? "Update Confirmation" : "Confirm Gesture"}</button>
    </div>
    <p className="semantic-gesture-hint">Only the confirmed gesture and strength are used for the next generation.</p>
  </section>;
}

function CameraMotionControls({
  value,
  onChange,
}: {
  value: CameraMotionData;
  onChange: (value: CameraMotionData) => void;
}) {
  const update = (patch: Partial<CameraMotionData>) => onChange({ ...value, enabled: true, ...patch });
  const controls: Array<{ key: "panX" | "panY" | "zoom" | "roll" | "strength"; label: string; min: number; max: number; step: number; suffix: string }> = [
    { key: "panX", label: "Horizontal", min: -80, max: 80, step: 1, suffix: "px" },
    { key: "panY", label: "Vertical", min: -80, max: 80, step: 1, suffix: "px" },
    { key: "zoom", label: "Zoom", min: 0.9, max: 1.15, step: 0.01, suffix: "×" },
    { key: "roll", label: "Roll", min: -8, max: 8, step: 0.5, suffix: "°" },
    { key: "strength", label: "Strength", min: 0, max: 1, step: 0.05, suffix: "" },
  ];
  return <div className="camera-motion-controls">
    <div className="camera-control-heading">
      <label><input type="checkbox" checked={value.enabled} onChange={(event) => onChange({ ...value, enabled: event.target.checked })} /> Apply camera motion</label>
      <button type="button" onClick={() => onChange({ ...DEFAULT_CAMERA_MOTION })}>Reset</button>
    </div>
    {controls.map((control) => <label className="camera-control-row" key={control.key}>
      <span>{control.label}</span>
      <input
        aria-label={`Camera ${control.label}`}
        type="range"
        min={control.min}
        max={control.max}
        step={control.step}
        value={value[control.key]}
        onChange={(event) => update({ [control.key]: Number(event.target.value) })}
      />
      <output>{control.key === "zoom" || control.key === "roll" || control.key === "strength" ? value[control.key].toFixed(control.key === "zoom" ? 2 : 1) : value[control.key]}{control.suffix}</output>
    </label>)}
    <label className="camera-easing-row">
      <span>Easing</span>
      <select aria-label="Camera easing" value={value.easing} onChange={(event) => update({ easing: Number(event.target.value) as CameraMotionData["easing"] })}>
        <option value={0}>Linear</option>
        <option value={1}>Ease in</option>
        <option value={2}>Ease out</option>
        <option value={3}>Smooth</option>
        <option value={4}>Sine</option>
      </select>
    </label>
    <p className="camera-gesture-hint">Pinch with one hand to move. Pinch with both hands, then spread or rotate to zoom and roll.</p>
  </div>;
}

function ReferencePathPreview({
  referencePreviewUrl,
  gestureTracks,
  motionMapUrl,
  title = "MOTION MAP",
  step = 4,
  showTracks = true,
  semanticHand,
}: {
  referencePreviewUrl?: string;
  gestureTracks: GestureTracks;
  motionMapUrl?: string;
  title?: string;
  step?: number;
  showTracks?: boolean;
  semanticHand?: TrackedHand | null;
}) {
  return <section className="reference-path-panel">
    <h2><span>{step}</span> {title}</h2>
    <div className="reference-path-canvas">
      {motionMapUrl ? <video className="reference-path-video" src={motionMapUrl} muted autoPlay loop playsInline preload="metadata" /> : <>
        {referencePreviewUrl ? <img src={referencePreviewUrl} alt="Reference with trajectory overlay" /> : <div className="reference-path-empty"><Icon name="camera" /></div>}
        {showTracks && <svg className="reference-path-overlay" viewBox={`0 0 ${STAGE_VIEWBOX_WIDTH} ${STAGE_VIEWBOX_HEIGHT}`} aria-hidden="true">
          {gestureTracks.left?.map((track, index) => {
            const path = gesturePointsToPath(track);
            return path ? <path key={`left-${index}`} className="left-hand-path" d={path} /> : null;
          })}
          {gestureTracks.right?.map((track, index) => {
            const path = gesturePointsToPath(track);
            return path ? <path key={`right-${index}`} className="right-hand-path" d={path} /> : null;
          })}
          {gestureTracks.left?.map((track, index) => track.length >= 2 ? <g key={`left-nodes-${index}`}><circle className="left-hand-node" cx={track[0].x * STAGE_VIEWBOX_WIDTH} cy={track[0].y * STAGE_VIEWBOX_HEIGHT} r="8" /><circle className="left-hand-node" cx={track[track.length - 1].x * STAGE_VIEWBOX_WIDTH} cy={track[track.length - 1].y * STAGE_VIEWBOX_HEIGHT} r="8" /></g> : null)}
          {gestureTracks.right?.map((track, index) => track.length >= 2 ? <g key={`right-nodes-${index}`}><circle className="right-hand-node" cx={track[0].x * STAGE_VIEWBOX_WIDTH} cy={track[0].y * STAGE_VIEWBOX_HEIGHT} r="8" /><circle className="right-hand-node" cx={track[track.length - 1].x * STAGE_VIEWBOX_WIDTH} cy={track[track.length - 1].y * STAGE_VIEWBOX_HEIGHT} r="8" /></g> : null)}
        </svg>}
        {semanticHand && <svg className="semantic-hand-overlay" viewBox={`0 0 ${STAGE_VIEWBOX_WIDTH} ${STAGE_VIEWBOX_HEIGHT}`} aria-label="Last detected hand frozen over the reference image">
          <g className={`semantic-frozen-hand ${semanticHand.side}-hand-skeleton`}>
            <polygon points={[0, 5, 9, 13, 17].map((index) => {
              const point = semanticHand.landmarks[index];
              return point ? `${(1 - point.x) * STAGE_VIEWBOX_WIDTH},${point.y * STAGE_VIEWBOX_HEIGHT}` : "";
            }).filter(Boolean).join(" ")} />
            {handConnections.map(([fromIndex, toIndex]) => {
              const from = semanticHand.landmarks[fromIndex];
              const to = semanticHand.landmarks[toIndex];
              return from && to ? <line key={`${fromIndex}-${toIndex}`} x1={(1 - from.x) * STAGE_VIEWBOX_WIDTH} y1={from.y * STAGE_VIEWBOX_HEIGHT} x2={(1 - to.x) * STAGE_VIEWBOX_WIDTH} y2={to.y * STAGE_VIEWBOX_HEIGHT} /> : null;
            })}
            {semanticHand.landmarks.map((point, index) => <circle key={index} cx={(1 - point.x) * STAGE_VIEWBOX_WIDTH} cy={point.y * STAGE_VIEWBOX_HEIGHT} r={index === 0 ? 6 : index === 4 || index === 8 ? 5 : 3.8} />)}
          </g>
        </svg>}
      </>}
    </div>
  </section>;
}

function ParticipantCachedVideo({ src, poster, controls = false, autoPlay = false, muted = true, loop = false, className }: {
  src: string;
  poster?: string | null;
  controls?: boolean;
  autoPlay?: boolean;
  muted?: boolean;
  loop?: boolean;
  className?: string;
}) {
  const [playbackUrl, setPlaybackUrl] = useState(src);
  useEffect(() => {
    let current = true;
    setPlaybackUrl(src);
    void participantCachedMediaUrl(src).then((cachedUrl) => {
      if (current) setPlaybackUrl(cachedUrl);
    });
    return () => { current = false; };
  }, [src]);
  return <video className={className} src={playbackUrl} poster={poster || undefined} controls={controls} autoPlay={autoPlay} muted={muted} loop={loop} playsInline preload={controls ? "auto" : "metadata"} />;
}

function VersionPreview({ version }: { version: MotionVersion }) {
  const { previewUrl, imageOutput, isMotionMapPreview } = getVersionPreviewMedia(version);
  const showOutput = isDisplayableOutput(previewUrl);
  return <div className="version-preview" aria-label={`${version.title} preview`}>
    {showOutput && (imageOutput
      ? <img src={previewUrl} alt={`${version.title} preview`} />
      : <ParticipantCachedVideo src={previewUrl} poster={version.posterUrl} autoPlay loop />)}
    <span>{isMotionMapPreview ? "Motion map" : sourceTypeLabel(version.sourceType)}</span>
    {!showOutput && <div className="version-empty-preview" />}
  </div>;
}

function VersionPreviewDialog({
  version,
  onClose,
}: {
  version: MotionVersion;
  onClose: () => void;
}) {
  const imageOutput = version.outputType.match(/image|gif|png|jpe?g|webp/i);
  const showOutput = isDisplayableOutput(version.outputUrl);
  return <div className="version-preview-backdrop" role="dialog" aria-modal="true" aria-labelledby="version-preview-title">
    <div className="version-preview-dialog">
      <div className="version-preview-dialog-heading">
        <div><h2 id="version-preview-title">{version.title}</h2><p>{sourceTypeLabel(version.sourceType)}</p></div>
        <button className="version-preview-dialog-close" type="button" aria-label="Close preview" onClick={onClose}>Close</button>
      </div>
      <div className="version-preview-player">
        {showOutput ? imageOutput
          ? <img src={version.outputUrl} alt={`${version.title} full preview`} />
          : <ParticipantCachedVideo src={version.outputUrl} poster={version.posterUrl} controls autoPlay />
          : <div className="version-empty-preview" />}
      </div>
    </div>
  </div>;
}

function WorkPreviewDialog({
  work,
  onClose,
  onDownload,
}: {
  work: MotionWork;
  onClose: () => void;
  onDownload: (work: MotionWork) => void;
}) {
  return <div className="version-preview-backdrop" role="dialog" aria-modal="true" aria-labelledby="work-preview-title">
    <div className="version-preview-dialog">
      <div className="version-preview-dialog-heading">
        <div><h2 id="work-preview-title">{work.title}</h2><p>Work · {formatTime(work.duration)}</p></div>
        <div className="version-preview-dialog-actions"><button type="button" onClick={() => onDownload(work)}>Download</button><button className="version-preview-dialog-close" type="button" onClick={onClose}>Close</button></div>
      </div>
      <div className="version-preview-player"><ParticipantCachedVideo src={work.outputUrl} poster={work.posterUrl} controls autoPlay /></div>
    </div>
  </div>;
}

function WorkEditorDialog({
  versions,
  clips,
  title,
  busy,
  error,
  onTitleChange,
  onUpdateClip,
  onMoveClip,
  onRemoveClip,
  onCancel,
  onCreate,
}: {
  versions: MotionVersion[];
  clips: WorkClipInput[];
  title: string;
  busy: boolean;
  error: string;
  onTitleChange: (value: string) => void;
  onUpdateClip: (index: number, key: "start" | "end", value: number) => void;
  onMoveClip: (index: number, direction: -1 | 1) => void;
  onRemoveClip: (versionId: string) => void;
  onCancel: () => void;
  onCreate: () => void;
}) {
  const versionsById = useMemo(() => new Map(versions.map((version) => [version.id, version])), [versions]);
  return <div className="work-editor-backdrop" role="dialog" aria-modal="true" aria-labelledby="work-editor-title">
    <div className="work-editor-dialog">
      <div className="work-editor-heading"><div><h2 id="work-editor-title">Create Work</h2><p>Arrange clips and adjust their duration before combining them into one video.</p></div><button type="button" onClick={onCancel}>Cancel</button></div>
      <label className="work-title-field"><span>Work title</span><input value={title} maxLength={80} onChange={(event) => onTitleChange(event.target.value)} placeholder="Untitled Work" /></label>
      <div className="work-clip-list">
        {clips.map((clip, index) => {
          const version = versionsById.get(clip.versionId);
          const sourceDuration = Math.max(0.1, Number(version?.duration) || clip.end || TOTAL_DURATION);
          return <article className="work-clip-row" key={clip.versionId}>
            <div className="work-clip-order">{index + 1}</div>
            <div className="work-clip-copy"><strong>{version?.title ?? "Unavailable version"}</strong><small>{version ? `${formatTime(clip.start)} – ${formatTime(clip.end)}` : "This version is no longer available"}</small></div>
            <div className="work-clip-time"><label><span>Start</span><input type="number" min="0" max={Math.max(0, sourceDuration - 0.1)} step="0.1" value={clip.start} onChange={(event) => onUpdateClip(index, "start", Number(event.target.value))} /></label><label><span>End</span><input type="number" min="0.1" max={sourceDuration} step="0.1" value={clip.end} onChange={(event) => onUpdateClip(index, "end", Number(event.target.value))} /></label></div>
            <div className="work-clip-actions"><button type="button" aria-label="Move clip earlier" disabled={index === 0} onClick={() => onMoveClip(index, -1)}>↑</button><button type="button" aria-label="Move clip later" disabled={index === clips.length - 1} onClick={() => onMoveClip(index, 1)}>↓</button><button type="button" aria-label="Remove clip" onClick={() => onRemoveClip(clip.versionId)}>Remove</button></div>
          </article>;
        })}
      </div>
      {error && <div className="frame-picker-error">{error}</div>}
      <div className="work-editor-footer"><span>{clips.length} clips</span><div><button type="button" onClick={onCancel}>Cancel</button><button type="button" className="primary" disabled={!clips.length || busy} onClick={onCreate}>{busy ? "Generating…" : "Generate Work"}</button></div></div>
    </div>
  </div>;
}

function MotionFramePicker({
  versions,
  onCancel,
  onConfirm,
}: {
  versions: MotionVersion[];
  onCancel: () => void;
  onConfirm: (input: { file: File; previewUrl?: string; versionId?: string }) => void;
}) {
  const availableVersions = versions.filter((version) => isDisplayableOutput(version.outputUrl) && version.outputType === "video");
  const [selectedVersionId, setSelectedVersionId] = useState(availableVersions[0]?.id ?? "");
  const [frameTime, setFrameTime] = useState(0);
  const [selectedFrameUrl, setSelectedFrameUrl] = useState("");
  const [frameChoices, setFrameChoices] = useState<FrameChoice[]>([]);
  const [uploadedReference, setUploadedReference] = useState<{ file: File; previewUrl: string } | null>(null);
  const [loadingFrames, setLoadingFrames] = useState(false);
  const [frameError, setFrameError] = useState("");
  const [capturing, setCapturing] = useState(false);
  const localFrameUrlsRef = useRef<string[]>([]);
  const selectedVersion = availableVersions.find((version) => version.id === selectedVersionId) ?? availableVersions[0];
  const activeFrameChoice = frameChoices.find((choice) => Math.abs(choice.time - frameTime) < 0.0001) ?? frameChoices[0] ?? null;

  useEffect(() => {
    if (!selectedVersionId && availableVersions[0]) setSelectedVersionId(availableVersions[0].id);
  }, [availableVersions, selectedVersionId]);

  useEffect(() => {
    if (!selectedVersion?.id) return;
    let cancelled = false;
    localFrameUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    localFrameUrlsRef.current = [];
    setLoadingFrames(true);
    setFrameChoices([]);
    setFrameError("");
    setSelectedFrameUrl("");
    setFrameTime(0);
    void (async () => {
      const cachedVideoUrl = await participantCachedMediaUrl(selectedVersion.outputUrl);
      if (PARTICIPANT_MODE && cachedVideoUrl.startsWith("blob:")) {
        return { frames: await extractFrameChoicesFromVideo(cachedVideoUrl, selectedVersion.duration) };
      }
      try {
        return await api.getVersionFrames(selectedVersion.id);
      } catch (apiError) {
        try {
          return { frames: await extractFrameChoicesFromVideo(cachedVideoUrl, selectedVersion.duration) };
        } catch {
          throw apiError;
        }
      }
    })().then((response) => {
      if (cancelled) return;
      localFrameUrlsRef.current = response.frames.filter((frame) => frame.url.startsWith("blob:")).map((frame) => frame.url);
      setFrameChoices(response.frames);
      const firstFrame = response.frames[0];
      if (firstFrame) {
        setFrameTime(firstFrame.time);
        setSelectedFrameUrl(firstFrame.url);
      }
      void (async () => {
        for (const frame of response.frames) {
          try {
            if (!(await isMostlyDarkFrame(frame.url))) {
              if (!cancelled) {
                setFrameTime(frame.time);
                setSelectedFrameUrl(frame.url);
              }
              return;
            }
          } catch {
            if (!cancelled) {
              setFrameTime(frame.time);
              setSelectedFrameUrl(frame.url);
            }
            return;
          }
        }
      })();
    }).catch((error) => {
      if (!cancelled) {
        setFrameChoices([]);
        setFrameError(error instanceof Error ? error.message : "Could not extract frames from this video.");
      }
    }).finally(() => {
      if (!cancelled) setLoadingFrames(false);
    });
    return () => { cancelled = true; };
  }, [selectedVersion?.id]);

  useEffect(() => () => {
    localFrameUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    localFrameUrlsRef.current = [];
  }, []);

  const selectExactFrame = (choice: FrameChoice) => {
    setFrameTime(choice.time);
    setSelectedFrameUrl(choice.url);
  };

  const handleFrameIndexChange = (event: { currentTarget: HTMLInputElement }) => {
    const choice = frameChoices[Number(event.currentTarget.value) - 1];
    if (choice) selectExactFrame(choice);
  };

  const clearUploadedReference = () => {
    setUploadedReference((current) => {
      if (current) URL.revokeObjectURL(current.previewUrl);
      return null;
    });
  };

  const handleReferenceUpload = (file?: File) => {
    if (!file) return;
    const allowedTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
    const maxMb = Number(import.meta.env.VITE_MAX_UPLOAD_SIZE_MB ?? 30);
    if (!allowedTypes.has(file.type)) {
      setFrameError("Reference images must be PNG, JPEG, or WebP.");
      return;
    }
    if (file.size > maxMb * 1024 * 1024) {
      setFrameError(`This image is larger than the ${maxMb} MB upload limit.`);
      return;
    }
    const previewUrl = URL.createObjectURL(file);
    setUploadedReference((current) => {
      if (current) URL.revokeObjectURL(current.previewUrl);
      return { file, previewUrl };
    });
    setFrameError("");
  };

  useEffect(() => () => {
    if (uploadedReference) URL.revokeObjectURL(uploadedReference.previewUrl);
  }, [uploadedReference]);

  const captureFrame = async () => {
    if (!selectedVersion || !activeFrameChoice || !selectedFrameUrl) return;
    setCapturing(true);
    try {
      const response = await fetch(selectedFrameUrl);
      if (!response.ok) throw new Error("Could not load selected frame.");
      const blob = await response.blob();
      const file = new File([blob], `${selectedVersion.id}-frame-${activeFrameChoice.index}.jpg`, { type: blob.type || "image/jpeg" });
      onConfirm({ file, previewUrl: selectedFrameUrl, versionId: selectedVersion.id });
    } catch {
      onCancel();
    } finally {
      setCapturing(false);
    }
  };

  const useSelectedInput = () => {
    if (uploadedReference) {
      onConfirm({ file: uploadedReference.file });
      return;
    }
    void captureFrame();
  };

  const showingUpload = Boolean(uploadedReference);
  const previewUrl = uploadedReference?.previewUrl || selectedFrameUrl;
  const inputLabel = showingUpload ? "Uploaded Reference" : "Selected Frame";
  const inputDetail = showingUpload ? uploadedReference?.file.name || "Reference image" : formatTime(frameTime);

  return <div className="frame-picker-backdrop" role="dialog" aria-modal="true" aria-labelledby="frame-picker-title">
    <div className="frame-picker-modal">
      <div className="frame-picker-heading">
        <h2 id="frame-picker-title">Choose Motion Reference Image</h2>
        <p>Upload an image, or select a generated video frame. The selected image is used by both Motion Edit and Gesture Semantics.</p>
      </div>
      <div className="frame-picker-layout">
        <div className="frame-version-list">
          <label className="motion-reference-upload">
            <input type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => { handleReferenceUpload(event.currentTarget.files?.[0]); event.currentTarget.value = ""; }} />
            <strong>Upload Reference Image</strong>
            <small>PNG, JPEG, or WebP · up to {Number(import.meta.env.VITE_MAX_UPLOAD_SIZE_MB ?? 30)} MB</small>
          </label>
          {uploadedReference && <div className="uploaded-reference-choice active">
            <span>↑</span>
            <strong>{uploadedReference.file.name}</strong>
            <small>Uploaded image</small>
          </div>}
          {availableVersions.length ? <>
            <p className="frame-version-list-label">Generated videos</p>
            {availableVersions.map((version, index) => <button type="button" key={version.id} className={version.id === selectedVersion?.id ? "active" : ""} onClick={() => { clearUploadedReference(); setSelectedVersionId(version.id); setFrameTime(0); }}>
              <span>V{availableVersions.length - index}</span>
              <strong>{version.title}</strong>
              <small>{version.sourceType === "initial" ? "Initial Motion" : version.sourceType === "text_edit" ? "Text Edit" : "Motion Edit"}</small>
            </button>)}
          </> : <p className="frame-version-list-empty">No generated videos yet. You can upload an image instead.</p>}
        </div>
        <div className="frame-picker-main">
          <div className="frame-selected-preview">
            {previewUrl ? <img src={previewUrl} alt={showingUpload ? "Uploaded reference image" : `Selected frame ${formatTime(frameTime)}`} /> : <div className="selected-frame-empty large" />}
            <div className="selected-frame-badge"><strong>{inputLabel}</strong><span>{inputDetail}</span></div>
          </div>
          <div className="selected-frame-summary">
            {previewUrl ? <img src={previewUrl} alt={showingUpload ? "Uploaded reference thumbnail" : `Selected frame ${formatTime(frameTime)}`} /> : <div className="selected-frame-empty" />}
            <div><strong>{showingUpload ? "Uploaded image" : `Frame ${activeFrameChoice?.index ?? 1}`}</strong><span>{inputDetail}</span><small>{showingUpload ? "This image will be uploaded when you generate Motion Edit or Gesture Semantics." : "This exact frame will be sent as the Wan-Move image input."}</small></div>
          </div>
          {!showingUpload && selectedVersion && <label className="frame-time-control">
            <span>{loadingFrames ? "Loading" : formatTime(frameTime)}</span>
            <input type="range" min="1" max={Math.max(1, frameChoices.length)} step="1" value={activeFrameChoice?.index ?? 1} onInput={handleFrameIndexChange} onChange={handleFrameIndexChange} />
          </label>}
          {showingUpload && <button type="button" className="frame-picker-link" onClick={clearUploadedReference}>Use a video frame instead</button>}
          {frameError && <p className="frame-picker-error">{frameError}</p>}
        </div>
      </div>
      <div className="frame-picker-actions">
        <button type="button" onClick={onCancel}>Cancel</button>
        <button type="button" className="primary" disabled={(!uploadedReference && (!selectedVersion || !selectedFrameUrl)) || capturing} onClick={useSelectedInput}>{capturing ? "Capturing..." : showingUpload ? "Use This Image" : "Use This Frame"}</button>
      </div>
    </div>
  </div>;
}

function TextVersionPicker({
  versions,
  selectedVersionId,
  onCancel,
  onConfirm,
}: {
  versions: MotionVersion[];
  selectedVersionId?: string;
  onCancel: () => void;
  onConfirm: (versionId: string) => void;
}) {
  const availableVersions = versions.filter((version) => isDisplayableOutput(version.outputUrl) && version.outputType === "video");
  const [videoDimensions, setVideoDimensions] = useState<Record<string, { width: number; height: number }>>({});
  const dimensionFor = (version: MotionVersion) => {
    if (version.videoWidth && version.videoHeight) return { width: version.videoWidth, height: version.videoHeight };
    return videoDimensions[version.id] ?? null;
  };
  const isCompatibleVersion = (version: MotionVersion) => {
    const dimensions = dimensionFor(version);
    return Boolean(dimensions && dimensions.width * dimensions.height >= SEEDANCE_MIN_REFERENCE_PIXELS);
  };
  const compatibleVersions = availableVersions.filter(isCompatibleVersion);
  const [localSelectedId, setLocalSelectedId] = useState(
    selectedVersionId && compatibleVersions.some((version) => version.id === selectedVersionId)
      ? selectedVersionId
      : compatibleVersions[0]?.id || "",
  );
  const selectedVersion = compatibleVersions.find((version) => version.id === localSelectedId) ?? compatibleVersions[0];

  useEffect(() => {
    let cancelled = false;
    const videos: HTMLVideoElement[] = [];
    availableVersions.forEach((version) => {
      if ((version.videoWidth && version.videoHeight) || videoDimensions[version.id]) return;
      const video = document.createElement("video");
      videos.push(video);
      video.preload = "metadata";
      video.muted = true;
      video.playsInline = true;
      video.onloadedmetadata = () => {
        if (cancelled) return;
        setVideoDimensions((current) => ({
          ...current,
          [version.id]: { width: video.videoWidth || 0, height: video.videoHeight || 0 },
        }));
      };
      video.onerror = () => {
        if (cancelled) return;
        setVideoDimensions((current) => ({ ...current, [version.id]: { width: 0, height: 0 } }));
      };
      video.src = version.outputUrl;
    });
    return () => {
      cancelled = true;
      videos.forEach((video) => {
        video.removeAttribute("src");
        video.load();
      });
    };
  }, [availableVersions, videoDimensions]);

  useEffect(() => {
    if (localSelectedId && compatibleVersions.some((version) => version.id === localSelectedId)) return;
    setLocalSelectedId(compatibleVersions[0]?.id || "");
  }, [compatibleVersions, localSelectedId]);

  return <div className="frame-picker-backdrop" role="dialog" aria-modal="true" aria-labelledby="text-version-picker-title">
    <div className="frame-picker-modal text-version-modal">
      <div className="frame-picker-heading">
        <h2 id="text-version-picker-title">Choose Text Edit Reference Video</h2>
        <p>Select the generated version that should guide the text-based AI edit.</p>
      </div>
      {availableVersions.length ? <>
        <div className="frame-picker-layout">
          <div className="frame-version-list">
            {availableVersions.map((version, index) => {
              const compatible = isCompatibleVersion(version);
              const dimensions = dimensionFor(version);
              const dimensionLabel = dimensions ? `${dimensions.width}x${dimensions.height}` : "Checking size";
              return <button type="button" key={version.id} disabled={!compatible} className={version.id === selectedVersion?.id ? "active" : ""} onClick={() => compatible && setLocalSelectedId(version.id)}>
              <span>V{availableVersions.length - index}</span>
              <strong>{version.title}</strong>
              <small>{version.sourceType === "initial" ? "Initial Motion" : version.sourceType === "text_edit" ? "Text Edit" : "Motion Edit"} · {dimensionLabel}{dimensions && !compatible ? " · Too small" : ""}</small>
            </button>;
            })}
          </div>
          <div className="frame-picker-main">
            <div className="frame-selected-preview">
              {selectedVersion ? <ParticipantCachedVideo src={selectedVersion.outputUrl} poster={selectedVersion.posterUrl} autoPlay loop /> : <div className="selected-frame-empty large" />}
              <div className="selected-frame-badge"><strong>Reference Video</strong><span>{selectedVersion ? selectedVersion.title : "None"}</span></div>
            </div>
            {selectedVersion && <div className="selected-frame-summary">
              <VersionPreview version={selectedVersion} />
              <div><strong>{selectedVersion.title}</strong><span>Use as reference</span><small>This video will be sent to Seedance with your text instruction.</small></div>
            </div>}
          </div>
        </div>
        <div className="frame-picker-actions">
          <button type="button" onClick={onCancel}>Cancel</button>
          <button type="button" className="primary" disabled={!selectedVersion} onClick={() => selectedVersion && onConfirm(selectedVersion.id)}>Use This Video</button>
        </div>
      </> : <div className="frame-picker-empty">
        <p>No generated video version is available yet.</p>
        <button type="button" className="primary" onClick={onCancel}>Close</button>
      </div>}
    </div>
  </div>;
}

function App() {
  const { session, start: startParticipantSession, error: sessionError } = useParticipantSession();
  const createPreviewRef = useRef<HTMLElement | null>(null);
  const textPreviewRef = useRef<HTMLElement | null>(null);
  const motionPreviewRef = useRef<HTMLElement | null>(null);
  const cropEditorRef = useRef<HTMLDivElement | null>(null);
  const cropDragRef = useRef<CropDragState | null>(null);
  const initializedParticipantRef = useRef("");
  const phaseEnteredAtRef = useRef<Record<string, string>>({ [pageFromPath(window.location.pathname)]: new Date().toISOString() });
  const promptInputTimingRef = useRef<Partial<Record<JobMode, InputTimingTracker>>>({});
  const motionInputTimingRef = useRef<{ object: InputTimingTracker; camera: InputTimingTracker }>({
    object: { changeCount: 0 },
    camera: { changeCount: 0 },
  });
  const [page, setPage] = useState<Page>(() => pageFromPath(window.location.pathname));
  const [intent, setIntent] = useState("A sheet of paper is lifted by a sudden gust of wind, swirls in the air, and finally lands on the ground.");
  const [initialDuration, setInitialDuration] = useState(4);
  const [instruction, setInstruction] = useState("Make the paper move slowly at first, then suddenly accelerate upward.");
  const [segment, setSegment] = useState<SelectedSegment | null>(() => {
    try { return JSON.parse(sessionStorage.getItem("motionlab-selected-segment") ?? "null") ?? { start: 2.1, end: 4.8, duration: 2.7 }; }
    catch { return { start: 2.1, end: 4.8, duration: 2.7 }; }
  });
  const [time, setTime] = useState(2.1);
  const [mediaDuration, setMediaDuration] = useState(TOTAL_DURATION);
  const [playing, setPlaying] = useState(false);
  const [showPath, setShowPath] = useState(true);
  const [referenceAssetId, setReferenceAssetId] = useState<string | null>(null);
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [referencePreviewUrl, setReferencePreviewUrl] = useState("");
  const [uploadedFileName, setUploadedFileName] = useState("");
  const [cropDraft, setCropDraft] = useState<ReferenceCropDraft>(null);
  const [motionFramePickerOpen, setMotionFramePickerOpen] = useState(false);
  const [motionReferenceAssetId, setMotionReferenceAssetId] = useState<string | null>(null);
  const [motionReferenceFile, setMotionReferenceFile] = useState<File | null>(null);
  const [motionReferencePreviewUrl, setMotionReferencePreviewUrl] = useState("");
  const [motionReferenceSourceVersionId, setMotionReferenceSourceVersionId] = useState("");
  const [motionInputPendingGeneration, setMotionInputPendingGeneration] = useState(false);
  const [semanticInputPendingGeneration, setSemanticInputPendingGeneration] = useState(false);
  const [uploadingModes, setUploadingModes] = useState<Partial<Record<JobMode, boolean>>>({});
  const [submittingModes, setSubmittingModes] = useState<Partial<Record<JobMode, boolean>>>({});
  const [activeJobIds, setActiveJobIds] = useState<Partial<Record<JobMode, string>>>({});
  const [jobErrors, setJobErrors] = useState<Partial<Record<JobMode, { code: string; message: string }>>>({});
  const [generationToast, setGenerationToast] = useState<{ page: Page; message: string } | null>(null);
  const [toast, setToast] = useState("");
  const [seedanceApiKey, setSeedanceApiKey] = useState(() => localStorage.getItem(SEEDANCE_API_KEY_STORAGE) ?? "");
  const [seedanceModel, setSeedanceModel] = useState(() => localStorage.getItem(SEEDANCE_MODEL_STORAGE) ?? DEFAULT_SEEDANCE_MODEL);
  const [aiWorkflowApiKey, setAiWorkflowApiKey] = useState(() => localStorage.getItem(AI_WORKFLOW_API_KEY_STORAGE) ?? "");
  const [aiWorkflowId, setAiWorkflowId] = useState(() => {
    const storedWorkflowId = localStorage.getItem(AI_WORKFLOW_ID_STORAGE);
    return !storedWorkflowId || storedWorkflowId === LEGACY_RUNNINGHUB_WORKFLOW_ID
      ? DEFAULT_RUNNINGHUB_WORKFLOW_ID
      : storedWorkflowId;
  });
  const [aiWorkflowPrompt, setAiWorkflowPrompt] = useState(() => localStorage.getItem(AI_WORKFLOW_PROMPT_STORAGE) ?? DEFAULT_MOTION_PROMPT);
  const [aiWorkflowNegativePrompt, setAiWorkflowNegativePrompt] = useState(() => localStorage.getItem(AI_WORKFLOW_NEGATIVE_PROMPT_STORAGE) ?? DEFAULT_NEGATIVE_PROMPT);
  const [workflowWidth, setWorkflowWidth] = useState(() => readStoredNumber(AI_WORKFLOW_WIDTH_STORAGE, DEFAULT_WORKFLOW_WIDTH));
  const [workflowHeight, setWorkflowHeight] = useState(() => readStoredNumber(AI_WORKFLOW_HEIGHT_STORAGE, DEFAULT_WORKFLOW_HEIGHT));
  const [workflowFrames, setWorkflowFrames] = useState(() => readStoredNumber(AI_WORKFLOW_FRAMES_STORAGE, DEFAULT_WORKFLOW_FRAMES));
  const [workflowFrameRate, setWorkflowFrameRate] = useState(() => readStoredNumber(AI_WORKFLOW_FRAME_RATE_STORAGE, DEFAULT_WORKFLOW_FRAME_RATE));
  const [showSeedanceApiKey, setShowSeedanceApiKey] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [activeVersion, setActiveVersion] = useState("");
  const [createPreviewVersionId, setCreatePreviewVersionId] = useState("");
  const [textResultVersionId, setTextResultVersionId] = useState("");
  const [motionResultVersionId, setMotionResultVersionId] = useState("");
  const [semanticResultVersionId, setSemanticResultVersionId] = useState("");
  const [versionSegments, setVersionSegments] = useState<Record<string, SelectedSegment>>(() => {
    try { return JSON.parse(sessionStorage.getItem("motionlab-version-segments") ?? "{}") as Record<string, SelectedSegment>; }
    catch { return {}; }
  });
  const [textVersionPickerOpen, setTextVersionPickerOpen] = useState(false);
  const [textVersionPickerDismissed, setTextVersionPickerDismissed] = useState(false);
  const [textReferenceVersionId, setTextReferenceVersionId] = useState("");
  const [trackingMode, setTrackingMode] = useState<HandTrackingMode>("left");
  const [motionControlTarget, setMotionControlTarget] = useState<MotionControlTarget>("object");
  const [semanticGestureObservation, setSemanticGestureObservation] = useState<SemanticGestureObservation>(null);
  const [confirmedSemanticGesture, setConfirmedSemanticGesture] = useState<SemanticGestureObservation>(null);
  const [semanticPrompts, setSemanticPrompts] = useState<SemanticPrompts>(DEFAULT_SEMANTIC_PROMPTS);
  const [drawnGestureTracks, setDrawnGestureTracks] = useState<GestureTracks>({});
  const [cameraMotion, setCameraMotion] = useState<CameraMotionData>({ ...DEFAULT_CAMERA_MOTION });
  const [trackedHands, setTrackedHands] = useState<TrackedHand[]>([]);
  const [lastSemanticHand, setLastSemanticHand] = useState<TrackedHand | null>(null);
  const [confirmedSemanticHand, setConfirmedSemanticHand] = useState<TrackedHand | null>(null);

  const handleTrackedHandsChange = useCallback(
    (hands: TrackedHand[]) => {
      setTrackedHands(hands);
      if (motionControlTarget === "semantic" && hands[0]) {
        setLastSemanticHand({
          side: hands[0].side,
          landmarks: hands[0].landmarks.map((point) => ({ ...point })),
        });
      }
    },
    [motionControlTarget],
  );

  const refreshSemanticPrompts = useCallback(async () => {
    const response = await api.getSemanticPrompts();
    const next: SemanticPrompts = {
      open_palm: response.semanticPrompts.open_palm.trim() || DEFAULT_SEMANTIC_PROMPTS.open_palm,
      pinch: response.semanticPrompts.pinch.trim() || DEFAULT_SEMANTIC_PROMPTS.pinch,
      fist: response.semanticPrompts.fist.trim() || DEFAULT_SEMANTIC_PROMPTS.fist,
    };
    setSemanticPrompts(next);
    return next;
  }, []);

  useEffect(() => {
    if (!session) return;
    void refreshSemanticPrompts().catch(() => undefined);
  }, [refreshSemanticPrompts, session]);

  const markPromptInput = useCallback((mode: JobMode, changed = false) => {
    const timing = promptInputTimingRef.current[mode] ?? { changeCount: 0 };
    const now = new Date().toISOString();
    if (!timing.startedAt) timing.startedAt = now;
    if (changed) {
      timing.lastInputAt = now;
      timing.changeCount += 1;
    }
    promptInputTimingRef.current[mode] = timing;
  }, []);

  const markMotionInput = useCallback((target: "object" | "camera") => {
    const timing = motionInputTimingRef.current[target];
    const now = new Date().toISOString();
    if (!timing.startedAt) timing.startedAt = now;
    timing.lastInputAt = now;
    timing.changeCount += 1;
  }, []);

  const [selectedPath, setSelectedPath] = useState<SelectedPath>(null);
  const [archivedVersions, setArchivedVersions] = useState<MotionVersion[]>([]);
  const [archivedVersionsOpen, setArchivedVersionsOpen] = useState(false);
  const [selectedArchivedVersionIds, setSelectedArchivedVersionIds] = useState<string[]>([]);
  const [archivingVersionIds, setArchivingVersionIds] = useState<string[]>([]);
  const [deletingArchivedVersions, setDeletingArchivedVersions] = useState(false);
  const [previewDialogVersionId, setPreviewDialogVersionId] = useState("");
  const [works, setWorks] = useState<MotionWork[]>([]);
  const [selectedVersionIds, setSelectedVersionIds] = useState<string[]>([]);
  const [workEditorOpen, setWorkEditorOpen] = useState(false);
  const [workTitle, setWorkTitle] = useState("Untitled Work");
  const [workClips, setWorkClips] = useState<WorkClipInput[]>([]);
  const [workBusy, setWorkBusy] = useState(false);
  const [workError, setWorkError] = useState("");
  const [previewDialogWorkId, setPreviewDialogWorkId] = useState("");
  const smoothing = 40;
  const sensitivity = 55;
  const { versions, setVersions, refresh: refreshVersions } = useProjectVersions(session?.project.id);

  const currentVersion = versions.find((version) => version.id === activeVersion);
  const createPreviewVersion = versions.find((version) => version.id === createPreviewVersionId && version.sourceType === "initial") ?? null;
  const textResultVersion = versions.find((version) => version.id === textResultVersionId);
  const motionResultVersion = versions.find((version) => version.id === motionResultVersionId);
  const semanticResultVersion = versions.find((version) => version.id === semanticResultVersionId && version.sourceType === "gesture_semantic") ?? null;
  const previewDialogVersion = versions.find((version) => version.id === previewDialogVersionId) ?? archivedVersions.find((version) => version.id === previewDialogVersionId);
  const previewDialogWork = works.find((work) => work.id === previewDialogWorkId);
  const createPreviewHasOutput = isDisplayableOutput(createPreviewVersion?.outputUrl);
  const textReferenceVersion = versions.find((version) => version.id === textReferenceVersionId && isSeedanceReferenceVideoCompatible(version));
  const textPreviewVersion = textResultVersion ?? textReferenceVersion;
  const textPreviewHasOutput = isDisplayableOutput(textPreviewVersion?.outputUrl);
  const refreshArchivedVersions = useCallback(async () => {
    if (!session?.project.id) return;
    const nextVersions = (await api.getArchivedVersions(session.project.id)).versions;
    setArchivedVersions(nextVersions);
    setSelectedArchivedVersionIds((current) => current.filter((id) => nextVersions.some((version) => version.id === id)));
  }, [session]);
  const refreshWorks = useCallback(async () => {
    if (!session?.project.id) return;
    setWorks((await api.getProjectWorks(session.project.id)).works);
  }, [session?.project.id]);
  const navigate = useCallback((nextPage: Page) => {
    const nextPath = pathForPage(nextPage);
    if (window.location.pathname !== nextPath) window.history.pushState({}, "", nextPath);
    setPlaying(false);
    setTime(0);
    setMediaDuration(TOTAL_DURATION);
    if (nextPage === "text") {
      setTextVersionPickerDismissed(false);
    }
    setPage(nextPage);
  }, [setMediaDuration, setPage, setPlaying, setTextVersionPickerDismissed, setTime]);

  useEffect(() => {
    if (window.location.pathname === "/") window.history.replaceState({}, "", "/create");
    const onPopState = () => {
      setPlaying(false);
      setTime(0);
      setMediaDuration(TOTAL_DURATION);
      const nextPage = pageFromPath(window.location.pathname);
      if (nextPage === "text") {
        setTextVersionPickerDismissed(false);
      }
      setPage(nextPage);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  useEffect(() => { if (segment) sessionStorage.setItem("motionlab-selected-segment", JSON.stringify(segment)); else sessionStorage.removeItem("motionlab-selected-segment"); }, [segment]);
  useEffect(() => { sessionStorage.setItem("motionlab-version-segments", JSON.stringify(versionSegments)); }, [versionSegments]);
  useEffect(() => { void refreshWorks(); }, [refreshWorks]);
  useEffect(() => () => { if (referencePreviewUrl) URL.revokeObjectURL(referencePreviewUrl); }, [referencePreviewUrl]);
  useEffect(() => () => { if (motionReferencePreviewUrl) URL.revokeObjectURL(motionReferencePreviewUrl); }, [motionReferencePreviewUrl]);
  useEffect(() => () => { if (cropDraft?.url) URL.revokeObjectURL(cropDraft.url); }, [cropDraft?.url]);
  useEffect(() => {
    if (page === "motion" && versions.some((version) => isDisplayableOutput(version.outputUrl) && version.outputType === "video") && segment && !motionReferencePreviewUrl) setMotionFramePickerOpen(true);
  }, [motionReferencePreviewUrl, page, segment, versions]);
  useEffect(() => {
    if (page === "text" && versions.some((version) => isDisplayableOutput(version.outputUrl) && version.outputType === "video") && !textVersionPickerDismissed) setTextVersionPickerOpen(true);
  }, [page, textVersionPickerDismissed, versions]);
  useEffect(() => {
    setMediaDuration(TOTAL_DURATION);
  }, [createPreviewVersionId, motionReferencePreviewUrl, motionResultVersionId, semanticResultVersionId, page, textPreviewVersion?.id]);
  useEffect(() => { if (!toast) return undefined; const id = window.setTimeout(() => setToast(""), 2400); return () => window.clearTimeout(id); }, [toast]);
  useEffect(() => { if (!generationToast) return undefined; const id = window.setTimeout(() => setGenerationToast(null), 2400); return () => window.clearTimeout(id); }, [generationToast]);
  useEffect(() => {
    if (!session?.project.id) return;
    phaseEnteredAtRef.current[page] = new Date().toISOString();
    void api.logEvent({
      projectId: session.project.id,
      eventType: "page_view",
      eventData: { page },
    }).catch(() => undefined);
  }, [page, session?.project.id]);
  useEffect(() => {
    if (!session?.project.id || initializedParticipantRef.current === session.participant.code) return;
    initializedParticipantRef.current = session.participant.code;
    const initializedAt = new Date().toISOString();
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    void api.logEvent({
      projectId: session.project.id,
      eventType: "client_initialized",
      eventData: {
        loadId: CLIENT_LOAD_ID,
        openedAt: CLIENT_PAGE_OPENED_AT,
        initializedAt,
        initializationWaitMs: Math.max(0, Date.parse(initializedAt) - Date.parse(CLIENT_PAGE_OPENED_AT)),
        path: window.location.pathname,
        domInteractiveMs: navigation ? Math.round(navigation.domInteractive) : undefined,
        pageLoadMs: navigation ? Math.round(navigation.loadEventEnd || navigation.duration) : undefined,
        platform: (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || "unknown",
        hardwareConcurrency: navigator.hardwareConcurrency || undefined,
      },
    }).catch(() => undefined);
  }, [session?.participant.code, session?.project.id]);
  useEffect(() => { if (page === "works") void refreshArchivedVersions().catch(() => undefined); }, [page, refreshArchivedVersions]);
  useEffect(() => {
    if (page !== "versions" && page !== "works") return undefined;
    const mediaUrls = page === "versions"
      ? versions.flatMap((version) => [version.outputUrl, version.previewUrl, version.motionMapUrl])
      : works.map((work) => work.outputUrl);
    const timer = window.setTimeout(() => { void cacheParticipantMedia(mediaUrls); }, 800);
    return () => window.clearTimeout(timer);
  }, [page, versions, works]);
  useEffect(() => {
    if (workflowWidth * workflowHeight >= 409600) return;
    setWorkflowWidth(DEFAULT_WORKFLOW_WIDTH);
    setWorkflowHeight(DEFAULT_WORKFLOW_HEIGHT);
    localStorage.setItem(AI_WORKFLOW_WIDTH_STORAGE, String(DEFAULT_WORKFLOW_WIDTH));
    localStorage.setItem(AI_WORKFLOW_HEIGHT_STORAGE, String(DEFAULT_WORKFLOW_HEIGHT));
  }, [workflowHeight, workflowWidth]);

  const onJobSettled = useCallback((result: GetJobResponse) => {
    const resultPage = pageForJobMode(result.job.mode);
    if (result.job.status === "SUCCEEDED") {
      if (result.version) {
        void refreshVersions().then(() => setActiveVersion(result.version!.id));
        void cacheParticipantMedia([result.version.outputUrl, result.version.previewUrl, result.version.motionMapUrl]);
        if (result.job.mode === "initial") setCreatePreviewVersionId(result.version.id);
        if (result.job.mode === "text_edit") setTextResultVersionId(result.version.id);
        if (result.job.mode === "motion_edit") setMotionResultVersionId(result.version.id);
        if (result.job.mode === "gesture_semantic") setSemanticResultVersionId(result.version.id);
        const associatedSegment = result.job.mode === "initial"
          ? { start: 0, end: TOTAL_DURATION, duration: TOTAL_DURATION }
          : segment ?? { start: 0, end: TOTAL_DURATION, duration: TOTAL_DURATION };
        setVersionSegments((current) => ({ ...current, [result.version!.id]: associatedSegment }));
      }
      if (result.job.mode === "motion_edit") {
        setMotionInputPendingGeneration(false);
        if (page === resultPage) setGenerationToast({ page: resultPage, message: "Motion generated" });
      } else if (result.job.mode === "gesture_semantic") {
        setSemanticInputPendingGeneration(false);
        setConfirmedSemanticGesture(null);
        setSemanticGestureObservation(null);
        if (page === resultPage) setGenerationToast({ page: resultPage, message: "Gesture semantics generated" });
      }
      else if (page === resultPage) setGenerationToast({ page: resultPage, message: "Generation completed" });
    } else if (result.job.status === "FAILED") {
      if (result.job.mode === "motion_edit") setMotionInputPendingGeneration(false);
      if (result.job.mode === "gesture_semantic") setSemanticInputPendingGeneration(false);
      setJobErrors((current) => ({
        ...current,
        [result.job.mode]: {
          code: result.job.error?.code ?? "GENERATION_FAILED",
          message: result.job.error?.message ?? "Generation failed.",
        },
      }));
    } else if (result.job.status === "CANCELLED" && page === resultPage) {
      if (result.job.mode === "motion_edit") setMotionInputPendingGeneration(false);
      if (result.job.mode === "gesture_semantic") setSemanticInputPendingGeneration(false);
      setGenerationToast({ page: resultPage, message: "Generation cancelled" });
    }
    setActiveJobIds((current) => {
      if (current[result.job.mode] !== result.job.id) return current;
      const next = { ...current };
      delete next[result.job.mode];
      return next;
    });
  }, [page, refreshVersions, segment, setActiveVersion, setConfirmedSemanticGesture, setCreatePreviewVersionId, setGenerationToast, setJobErrors, setMotionInputPendingGeneration, setMotionResultVersionId, setSemanticGestureObservation, setSemanticInputPendingGeneration, setSemanticResultVersionId, setTextResultVersionId, setVersionSegments]);
  const initialJobPolling = useJobPolling(activeJobIds.initial ?? null, { onSettled: onJobSettled });
  const textJobPolling = useJobPolling(activeJobIds.text_edit ?? null, { onSettled: onJobSettled });
  const motionJobPolling = useJobPolling(activeJobIds.motion_edit ?? null, { onSettled: onJobSettled });
  const semanticJobPolling = useJobPolling(activeJobIds.gesture_semantic ?? null, { onSettled: onJobSettled });
  const combinedJobPolling = useJobPolling(activeJobIds.combined_edit ?? null, { onSettled: onJobSettled });
  const pollingByMode: Record<JobMode, typeof initialJobPolling> = {
    initial: initialJobPolling,
    text_edit: textJobPolling,
    motion_edit: motionJobPolling,
    gesture_semantic: semanticJobPolling,
    combined_edit: combinedJobPolling,
  };

  const gestureDraft = useMemo<GestureData>(() => {
    const draftDurationMs = Math.round((segment?.duration ?? TOTAL_DURATION) * 1000);
    const leftTracks = (drawnGestureTracks.left ?? []).filter((track) => track.length >= 2);
    const rightTracks = (drawnGestureTracks.right ?? []).filter((track) => track.length >= 2);
    const draft: GestureData = { durationMs: draftDurationMs, cameraMotion: { ...cameraMotion }, trackingMode };
    if (leftTracks.length) draft.leftHand = { pathPoints: leftTracks[leftTracks.length - 1], pathSegments: leftTracks, speedProfile: [smoothing / 100, sensitivity / 100, 0.6] };
    if (rightTracks.length) draft.rightHand = { pathPoints: rightTracks[rightTracks.length - 1], pathSegments: rightTracks, speedProfile: [smoothing / 100, sensitivity / 100, 0.6] };
    const endTimes = [...leftTracks, ...rightTracks].map((track) => track[track.length - 1]?.t).filter((value): value is number => typeof value === "number");
    if (endTimes.length) draft.durationMs = Math.max(1, draftDurationMs, ...endTimes);
    return draft;
  }, [cameraMotion, drawnGestureTracks, segment?.duration, sensitivity, smoothing, trackingMode]);

  const submitGeneration = async (mode: JobMode) => {
    if (!session) return;
    const latestSemanticPrompts = mode === "gesture_semantic"
      ? await refreshSemanticPrompts().catch(() => semanticPrompts)
      : semanticPrompts;
    const brief = mode === "motion_edit"
      ? aiWorkflowPrompt
      : mode === "gesture_semantic"
        ? confirmedSemanticGesture ? latestSemanticPrompts[confirmedSemanticGesture.id].trim() : ""
        : mode === "text_edit"
          ? ""
          : intent.trim();
    const submittedPrompt = mode === "text_edit" ? instruction.trim() : brief;
    if (!submittedPrompt) { setToast(mode === "gesture_semantic" ? "Confirm the detected gesture and strength first." : mode === "text_edit" ? "Please enter a text edit instruction." : "请先填写动画意图。"); return; }
    if (mode === "initial" && !pendingFile && !referenceAssetId) { setToast("Upload a reference image first."); return; }
    if (mode === "text_edit" && !textReferenceVersion) { setToast("Choose a compatible reference video first."); setTextVersionPickerOpen(true); return; }
    if ((mode === "motion_edit" || mode === "gesture_semantic") && !motionReferenceFile && !motionReferenceAssetId) { setToast("Choose a version frame first."); setMotionFramePickerOpen(true); return; }
    if (mode === "motion_edit" && !gestureDraft.leftHand && !gestureDraft.rightHand && !gestureDraft.cameraMotion?.enabled) { setToast("Draw an object path or add camera motion first."); return; }
    const runningHubWorkflowId = normalizeRunningHubWorkflowId(aiWorkflowId) || DEFAULT_RUNNINGHUB_WORKFLOW_ID;
    const clientSubmittedAt = new Date().toISOString();
    const inputToSubmitMs = (startedAt?: string) => startedAt
      ? Math.max(0, Date.parse(clientSubmittedAt) - Date.parse(startedAt))
      : undefined;
    const promptTiming = promptInputTimingRef.current[mode];
    const promptStartedAt = promptTiming?.startedAt
      || (mode === "initial" ? phaseEnteredAtRef.current.create : mode === "text_edit" ? phaseEnteredAtRef.current.text : undefined);
    const objectTiming = motionInputTimingRef.current.object;
    const cameraTiming = motionInputTimingRef.current.camera;
    const studyTelemetry = {
      pageOpenedAt: CLIENT_PAGE_OPENED_AT,
      phaseEnteredAt: phaseEnteredAtRef.current[page],
      clientSubmittedAt,
      promptStartedAt,
      promptLastInputAt: promptTiming?.lastInputAt,
      promptTypingMs: promptTiming?.startedAt && promptTiming.lastInputAt
        ? Math.max(0, Date.parse(promptTiming.lastInputAt) - Date.parse(promptTiming.startedAt))
        : undefined,
      promptChangeCount: promptTiming?.changeCount,
      promptInputToSubmitMs: inputToSubmitMs(promptStartedAt),
      controlTarget: motionControlTarget,
      objectInput: objectTiming.startedAt ? {
        startedAt: objectTiming.startedAt,
        lastInputAt: objectTiming.lastInputAt,
        inputToSubmitMs: inputToSubmitMs(objectTiming.startedAt),
        changeCount: objectTiming.changeCount,
      } : undefined,
      cameraInput: cameraTiming.startedAt ? {
        startedAt: cameraTiming.startedAt,
        lastInputAt: cameraTiming.lastInputAt,
        inputToSubmitMs: inputToSubmitMs(cameraTiming.startedAt),
        changeCount: cameraTiming.changeCount,
      } : undefined,
    };
    setJobErrors((current) => {
      const next = { ...current };
      delete next[mode];
      return next;
    });
    setSubmittingModes((current) => ({ ...current, [mode]: true }));
    if (mode === "motion_edit") {
      setMotionInputPendingGeneration(true);
      setPlaying(false);
    }
    if (mode === "gesture_semantic") {
      setSemanticInputPendingGeneration(true);
      setSemanticResultVersionId("");
      setPlaying(false);
    }
    const createGenerationJob = async (forceReferenceUpload = false) => {
      const textBaseVersionId = textReferenceVersion?.id;
      const frameBasedMode = mode === "motion_edit" || mode === "gesture_semantic";
      const uploadFile = frameBasedMode ? motionReferenceFile : mode === "initial" ? pendingFile : undefined;
      let assetId = forceReferenceUpload
        ? undefined
        : frameBasedMode
          ? motionReferenceAssetId ?? undefined
          : mode === "initial"
            ? referenceAssetId ?? undefined
            : undefined;
      if (uploadFile && !assetId) {
        setUploadingModes((current) => ({ ...current, [mode]: true }));
        const uploaded = await api.uploadAsset(uploadFile, { projectId: session.project.id, assetType: "reference" });
        assetId = uploaded.asset.id;
        if (frameBasedMode) setMotionReferenceAssetId(assetId);
        else { setReferenceAssetId(assetId); setUploadedFileName(uploaded.asset.originalName); }
      }
      return api.createJob({
        clientRequestId: createClientRequestId(), projectId: session.project.id, mode, brief,
        semanticStrength: mode === "gesture_semantic" ? confirmedSemanticGesture?.intensity : undefined,
        instruction: mode === "initial" || mode === "motion_edit" || mode === "gesture_semantic" ? "" : instruction,
        negativePrompt: mode === "motion_edit" ? aiWorkflowNegativePrompt : undefined,
        referenceAssetId: assetId,
        baseVersionId: mode === "initial" ? null : frameBasedMode ? motionReferenceSourceVersionId || activeVersion || null : textBaseVersionId ?? null,
        study: studyTelemetry,
        gesture: mode === "motion_edit" ? gestureDraft : undefined,
        target: mode === "motion_edit" ? `${motionControlTarget}:${trackingMode}:index_tip:${DEFAULT_TARGET_ID}` : mode === "text_edit" ? DEFAULT_TARGET_ID : undefined,
        settings: {
          seed: Math.floor(Math.random() * 2_147_483_647),
          steps: 20,
          durationSeconds: mode === "initial" ? initialDuration : mode === "gesture_semantic" ? Math.max(4, Math.min(15, Math.round(segment?.duration ?? initialDuration))) : segment?.duration ?? initialDuration,
          width: workflowWidth,
          height: workflowHeight,
          frames: workflowFrames,
          frameRate: workflowFrameRate,
          workflowId: mode === "motion_edit" ? runningHubWorkflowId : undefined,
          seedanceModel: mode === "initial" || mode === "text_edit" || mode === "gesture_semantic" ? seedanceModel : undefined,
        },
      });
    };
    const queueJob = (result: Awaited<ReturnType<typeof createGenerationJob>>) => {
      setActiveJobIds((current) => ({ ...current, [mode]: result.job.id })); setPlaying(false); setTime(segment?.start ?? 0); setGenerationToast({ page: pageForJobMode(mode), message: "Generation queued" });
      delete promptInputTimingRef.current[mode];
      if (mode === "motion_edit") motionInputTimingRef.current = { object: { changeCount: 0 }, camera: { changeCount: 0 } };
    };
    try {
      queueJob(await createGenerationJob());
    } catch (reason) {
      if (reason instanceof ApiRequestError && reason.code === "SESSION_NOT_FOUND") {
        try {
          await api.startSession(session.participant.code);
          queueJob(await createGenerationJob(true));
          setGenerationToast({ page: pageForJobMode(mode), message: "Session restored. Generation queued" });
        } catch (retryReason) {
          setJobErrors((current) => ({
            ...current,
            [mode]: { code: "SUBMIT_FAILED", message: retryReason instanceof Error ? retryReason.message : "Could not submit generation." },
          }));
        }
      } else {
        setJobErrors((current) => ({
          ...current,
          [mode]: { code: "SUBMIT_FAILED", message: reason instanceof Error ? reason.message : "Could not submit generation." },
        }));
      }
    }
    finally {
      setUploadingModes((current) => ({ ...current, [mode]: false }));
      setSubmittingModes((current) => ({ ...current, [mode]: false }));
    }
  };

  const commitReferenceFile = (file: File) => {
    if (referencePreviewUrl) URL.revokeObjectURL(referencePreviewUrl);
    setReferencePreviewUrl(URL.createObjectURL(file));
    setPendingFile(file);
    setReferenceAssetId(null);
    setUploadedFileName(file.name);
    setToast("Reference ready");
  };

  const cropReferenceFileToPreset = (draft: NonNullable<ReferenceCropDraft>) => new Promise<File>((resolve, reject) => {
    const nextWidth = clampWholeNumber(workflowWidth, DEFAULT_WORKFLOW_WIDTH, DEFAULT_WORKFLOW_WIDTH, 2048);
    const nextHeight = heightForPresetWidth(nextWidth);
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = nextWidth;
      canvas.height = nextHeight;
      const context = canvas.getContext("2d");
      if (!context) {
        reject(new Error("Could not crop reference image."));
        return;
      }
      context.drawImage(image, draft.cropX, draft.cropY, draft.cropWidth, draft.cropHeight, 0, 0, nextWidth, nextHeight);
      canvas.toBlob((blob) => {
        if (!blob) {
          reject(new Error("Could not crop reference image."));
          return;
        }
        resolve(new File([blob], croppedFileName(draft.file.name), { type: "image/png" }));
      }, "image/png");
    };
    image.onerror = () => reject(new Error("Could not crop reference image."));
    image.src = draft.url;
  });

  const handleUpload = (file?: File) => {
    if (!file) return;
    const allowedTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
    const maxMb = Number(import.meta.env.VITE_MAX_UPLOAD_SIZE_MB ?? 30);
    if (!allowedTypes.has(file.type)) { setToast("Reference 仅支持 PNG、JPEG 或 WebP 图片。"); return; }
    if (file.size > maxMb * 1024 * 1024) { setToast(`文件超过 ${maxMb} MB 的前端预检查限制。`); return; }
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      const targetRatio = workflowWidth / workflowHeight;
      const sourceRatio = image.naturalWidth / image.naturalHeight;
      if (Math.abs(sourceRatio - targetRatio) <= 0.01) {
        const fullFrameDraft = { file, url, naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight, cropX: 0, cropY: 0, cropWidth: image.naturalWidth, cropHeight: image.naturalHeight };
        void cropReferenceFileToPreset(fullFrameDraft)
          .then(commitReferenceFile)
          .catch((reason) => setToast(reason instanceof Error ? reason.message : "Could not crop reference image."))
          .finally(() => URL.revokeObjectURL(url));
        return;
      }
      const crop = centeredCropForRatio(image.naturalWidth, image.naturalHeight, targetRatio);
      if (cropDraft?.url) URL.revokeObjectURL(cropDraft.url);
      setCropDraft({ file, url, naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight, ...crop });
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      setToast("Could not read reference image.");
    };
    image.src = url;
  };

  const cancelReferenceCrop = () => {
    if (cropDraft?.url) URL.revokeObjectURL(cropDraft.url);
    cropDragRef.current = null;
    setCropDraft(null);
  };

  const applyReferenceCrop = () => {
    if (!cropDraft) return;
    void cropReferenceFileToPreset(cropDraft)
      .then((croppedFile) => {
        commitReferenceFile(croppedFile);
        cancelReferenceCrop();
      })
      .catch((reason) => setToast(reason instanceof Error ? reason.message : "Could not crop reference image."));
  };

  const startCropDrag = (event: React.PointerEvent<HTMLButtonElement | HTMLDivElement>, action: CropDragAction) => {
    if (!cropDraft) return;
    event.preventDefault();
    event.stopPropagation();
    cropDragRef.current = { action, startX: event.clientX, startY: event.clientY, origin: cropDraft };
    cropEditorRef.current?.setPointerCapture(event.pointerId);
  };

  const moveCropDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = cropDragRef.current;
    const editor = cropEditorRef.current;
    if (!drag || !editor) return;
    event.preventDefault();
    const rect = editor.getBoundingClientRect();
    const scaleX = drag.origin.naturalWidth / rect.width;
    const scaleY = drag.origin.naturalHeight / rect.height;
    const deltaX = (event.clientX - drag.startX) * scaleX;
    const deltaY = (event.clientY - drag.startY) * scaleY;
    if (drag.action === "move") {
      setCropDraft(constrainCropToDraft(drag.origin, {
        cropX: drag.origin.cropX + deltaX,
        cropY: drag.origin.cropY + deltaY,
        cropWidth: drag.origin.cropWidth,
        cropHeight: drag.origin.cropHeight,
      }));
      return;
    }
    const pointerX = drag.origin.cropX + (event.clientX - drag.startX) * scaleX + (
      drag.action === "nw" || drag.action === "sw" ? 0 : drag.origin.cropWidth
    );
    const pointerY = drag.origin.cropY + (event.clientY - drag.startY) * scaleY + (
      drag.action === "nw" || drag.action === "ne" ? 0 : drag.origin.cropHeight
    );
    setCropDraft(resizeCropFromCorner(drag.origin, drag.action, pointerX, pointerY, Math.abs(deltaX) >= Math.abs(deltaY)));
  };

  const endCropDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!cropDragRef.current) return;
    cropDragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const updateSegment = (key: "start" | "end", value: number) => {
    const current = segment ?? { start: 0, end: 2.7, duration: 2.7 };
    const maxDuration = Math.max(0.2, mediaDuration || TOTAL_DURATION);
    const nextStart = key === "start" ? Math.max(0, Math.min(value, current.end - 0.2, maxDuration - 0.2)) : Math.max(0, Math.min(current.start, maxDuration - 0.2));
    const nextEnd = key === "end" ? Math.min(maxDuration, Math.max(value, current.start + 0.2)) : Math.min(maxDuration, Math.max(current.end, nextStart + 0.2));
    const next = { start: Number(nextStart.toFixed(2)), end: Number(nextEnd.toFixed(2)), duration: Number((nextEnd - nextStart).toFixed(2)) };
    setSegment(next); setTime(next.start);
  };

  const exportState = () => {
    if (!session) return;
    exportProjectJson({ project: session.project, activeVersionId: activeVersion, versions, brief: intent, instruction, gesture: gestureDraft });
    void api.logEvent({ projectId: session.project.id, eventType: "result_exported", eventData: { activeVersionId: activeVersion } }).catch(() => undefined);
    setToast("Project exported");
  };

  const deleteSelectedPath = () => {
    if (!selectedPath) return;
    setDrawnGestureTracks((current) => ({
      ...current,
      [selectedPath.side]: (current[selectedPath.side] ?? []).filter((_, index) => index !== selectedPath.index),
    }));
    setSelectedPath(null);
    setToast("Path deleted");
  };

  const hasDrawnPaths = Boolean(drawnGestureTracks.left?.some((track) => track.length) || drawnGestureTracks.right?.some((track) => track.length));
  const clearAllPaths = () => {
    if (!hasDrawnPaths) return;
    setDrawnGestureTracks({});
    setSelectedPath(null);
    setToast("All drawn paths cleared");
  };

  const updateParticipantNegativePrompt = (value: string) => {
    setAiWorkflowNegativePrompt(value);
    localStorage.setItem(AI_WORKFLOW_NEGATIVE_PROMPT_STORAGE, value);
  };

  const updateParticipantMotionPrompt = (value: string) => {
    setAiWorkflowPrompt(value);
    localStorage.setItem(AI_WORKFLOW_PROMPT_STORAGE, value);
  };

  const resetParticipantPromptSettings = () => {
    setAiWorkflowPrompt(DEFAULT_MOTION_PROMPT);
    setAiWorkflowNegativePrompt(DEFAULT_NEGATIVE_PROMPT);
    localStorage.setItem(AI_WORKFLOW_PROMPT_STORAGE, DEFAULT_MOTION_PROMPT);
    localStorage.setItem(AI_WORKFLOW_NEGATIVE_PROMPT_STORAGE, DEFAULT_NEGATIVE_PROMPT);
    setToast("Prompt settings reset to defaults");
  };

  const saveAiWorkflowSettings = () => {
    const trimmedSeedanceKey = seedanceApiKey.trim();
    const nextSeedanceModel = SEEDANCE_MODELS.some((model) => model.id === seedanceModel) ? seedanceModel : DEFAULT_SEEDANCE_MODEL;
    const trimmedKey = aiWorkflowApiKey.trim();
    const trimmedWorkflowId = normalizeRunningHubWorkflowId(aiWorkflowId);
    const trimmedPrompt = aiWorkflowPrompt.trim();
    const trimmedNegativePrompt = aiWorkflowNegativePrompt.trim();
    const nextWidth = clampWholeNumber(workflowWidth, DEFAULT_WORKFLOW_WIDTH, DEFAULT_WORKFLOW_WIDTH, 2048);
    const nextHeight = heightForPresetWidth(nextWidth);
    const nextFrames = clampWholeNumber(workflowFrames, DEFAULT_WORKFLOW_FRAMES, 2, 241);
    const nextFrameRate = clampWholeNumber(workflowFrameRate, DEFAULT_WORKFLOW_FRAME_RATE, 1, 60);
    const nextSemanticPrompts: SemanticPrompts = {
      open_palm: semanticPrompts.open_palm.trim() || DEFAULT_SEMANTIC_PROMPTS.open_palm,
      pinch: semanticPrompts.pinch.trim() || DEFAULT_SEMANTIC_PROMPTS.pinch,
      fist: semanticPrompts.fist.trim() || DEFAULT_SEMANTIC_PROMPTS.fist,
    };
    if (trimmedSeedanceKey) localStorage.setItem(SEEDANCE_API_KEY_STORAGE, trimmedSeedanceKey);
    else localStorage.removeItem(SEEDANCE_API_KEY_STORAGE);
    localStorage.setItem(SEEDANCE_MODEL_STORAGE, nextSeedanceModel);
    if (trimmedKey) localStorage.setItem(AI_WORKFLOW_API_KEY_STORAGE, trimmedKey);
    else localStorage.removeItem(AI_WORKFLOW_API_KEY_STORAGE);
    if (trimmedWorkflowId) localStorage.setItem(AI_WORKFLOW_ID_STORAGE, trimmedWorkflowId);
    else localStorage.removeItem(AI_WORKFLOW_ID_STORAGE);
    if (trimmedPrompt) localStorage.setItem(AI_WORKFLOW_PROMPT_STORAGE, trimmedPrompt);
    else localStorage.removeItem(AI_WORKFLOW_PROMPT_STORAGE);
    if (trimmedNegativePrompt) localStorage.setItem(AI_WORKFLOW_NEGATIVE_PROMPT_STORAGE, trimmedNegativePrompt);
    else localStorage.removeItem(AI_WORKFLOW_NEGATIVE_PROMPT_STORAGE);
    localStorage.setItem(AI_WORKFLOW_WIDTH_STORAGE, String(nextWidth));
    localStorage.setItem(AI_WORKFLOW_HEIGHT_STORAGE, String(nextHeight));
    localStorage.setItem(AI_WORKFLOW_FRAMES_STORAGE, String(nextFrames));
    localStorage.setItem(AI_WORKFLOW_FRAME_RATE_STORAGE, String(nextFrameRate));
    localStorage.setItem(GESTURE_SEMANTIC_OPEN_PALM_PROMPT_STORAGE, nextSemanticPrompts.open_palm);
    localStorage.setItem(GESTURE_SEMANTIC_PINCH_PROMPT_STORAGE, nextSemanticPrompts.pinch);
    localStorage.setItem(GESTURE_SEMANTIC_FIST_PROMPT_STORAGE, nextSemanticPrompts.fist);
    setSeedanceApiKey(trimmedSeedanceKey);
    setSeedanceModel(nextSeedanceModel);
    setAiWorkflowApiKey(trimmedKey);
    setAiWorkflowId(trimmedWorkflowId);
    setAiWorkflowPrompt(trimmedPrompt);
    setAiWorkflowNegativePrompt(trimmedNegativePrompt);
    setWorkflowWidth(nextWidth);
    setWorkflowHeight(nextHeight);
    setWorkflowFrames(nextFrames);
    setWorkflowFrameRate(nextFrameRate);
    setSemanticPrompts(nextSemanticPrompts);
    setToast("Workflow settings saved");
  };

  const clearAiWorkflowApiKey = () => {
    localStorage.removeItem(AI_WORKFLOW_API_KEY_STORAGE);
    localStorage.removeItem(AI_WORKFLOW_ID_STORAGE);
    setAiWorkflowApiKey("");
    setAiWorkflowId(DEFAULT_RUNNINGHUB_WORKFLOW_ID);
    setShowApiKey(false);
    localStorage.removeItem(SEEDANCE_API_KEY_STORAGE);
    localStorage.removeItem(SEEDANCE_MODEL_STORAGE);
    localStorage.removeItem(GESTURE_SEMANTIC_OPEN_PALM_PROMPT_STORAGE);
    localStorage.removeItem(GESTURE_SEMANTIC_PINCH_PROMPT_STORAGE);
    localStorage.removeItem(GESTURE_SEMANTIC_FIST_PROMPT_STORAGE);
    setSeedanceApiKey("");
    setSeedanceModel(DEFAULT_SEEDANCE_MODEL);
    setSemanticPrompts(DEFAULT_SEMANTIC_PROMPTS);
    setShowSeedanceApiKey(false);
    setToast("API keys cleared");
  };

  const segmentForVersion = (version: MotionVersion): SelectedSegment => versionSegments[version.id]
    ?? (version.sourceType === "initial"
      ? { start: 0, end: TOTAL_DURATION, duration: TOTAL_DURATION }
      : segment ?? { start: 0, end: TOTAL_DURATION, duration: TOTAL_DURATION });

  const archiveVersion = async (version: MotionVersion) => {
    if (archivingVersionIds.includes(version.id)) return;
    setArchivingVersionIds((current) => [...current, version.id]);
    try {
      const { version: archivedVersion } = await withApiRetry(() => api.archiveVersion(version.id));
      setVersions((current) => current.filter((item) => item.id !== version.id));
      setArchivedVersions((current) => [archivedVersion, ...current.filter((item) => item.id !== archivedVersion.id)]);
      if (activeVersion === version.id) setActiveVersion("");
      if (textReferenceVersionId === version.id) setTextReferenceVersionId("");
      setSelectedVersionIds((current) => current.filter((id) => id !== version.id));
      setToast("Version moved to Works archive");
      void refreshVersions().catch(() => undefined);
    } catch (error) {
      setToast(error instanceof Error ? `Archive failed: ${error.message}` : "Archive failed");
    } finally {
      setArchivingVersionIds((current) => current.filter((id) => id !== version.id));
    }
  };

  const deleteArchivedVersion = async (version: MotionVersion) => {
    if (!window.confirm(`Delete ${version.title}?`)) return;
    try {
      await withApiRetry(() => api.deleteVersion(version.id));
      if (activeVersion === version.id) setActiveVersion("");
      if (textReferenceVersionId === version.id) setTextReferenceVersionId("");
      setArchivedVersions((current) => current.filter((item) => item.id !== version.id));
      setSelectedArchivedVersionIds((current) => current.filter((id) => id !== version.id));
      setToast("Archived version deleted");
    } catch (error) {
      setToast(error instanceof Error ? `Delete failed: ${error.message}` : "Delete failed");
    }
  };

  const toggleArchivedVersionSelection = (versionId: string) => {
    setSelectedArchivedVersionIds((current) => current.includes(versionId)
      ? current.filter((id) => id !== versionId)
      : [...current, versionId]);
  };

  const deleteSelectedArchivedVersions = async () => {
    const selected = archivedVersions.filter((version) => selectedArchivedVersionIds.includes(version.id));
    if (!selected.length || !window.confirm(`Delete ${selected.length} archived version${selected.length === 1 ? "" : "s"}?`)) return;
    setDeletingArchivedVersions(true);
    const results = await Promise.allSettled(selected.map((version) => withApiRetry(() => api.deleteVersion(version.id))));
    const deletedIds = selected.filter((_, index) => results[index].status === "fulfilled").map((version) => version.id);
    setArchivedVersions((current) => current.filter((version) => !deletedIds.includes(version.id)));
    setSelectedArchivedVersionIds((current) => current.filter((id) => !deletedIds.includes(id)));
    setDeletingArchivedVersions(false);
    setToast(deletedIds.length === selected.length ? "Selected archived versions deleted" : `${deletedIds.length} deleted; ${selected.length - deletedIds.length} failed`);
  };

  const versionDuration = (version: MotionVersion) => Math.max(0.1, Number(version.duration) || segmentForVersion(version).end || TOTAL_DURATION);
  const selectedVersions = versions.filter((version) => selectedVersionIds.includes(version.id));
  const toggleVersionSelection = (versionId: string) => setSelectedVersionIds((current) => current.includes(versionId) ? current.filter((id) => id !== versionId) : [...current, versionId]);
  const openWorkEditor = () => {
    const nextClips = selectedVersions.map((version) => ({ versionId: version.id, start: 0, end: Number(versionDuration(version).toFixed(2)) }));
    if (!nextClips.length) return;
    setWorkClips(nextClips);
    setWorkTitle(`Work ${works.length + 1}`);
    setWorkError("");
    setWorkEditorOpen(true);
  };
  const updateWorkClip = (index: number, key: "start" | "end", rawValue: number) => {
    setWorkClips((current) => current.map((clip, clipIndex) => {
      if (clipIndex !== index) return clip;
      const source = versions.find((version) => version.id === clip.versionId);
      const maxDuration = source ? versionDuration(source) : Math.max(0.1, clip.end);
      const value = Number.isFinite(rawValue) ? rawValue : key === "start" ? clip.start : clip.end;
      if (key === "start") return { ...clip, start: Number(Math.max(0, Math.min(value, clip.end - 0.1)).toFixed(2)) };
      return { ...clip, end: Number(Math.max(clip.start + 0.1, Math.min(value, maxDuration)).toFixed(2)) };
    }));
  };
  const moveWorkClip = (index: number, direction: -1 | 1) => setWorkClips((current) => {
    const destination = index + direction;
    if (destination < 0 || destination >= current.length) return current;
    const next = [...current];
    [next[index], next[destination]] = [next[destination], next[index]];
    return next;
  });
  const removeWorkClip = (versionId: string) => setWorkClips((current) => current.filter((clip) => clip.versionId !== versionId));
  const createWork = async () => {
    if (!session?.project.id || !workClips.length) return;
    setWorkBusy(true);
    setWorkError("");
    try {
      const { work } = await api.createWork({ projectId: session.project.id, title: workTitle.trim() || "Untitled Work", clips: workClips });
      setWorks((current) => [work, ...current.filter((item) => item.id !== work.id)]);
      void cacheParticipantMedia([work.outputUrl]);
      setSelectedVersionIds([]);
      setWorkEditorOpen(false);
      setToast("Work generated");
      navigate("works");
    } catch (error) {
      setWorkError(error instanceof ApiRequestError ? error.message : "Could not create the work. Please try again.");
    } finally {
      setWorkBusy(false);
    }
  };
  const downloadWork = (work: MotionWork) => {
    const anchor = document.createElement("a");
    anchor.href = work.outputUrl;
    anchor.download = work.fileName || `${work.title}.mp4`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  };

  const toggleFullscreen = (target: HTMLElement | null) => {
    if (!target) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void target.requestFullscreen().catch(() => setToast("Fullscreen is not available in this browser"));
  };

  const handleMediaDurationChange = useCallback((duration: number) => {
    if (!Number.isFinite(duration) || duration <= 0) return;
    setMediaDuration(duration);
    setSegment((current) => {
      if (!current || current.end <= duration) return current;
      const nextDuration = Math.min(current.duration, duration);
      const start = Math.max(0, Math.min(current.start, duration - Math.min(0.2, duration)));
      const end = Math.min(duration, Math.max(start + 0.2, start + nextDuration));
      return { start: Number(start.toFixed(2)), end: Number(end.toFixed(2)), duration: Number((end - start).toFixed(2)) };
    });
    setTime((current) => Math.max(0, Math.min(current, duration)));
  }, [setMediaDuration, setSegment, setTime]);

  if (session === undefined) return <main className={`session-gate ${PARTICIPANT_MODE ? "participant-session-gate" : ""}`}><div className="loading-session">Loading study…</div></main>;
  if (session === null) return <SessionGate onStart={startParticipantSession} error={sessionError} />;

  const busyForMode = (mode: JobMode) => {
    const activeJobId = activeJobIds[mode];
    const result = pollingByMode[mode].result;
    const terminal = result && ["SUCCEEDED", "FAILED", "CANCELLED"].includes(result.job.status);
    return Boolean(submittingModes[mode] || uploadingModes[mode] || (activeJobId && (!result || !terminal)));
  };
  const renderStatus = (mode: JobMode) => {
    const modeError = jobErrors[mode];
    const activeJobId = activeJobIds[mode];
    const polling = pollingByMode[mode];
    const pollingResult = polling.result;
    const statusLabel = pollingResult && pollingResult.job.id === activeJobId ? JOB_STATUS_LABELS[pollingResult.job.status] : "";
    const busy = busyForMode(mode);
    return <>{statusLabel && busy && <div className="job-status"><span>{statusLabel}</span><button onClick={() => activeJobId && void api.cancelJob(activeJobId)}>Cancel</button></div>}{polling.connectionError && <div className="connection-warning">连接暂时不稳定，前端会继续重试任务状态。</div>}{modeError && <div className="job-error"><div><strong>{modeError.message}</strong><small>Error {modeError.code}</small></div><button onClick={() => setJobErrors((current) => { const next = { ...current }; delete next[mode]; return next; })}>Dismiss</button></div>}</>;
  };
  const hasGeneratedOutput = createPreviewHasOutput;
  const motionGeneratedOutput = page === "motion" && !motionInputPendingGeneration && motionResultVersion?.sourceType === "motion_edit" && isDisplayableOutput(motionResultVersion.outputUrl);
  const semanticGeneratedOutput = page === "motion" && !semanticInputPendingGeneration && Boolean(semanticResultVersion && isDisplayableOutput(semanticResultVersion.outputUrl));
  const activeMotionGeneratedOutput = motionControlTarget === "semantic" ? semanticGeneratedOutput : motionGeneratedOutput;
  const activeMotionResultVersion = motionControlTarget === "semantic" ? semanticResultVersion : motionResultVersion;
  const motionReferenceInputUrl = motionReferencePreviewUrl;
  const cropBoxStyle = cropDraft ? {
    left: `${cropDraft.cropX / cropDraft.naturalWidth * 100}%`,
    top: `${cropDraft.cropY / cropDraft.naturalHeight * 100}%`,
    width: `${cropDraft.cropWidth / cropDraft.naturalWidth * 100}%`,
    height: `${cropDraft.cropHeight / cropDraft.naturalHeight * 100}%`,
  } : undefined;

  return <main className={`app-shell ${PARTICIPANT_MODE ? "participant-theme" : ""}`}>
    <SideNavigation page={page} navigate={navigate} onExport={exportState} />
    <section className="app-main">
      <TopBar page={page} segment={segment} participant={session.participant.code} navigate={navigate} onExport={exportState} />

      {page === "create" && <div className="create-workspace page-workspace">
        <div className="create-left">
          <section className="panel reference-panel">
            <h2>REFERENCE</h2>
            {referencePreviewUrl ? <img className="reference-upload-preview" src={referencePreviewUrl} alt="Reference preview" /> : <ReferenceUploadPlaceholder />}
            <label className="replace-image"><input type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => { handleUpload(event.target.files?.[0]); event.currentTarget.value = ""; }} /><Icon name="export" /> {uploadedFileName ? "Replace Image" : "Upload Reference"}</label>
          </section>
          <section className="panel initial-panel"><h2>INITIAL MOTION INTENT</h2><textarea aria-label="Initial motion intent" value={intent} onFocus={() => markPromptInput("initial")} onChange={(event) => { markPromptInput("initial", true); setIntent(event.target.value); }} /><label className="duration-picker"><span>Duration</span><input aria-label="Initial motion duration seconds" type="number" min="4" max="15" step="1" value={initialDuration} onChange={(event) => setInitialDuration(Math.max(4, Math.min(15, Math.round(Number(event.target.value) || 4))))} /></label><button className="primary wide" disabled={!intent.trim() || busyForMode("initial")} onClick={() => void submitGeneration("initial")}>{busyForMode("initial") ? "Generating…" : createPreviewHasOutput ? "Regenerate Motion" : "Generate Initial Motion"}</button>{renderStatus("initial")}</section>
        </div>
        <div className="create-center">
          <section ref={createPreviewRef} className="panel preview-panel"><div className="panel-title-row"><h2>MOTION PREVIEW</h2></div><MotionStage referencePreviewUrl={referencePreviewUrl} mode="create" playing={playing} currentTime={time} onTimeChange={setTime} onDurationChange={handleMediaDurationChange} onPlayingChange={setPlaying} fitView={false} showPath={false} previewUrl={createPreviewVersion?.outputUrl} previewType={createPreviewVersion?.outputType} pending={!hasGeneratedOutput} />{hasGeneratedOutput && <PlaybackControls time={time} setTime={setTime} playing={playing} setPlaying={setPlaying} duration={mediaDuration} onFullscreen={() => toggleFullscreen(createPreviewRef.current)} />}<div className="tips-card create-tips"><Icon name="spark" /><div><strong>TIPS</strong><p>Keep prompts focused so generated versions are easier to compare.</p></div></div></section>
        </div>
        <aside className="panel help-panel"><h2>HOW TO START</h2><ol><li><span>1</span><div><strong>Upload Reference</strong><p>Upload a 16:9 reference image for the first generation.</p></div></li><li><span>2</span><div><strong>Generate Motion</strong><p>Create an initial video from the reference and motion intent.</p></div></li><li><span>3</span><div><strong>Refine</strong><p>Use Text Edit or Motion Edit from the left toolbar when needed.</p></div></li></ol></aside>
      </div>}

      {page === "text" && <div className="edit-workspace text-workspace page-workspace">
        <section ref={textPreviewRef} className="panel focused-preview"><div className="panel-title-row"><h2>PREVIEW</h2><div className="preview-toolbar"><button onClick={() => setTextVersionPickerOpen(true)}>Choose Version</button><span className="version-pill">{textPreviewHasOutput ? textResultVersion ? "Edited Version" : "Reference Video" : "Empty"}</span></div></div><MotionStage referencePreviewUrl={undefined} mode="text" playing={playing} currentTime={time} segment={segment} onTimeChange={setTime} onDurationChange={handleMediaDurationChange} onPlayingChange={setPlaying} fitView={false} showPath={false} previewUrl={textPreviewVersion?.outputUrl} previewType={textPreviewVersion?.outputType} pending={!textPreviewHasOutput} />{textPreviewHasOutput && <PlaybackControls time={time} setTime={setTime} playing={playing} setPlaying={setPlaying} duration={mediaDuration} segment={segment} onFullscreen={() => toggleFullscreen(textPreviewRef.current)} />}</section>
        <aside className="panel instruction-panel"><h2>TEXT INSTRUCTION</h2>{textReferenceVersion ? <div className="selected-reference-video"><VersionPreview version={textReferenceVersion} /><div><strong>{textReferenceVersion.title}</strong><small>Reference video for this text edit</small></div></div> : <button className="choose-reference-button" type="button" onClick={() => setTextVersionPickerOpen(true)}>Choose Reference Video</button>}<div className="textarea-wrap"><textarea aria-label="Text instruction" maxLength={500} value={instruction} onFocus={() => markPromptInput("text_edit")} onChange={(event) => { markPromptInput("text_edit", true); setInstruction(event.target.value); }} /><small>{instruction.length}/500</small></div>{renderStatus("text_edit")}<div className="instruction-actions"><button className="primary wide" disabled={!instruction.trim() || busyForMode("text_edit") || !textReferenceVersion} onClick={() => void submitGeneration("text_edit")}>{busyForMode("text_edit") ? "Generating…" : "Generate"}</button></div></aside>
      </div>}

      {page === "motion" && <div className="edit-workspace motion-workspace page-workspace">
        <section ref={motionPreviewRef} className="panel focused-preview motion-focused">
          <div className="panel-title-row">
            <h2>MOTION PREVIEW</h2>
            <div className="preview-toolbar">
              <button onClick={() => setMotionFramePickerOpen(true)}>Choose Frame</button>
              <button className={showPath ? "active" : ""} onClick={() => setShowPath(!showPath)}>{showPath ? "Hide Path" : "Show Path"}</button>
            </div>
          </div>
          <div className="motion-stage-wrap">
            <MotionStage
              referencePreviewUrl={motionReferenceInputUrl || undefined}
              mode="motion"
              playing={playing}
              currentTime={time}
              segment={segment}
              onTimeChange={setTime}
              onDurationChange={handleMediaDurationChange}
              onPlayingChange={setPlaying}
              fitView={false}
              showPath={showPath}
              previewUrl={activeMotionGeneratedOutput ? activeMotionResultVersion?.outputUrl : undefined}
              previewType={activeMotionResultVersion?.outputType}
              gestureTracks={drawnGestureTracks}
              trackedHands={trackedHands}
              selectedPath={selectedPath}
              onSelectPath={setSelectedPath}
              cameraMotion={cameraMotion}
              pending={!activeMotionGeneratedOutput && !motionReferenceInputUrl}
            />
          </div>
          {activeMotionGeneratedOutput && <PlaybackControls time={time} setTime={setTime} playing={playing} setPlaying={setPlaying} duration={mediaDuration} segment={segment} onFullscreen={() => toggleFullscreen(motionPreviewRef.current)} />}
          {motionControlTarget === "object" && <div className="path-actions"><button onClick={deleteSelectedPath} disabled={!selectedPath}>Delete Path</button><button onClick={clearAllPaths} disabled={!hasDrawnPaths}>Clear All Paths</button></div>}
          {renderStatus(motionControlTarget === "semantic" ? "gesture_semantic" : "motion_edit")}
          <details className="participant-prompt-settings">
            <summary>
              <span><strong>Wan-Move Prompt Settings</strong><small>Prompt and negative prompt</small></span>
              <span className="participant-prompt-chevron" aria-hidden="true">⌄</span>
            </summary>
            <div className="participant-prompt-settings-body">
              <label className="participant-prompt-field">
                <span>Wan-Move Prompt</span>
                <textarea aria-label="Wan-Move prompt" value={aiWorkflowPrompt} onFocus={() => markPromptInput("motion_edit")} onChange={(event) => { markPromptInput("motion_edit", true); updateParticipantMotionPrompt(event.target.value); }} placeholder="Describe the intended motion and visual result" />
              </label>
              <label className="participant-prompt-field participant-negative-prompt">
                <span>Negative Prompt</span>
                <textarea aria-label="Motion Edit negative prompt" value={aiWorkflowNegativePrompt} onFocus={() => markPromptInput("motion_edit")} onChange={(event) => { markPromptInput("motion_edit", true); updateParticipantNegativePrompt(event.target.value); }} placeholder="Describe what the generated video should avoid" />
              </label>
              <div className="participant-prompt-actions"><small>Changes are saved automatically in this browser.</small><button type="button" onClick={resetParticipantPromptSettings}>Reset Defaults</button></div>
            </div>
          </details>
        </section>
        <aside className="panel mapping-inspector">
          <section className="control-mode-section">
            <h2><span>1</span> CONTROL MODE</h2>
            <div className="motion-control-grid segmented-rail" data-active-index={motionControlTarget === "object" ? 0 : motionControlTarget === "camera" ? 1 : 2} role="group" aria-label="Motion control mode">
              <button aria-pressed={motionControlTarget === "object"} className={motionControlTarget === "object" ? "active" : ""} onClick={() => {
                setMotionControlTarget("object");
                if (session?.project.id) void api.logEvent({ projectId: session.project.id, eventType: "motion_control_selected", eventData: { target: "object" } }).catch(() => undefined);
              }}>Object Motion</button>
              <button aria-pressed={motionControlTarget === "camera"} className={motionControlTarget === "camera" ? "active" : ""} onClick={() => {
                setMotionControlTarget("camera");
                setTrackingMode("both");
                if (session?.project.id) void api.logEvent({ projectId: session.project.id, eventType: "motion_control_selected", eventData: { target: "camera" } }).catch(() => undefined);
              }}>Camera Motion</button>
              <button aria-pressed={motionControlTarget === "semantic"} className={motionControlTarget === "semantic" ? "active" : ""} onClick={() => {
                setMotionControlTarget("semantic");
                setTrackingMode("left");
                setSemanticGestureObservation(null);
                setConfirmedSemanticGesture(null);
                setLastSemanticHand(null);
                setConfirmedSemanticHand(null);
                if (session?.project.id) void api.logEvent({ projectId: session.project.id, eventType: "motion_control_selected", eventData: { target: "semantic" } }).catch(() => undefined);
              }}>Gesture Semantics</button>
            </div>
            {motionControlTarget !== "semantic" && <div className="control-input-step">
              <div className="hand-mode-grid segmented-rail" data-active-index={trackingMode === "left" ? 0 : trackingMode === "right" ? 1 : 2} role="group" aria-label="Input hands">{([
                ["left", "Left Hand"],
                ["right", "Right Hand"],
                ["both", "Both Hands"],
              ] as Array<[HandTrackingMode, string]>).map(([mode, label]) => <button aria-pressed={trackingMode === mode} key={mode} className={trackingMode === mode ? "active" : ""} onClick={() => setTrackingMode(mode)}>{label}</button>)}</div>
            </div>}
          </section>
          <section className="capture-preview-panel">
            <h2><span>2</span> LIVE INPUT</h2>
            <div className="capture-preview-grid">
              <LiveCameraOverlay
                trackingMode={trackingMode}
                controlTarget={motionControlTarget}
                gestureTracks={drawnGestureTracks}
                cameraMotion={cameraMotion}
                onGestureTracksChange={(tracks) => { markMotionInput("object"); setDrawnGestureTracks(tracks); }}
                onCameraMotionChange={(motion) => { markMotionInput("camera"); setCameraMotion(motion); }}
                onTrackedHandsChange={handleTrackedHandsChange}
                onSemanticGestureChange={setSemanticGestureObservation}
                onStudyEvent={(eventType, eventData) => {
                  if (!session?.project.id) return;
                  void api.logEvent({ projectId: session.project.id, eventType, eventData }).catch(() => undefined);
                }}
              />
              <TrajectoryPreview controlTarget={motionControlTarget} gestureTracks={drawnGestureTracks} cameraMotion={cameraMotion} semanticGesture={semanticGestureObservation} />
            </div>
          </section>
          {motionControlTarget === "camera" ? <section>
            <h2><span>3</span> CAMERA TRANSFORM</h2>
            <CameraMotionControls value={cameraMotion} onChange={(motion) => { markMotionInput("camera"); setCameraMotion(motion); }} />
          </section> : motionControlTarget === "semantic" ? <SemanticGestureControls
            observation={semanticGestureObservation}
            confirmedObservation={confirmedSemanticGesture}
            onConfirm={() => {
              if (!semanticGestureObservation) return;
              setConfirmedSemanticGesture({ ...semanticGestureObservation });
              const handAtConfirmation = trackedHands.find(
                (hand) => hand.side === semanticGestureObservation.side,
              ) ?? lastSemanticHand;
              if (handAtConfirmation) {
                setConfirmedSemanticHand({
                  side: handAtConfirmation.side,
                  landmarks: handAtConfirmation.landmarks.map((point) => ({ ...point })),
                });
              }
              if (session?.project.id) {
                void api.logEvent({
                  projectId: session.project.id,
                  eventType: "gesture_confirmed",
                  eventData: {
                    prompt: semanticPrompts[semanticGestureObservation.id],
                    strength: semanticGestureObservation.intensity,
                  },
                }).catch(() => undefined);
              }
              setToast(`${SEMANTIC_GESTURE_LABELS[semanticGestureObservation.id]} confirmed at ${semanticGestureObservation.intensity}%`);
            }}
          /> : null}
          <ReferencePathPreview referencePreviewUrl={motionReferenceInputUrl} gestureTracks={drawnGestureTracks} title={motionControlTarget === "semantic" ? "SEMANTIC INPUT" : "MOTION MAP"} step={motionControlTarget === "object" ? 3 : 4} showTracks={motionControlTarget === "object"} semanticHand={motionControlTarget === "semantic" ? confirmedSemanticHand : null} motionMapUrl={motionControlTarget === "object" && motionGeneratedOutput ? motionResultVersion?.motionMapUrl ?? undefined : undefined} />
          <div className="capture-actions"><button className="primary wide" disabled={busyForMode(motionControlTarget === "semantic" ? "gesture_semantic" : "motion_edit") || !motionReferencePreviewUrl || (motionControlTarget === "semantic" && !confirmedSemanticGesture)} onClick={() => void submitGeneration(motionControlTarget === "semantic" ? "gesture_semantic" : "motion_edit")}>{busyForMode(motionControlTarget === "semantic" ? "gesture_semantic" : "motion_edit") ? "Generating…" : "Generate"}</button></div>
        </aside>
      </div>}

      {page === "versions" && <section className="versions-workspace page-workspace">
        <div className="versions-toolbar">
          <span>{versions.length} version{versions.length === 1 ? "" : "s"}</span>
          <div>
            {selectedVersionIds.length > 0 && <small>{selectedVersionIds.length} selected</small>}
            <button className="primary" type="button" disabled={!selectedVersionIds.length} onClick={openWorkEditor}>Create Work</button>
          </div>
        </div>
        {versions.length ? <div className="version-card-grid">{versions.map((version, index) => {
          const versionSegment = segmentForVersion(version);
          const isActive = version.id === activeVersion;
          const isSelected = selectedVersionIds.includes(version.id);
          return <article className={`version-card ${isActive ? "active" : ""} ${isSelected ? "selected" : ""}`} key={version.id}>
            <label className="version-select"><input type="checkbox" checked={isSelected} onChange={() => toggleVersionSelection(version.id)} /><span>Select for work</span></label>
            <VersionPreview version={version} />
            <div className="version-card-heading"><span>V{versions.length - index}</span><div><strong>{version.title}</strong><small>{sourceTypeLabel(version.sourceType)}</small></div>{isActive && <em>Active</em>}</div>
            <div className="version-segment"><span>SEGMENT</span><strong>{formatTime(versionSegment.start)} – {formatTime(versionSegment.end)}</strong><small>{versionSegment.duration.toFixed(2)}s</small></div>
            <p className="version-description" aria-hidden={version.sourceType === "motion_edit"}>{version.sourceType === "motion_edit" ? "\u00a0" : version.instruction || version.brief || "Generated motion take"}</p>
            <div className="version-card-actions"><button className="primary" onClick={() => setPreviewDialogVersionId(version.id)}>Preview</button><button disabled={archivingVersionIds.includes(version.id)} onClick={() => void archiveVersion(version)}>{archivingVersionIds.includes(version.id) ? "Archiving…" : "Archive"}</button></div>
          </article>;
        })}</div> : <div className="empty-versions panel"><Icon name="versions" /><h2>No versions yet</h2><p>Generate an initial motion in Create to begin comparing versions.</p><button className="primary" onClick={() => navigate("create")}>Go to Create</button></div>}
      </section>}

      {page === "works" && <section className="works-workspace page-workspace">
        <div className="works-toolbar">
          <span>{works.length} work{works.length === 1 ? "" : "s"}</span>
          <button type="button" onClick={() => navigate("versions")}>从版本中剪辑</button>
        </div>
        {works.length ? <div className="work-card-grid">{works.map((work) => <article className="work-card" key={work.id}>
          <div className="work-preview"><ParticipantCachedVideo src={work.outputUrl} poster={work.posterUrl} autoPlay loop /></div>
          <div className="work-card-heading"><span>Work</span><div><strong>{work.title}</strong><small>{work.clips.length} clips · {formatTime(work.duration)}</small></div></div>
          <div className="work-card-actions"><button className="primary" type="button" onClick={() => setPreviewDialogWorkId(work.id)}>Preview</button><button type="button" onClick={() => downloadWork(work)}>Download</button></div>
        </article>)}</div> : <div className="empty-versions panel"><Icon name="works" /><h2>No works yet</h2><p>Select multiple versions to arrange and combine them into a work.</p><button className="primary" type="button" onClick={() => navigate("versions")}>Go to Versions</button></div>}
        <section className="panel archived-panel works-archived-panel">
          <div className="archived-panel-heading">
            <div><h2>ARCHIVED VERSIONS</h2><p>Versions archived from the Versions page are stored here.</p></div>
            <button className="archive-toggle" type="button" onClick={() => { setArchivedVersionsOpen((open) => !open); void refreshArchivedVersions().catch(() => undefined); }} aria-expanded={archivedVersionsOpen}>
              {archivedVersionsOpen ? "Collapse" : "Expand"}<span>{archivedVersions.length}</span>
            </button>
          </div>
          {archivedVersionsOpen && <>
            <div className="archived-selection-toolbar">
              <label><input type="checkbox" checked={Boolean(archivedVersions.length) && selectedArchivedVersionIds.length === archivedVersions.length} onChange={(event) => setSelectedArchivedVersionIds(event.currentTarget.checked ? archivedVersions.map((version) => version.id) : [])} /><span>Select all</span></label>
              <button type="button" disabled={!selectedArchivedVersionIds.length || deletingArchivedVersions} onClick={() => void deleteSelectedArchivedVersions()}>{deletingArchivedVersions ? "Deleting…" : `Delete Selected${selectedArchivedVersionIds.length ? ` (${selectedArchivedVersionIds.length})` : ""}`}</button>
            </div>
            <div className="archived-version-list">
              {archivedVersions.length ? archivedVersions.map((version) => <article key={version.id} className={`archived-version-item ${selectedArchivedVersionIds.includes(version.id) ? "selected" : ""}`}>
                <label className="archived-version-select"><input type="checkbox" checked={selectedArchivedVersionIds.includes(version.id)} onChange={() => toggleArchivedVersionSelection(version.id)} /><span>Select</span></label>
                <VersionPreview version={version} />
                <div><strong>{version.title}</strong><small>{sourceTypeLabel(version.sourceType)}</small></div>
                <div className="archived-actions"><button type="button" onClick={() => setPreviewDialogVersionId(version.id)}>Preview</button><button type="button" onClick={() => void deleteArchivedVersion(version)}>Delete</button></div>
              </article>) : <p className="archived-empty">No archived versions.</p>}
            </div>
          </>}
        </section>
      </section>}

      {page === "settings" && <section className="settings-workspace page-workspace">
        <section className="panel settings-panel">
          <div className="settings-heading">
            <h2>AI WORKFLOW API</h2>
            <p>Set Doubao Seedance for Create/Text Edit and RunningHub Wan-Move for Motion Edit.</p>
          </div>
          <label className="settings-field">
            <span>Seedance Model</span>
            <select aria-label="Doubao Seedance model" value={seedanceModel} onChange={(event) => setSeedanceModel(event.target.value)}>
              {SEEDANCE_MODELS.map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
            </select>
          </label>
          <label className="settings-field">
            <span>Doubao Seedance API Key</span>
            <div className="api-key-row">
              <input aria-label="Doubao Seedance API key" type={showSeedanceApiKey ? "text" : "password"} value={seedanceApiKey} onChange={(event) => setSeedanceApiKey(event.target.value)} placeholder="Paste ARK API key" autoComplete="off" spellCheck={false} />
              <button type="button" onClick={() => setShowSeedanceApiKey((visible) => !visible)}>{showSeedanceApiKey ? "Hide" : "Show"}</button>
            </div>
          </label>
          <label className="settings-field">
            <span>RunningHub API Key</span>
            <div className="api-key-row">
              <input aria-label="AI workflow API key" type={showApiKey ? "text" : "password"} value={aiWorkflowApiKey} onChange={(event) => setAiWorkflowApiKey(event.target.value)} placeholder="Paste API key" autoComplete="off" spellCheck={false} />
              <button type="button" onClick={() => setShowApiKey((visible) => !visible)}>{showApiKey ? "Hide" : "Show"}</button>
            </div>
          </label>
          <label className="settings-field">
            <span>RunningHub Workflow ID</span>
            <input aria-label="RunningHub workflow ID" type="text" value={aiWorkflowId} onChange={(event) => setAiWorkflowId(event.target.value)} placeholder={`https://www.runninghub.cn/workflow/${DEFAULT_RUNNINGHUB_WORKFLOW_ID}`} autoComplete="off" spellCheck={false} />
            <small>Use the ID from the workflow page URL, not the task ID from billing records.</small>
          </label>
          <div className="settings-number-grid">
            <label className="settings-field">
              <span>Height</span>
              <input aria-label="RunningHub video height" type="number" min={DEFAULT_WORKFLOW_HEIGHT} max="2048" step="16" value={workflowHeight} onChange={(event) => { const nextHeight = Number(event.target.value); setWorkflowHeight(nextHeight); setWorkflowWidth(widthForPresetHeight(nextHeight)); }} />
            </label>
            <label className="settings-field">
              <span>Width</span>
              <input aria-label="RunningHub video width" type="number" min={DEFAULT_WORKFLOW_WIDTH} max="2048" step="16" value={workflowWidth} onChange={(event) => { const nextWidth = Number(event.target.value); setWorkflowWidth(nextWidth); setWorkflowHeight(heightForPresetWidth(nextWidth)); }} />
            </label>
            <label className="settings-field">
              <span>Frames</span>
              <input aria-label="RunningHub frame count" type="number" min="2" max="241" step="1" value={workflowFrames} onChange={(event) => setWorkflowFrames(Number(event.target.value))} />
            </label>
            <label className="settings-field">
              <span>Frame Rate</span>
              <input aria-label="RunningHub frame rate" type="number" min="1" max="60" step="1" value={workflowFrameRate} onChange={(event) => setWorkflowFrameRate(Number(event.target.value))} />
            </label>
          </div>
          <div className="settings-actions">
            <button className="primary" onClick={saveAiWorkflowSettings}>Save Settings</button>
            <button onClick={clearAiWorkflowApiKey} disabled={!aiWorkflowApiKey && !seedanceApiKey && aiWorkflowId === DEFAULT_RUNNINGHUB_WORKFLOW_ID && seedanceModel === DEFAULT_SEEDANCE_MODEL}>Clear</button>
          </div>
        </section>
      </section>}
    </section>
    {cropDraft && <div className="crop-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="crop-reference-title">
      <div className="crop-modal">
        <div className="crop-modal-heading">
          <h2 id="crop-reference-title">Crop Reference to 16:9</h2>
          <p>This image will be cropped and resized to {clampWholeNumber(workflowWidth, DEFAULT_WORKFLOW_WIDTH, 64, 2048)} × {heightForPresetWidth(workflowWidth)} before upload.</p>
        </div>
        <div className="crop-editor-shell">
          <div
            ref={cropEditorRef}
            className="crop-editor"
            style={{ aspectRatio: `${cropDraft.naturalWidth} / ${cropDraft.naturalHeight}`, maxWidth: `min(100%, calc(64vh * ${cropDraft.naturalWidth / cropDraft.naturalHeight}))` }}
            onPointerMove={moveCropDrag}
            onPointerUp={endCropDrag}
            onPointerCancel={endCropDrag}
          >
            <img src={cropDraft.url} alt="Crop reference preview" draggable={false} />
            <div className="crop-dim top" style={{ height: cropBoxStyle?.top }} />
            <div className="crop-dim left" style={{ top: cropBoxStyle?.top, width: cropBoxStyle?.left, height: cropBoxStyle?.height }} />
            <div className="crop-dim right" style={{ top: cropBoxStyle?.top, left: `calc(${cropBoxStyle?.left} + ${cropBoxStyle?.width})`, height: cropBoxStyle?.height }} />
            <div className="crop-dim bottom" style={{ top: `calc(${cropBoxStyle?.top} + ${cropBoxStyle?.height})` }} />
            <div className="crop-box" style={cropBoxStyle} onPointerDown={(event) => startCropDrag(event, "move")}>
              <span className="crop-grid vertical-one" />
              <span className="crop-grid vertical-two" />
              <span className="crop-grid horizontal-one" />
              <span className="crop-grid horizontal-two" />
              {(["nw", "ne", "sw", "se"] as const).map((corner) => <button key={corner} type="button" className={`crop-handle ${corner}`} aria-label={`Resize crop ${corner}`} onPointerDown={(event) => startCropDrag(event, corner)} />)}
            </div>
          </div>
        </div>
        <div className="crop-actions">
          <button type="button" onClick={cancelReferenceCrop}>Cancel</button>
          <button type="button" className="primary" onClick={applyReferenceCrop}>Use Cropped Reference</button>
        </div>
      </div>
    </div>}
    {motionFramePickerOpen && <MotionFramePicker
      versions={versions}
      onCancel={() => {
        setMotionFramePickerOpen(false);
      }}
      onConfirm={({ file, previewUrl, versionId }) => {
        if (motionReferencePreviewUrl) URL.revokeObjectURL(motionReferencePreviewUrl);
        setMotionReferenceFile(file);
        setMotionReferencePreviewUrl(previewUrl || URL.createObjectURL(file));
        setMotionReferenceAssetId(null);
        setMotionReferenceSourceVersionId(versionId || "");
        setActiveVersion("");
        setMotionResultVersionId("");
        setMotionInputPendingGeneration(true);
        setSemanticResultVersionId("");
        setSemanticInputPendingGeneration(true);
        setPlaying(false);
        setTime(segment?.start ?? 0);
        setJobErrors((current) => {
          const next = { ...current };
          delete next.motion_edit;
          delete next.gesture_semantic;
          return next;
        });
        setMotionFramePickerOpen(false);
        setToast(versionId ? "Motion input frame selected" : "Reference image selected for Motion Edit and Gesture Semantics");
      }}
    />}
    {textVersionPickerOpen && <TextVersionPicker
      versions={versions}
      selectedVersionId={textReferenceVersionId}
      onCancel={() => {
        setTextVersionPickerOpen(false);
        setTextVersionPickerDismissed(true);
      }}
      onConfirm={(versionId) => {
        setTextReferenceVersionId(versionId);
        setActiveVersion(versionId);
        setTextResultVersionId("");
        setPlaying(false);
        setTime(segment?.start ?? 0);
        setTextVersionPickerOpen(false);
        setTextVersionPickerDismissed(true);
      }}
    />}
    {workEditorOpen && <WorkEditorDialog
      versions={versions}
      clips={workClips}
      title={workTitle}
      busy={workBusy}
      error={workError}
      onTitleChange={setWorkTitle}
      onUpdateClip={updateWorkClip}
      onMoveClip={moveWorkClip}
      onRemoveClip={removeWorkClip}
      onCancel={() => { if (!workBusy) setWorkEditorOpen(false); }}
      onCreate={() => void createWork()}
    />}
    {previewDialogVersion && <VersionPreviewDialog
      version={previewDialogVersion}
      onClose={() => setPreviewDialogVersionId("")}
    />}
    {previewDialogWork && <WorkPreviewDialog
      work={previewDialogWork}
      onClose={() => setPreviewDialogWorkId("")}
      onDownload={downloadWork}
    />}
    {toast && <div className="toast" role="status">{toast}</div>}
    {generationToast?.page === page && <div className="toast" role="status">{generationToast.message}</div>}
  </main>;
}

export default App;
