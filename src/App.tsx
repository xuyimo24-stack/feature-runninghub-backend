import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { ApiRequestError } from "./api/client";
import { useJobPolling } from "./hooks/useJobPolling";
import { useParticipantSession } from "./hooks/useParticipantSession";
import { useProjectVersions } from "./hooks/useProjectVersions";
import { JOB_STATUS_LABELS, type CameraMotionData, type GestureData, type GesturePoint, type GetJobResponse, type JobMode, type MotionVersion } from "./types";
import { createClientRequestId } from "./utils/create-client-request-id";
import { AI_WORKFLOW_API_KEY_STORAGE, AI_WORKFLOW_FRAME_RATE_STORAGE, AI_WORKFLOW_FRAMES_STORAGE, AI_WORKFLOW_HEIGHT_STORAGE, AI_WORKFLOW_ID_STORAGE, AI_WORKFLOW_NEGATIVE_PROMPT_STORAGE, AI_WORKFLOW_PROMPT_STORAGE, AI_WORKFLOW_WIDTH_STORAGE, SEEDANCE_API_KEY_STORAGE, SEEDANCE_MODEL_STORAGE } from "./utils/ai-workflow-api-key";
import { exportProjectJson } from "./utils/export-project-json";

type Page = "create" | "text" | "motion" | "versions" | "settings";
type ReferenceId = "paper" | "orb" | "ramp";
type SubjectType = "camera" | "object" | "character";
type HandSide = "left" | "right";
type HandTrackingMode = HandSide | "both";
type MotionControlTarget = "object" | "camera";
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

interface DetectedSubject {
  id: string;
  name: string;
  type: SubjectType;
}

const TOTAL_DURATION = 8;
const STAGE_VIEWBOX_WIDTH = 848;
const STAGE_VIEWBOX_HEIGHT = 480;
const referencePresets: Array<{ id: ReferenceId; label: string }> = [
  { id: "paper", label: "Paper Scene" },
  { id: "orb", label: "Orb Burst" },
  { id: "ramp", label: "Red Plane" },
];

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

const subjectsByReference: Record<ReferenceId, DetectedSubject[]> = {
  paper: [
    { id: "camera", name: "Camera", type: "camera" },
    { id: "paper", name: "Paper", type: "object" },
    { id: "background", name: "Background", type: "object" },
  ],
  orb: [
    { id: "camera", name: "Camera", type: "camera" },
    { id: "orb", name: "Orb", type: "object" },
    { id: "frame", name: "Frame", type: "object" },
  ],
  ramp: [
    { id: "camera", name: "Camera", type: "camera" },
    { id: "plane", name: "Plane", type: "object" },
    { id: "background", name: "Background", type: "object" },
  ],
};

const propertyOptions: Record<SubjectType, Array<{ value: string; label: string }>> = {
  object: [
    { value: "position", label: "Position & Trajectory" },
    { value: "direction", label: "Direction" },
    { value: "rotation", label: "Rotation" },
  ],
  character: [
    { value: "body_position", label: "Body Position" },
    { value: "facing", label: "Facing Direction" },
  ],
  camera: [
    { value: "pan_tilt", label: "Pan / Tilt" },
    { value: "follow", label: "Follow Target" },
    { value: "zoom", label: "Zoom" },
  ],
};

type HandLandmark = { x: number; y: number; z?: number };
type HandLandmarkerResult = {
  landmarks?: HandLandmark[][];
  handednesses?: Array<Array<{ categoryName?: string }>>;
};
type HandLandmarkerInstance = {
  detectForVideo: (video: HTMLVideoElement, timestamp: number) => HandLandmarkerResult;
};

let handLandmarkerPromise: Promise<HandLandmarkerInstance> | null = null;

const handConnections = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [0, 9], [9, 10], [10, 11], [11, 12],
  [0, 13], [13, 14], [14, 15], [15, 16],
  [0, 17], [17, 18], [18, 19], [19, 20],
  [5, 9], [9, 13], [13, 17],
];

async function getHandLandmarker() {
  if (!handLandmarkerPromise) {
    handLandmarkerPromise = import("@mediapipe/tasks-vision").then(async ({ FilesetResolver, HandLandmarker }) => {
      const vision = await FilesetResolver.forVisionTasks("/vendor/mediapipe-tasks-vision/wasm");
      const create = (delegate: "GPU" | "CPU") => HandLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: "/vendor/mediapipe-tasks-vision/models/hand_landmarker.task",
          delegate,
        },
        runningMode: "VIDEO",
        numHands: 2,
      });
      try {
        return await create("GPU") as HandLandmarkerInstance;
      } catch {
        return await create("CPU") as HandLandmarkerInstance;
      }
    });
  }
  return handLandmarkerPromise;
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
  if (pathname.startsWith("/settings")) return "settings";
  return "create";
}

function pathForPage(page: Page) {
  return page === "create" ? "/create" : page === "text" ? "/edit/text" : page === "motion" ? "/edit/motion" : page === "versions" ? "/versions" : "/settings";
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

function Icon({ name }: { name: "brand" | "create" | "text" | "motion" | "versions" | "export" | "settings" | "camera" | "object" | "tip" | "spark" }) {
  const paths: Record<string, React.ReactNode> = {
    brand: <><path d="M5 19V10m5 9V5m5 14V8m4 11V3" /><path d="M5 10l5-3 5 2 4-6" /></>,
    create: <><path d="M3 11.5 12 4l9 7.5" /><path d="M5.5 10.5V20h13v-9.5M9 20v-6h6v6" /></>,
    text: <><path d="M5 5h14M12 5v14M8 19h8" /></>,
    motion: <><path d="M8 12V7.5a1.5 1.5 0 0 1 3 0V11m0-4.5a1.5 1.5 0 0 1 3 0V11m0-3a1.5 1.5 0 0 1 3 0v4m0-2a1.5 1.5 0 0 1 3 0v4c0 4-3 7-7 7h-1c-3 0-5-2-6-4l-2-4a1.7 1.7 0 0 1 3-1l1 1" /></>,
    versions: <><path d="M4 12a8 8 0 1 0 2.3-5.7L4 8.5" /><path d="M4 4v4.5h4.5M12 8v5l3 2" /></>,
    export: <><path d="M12 3v12m0-12 4 4m-4-4L8 7" /><path d="M5 13v7h14v-7" /></>,
    settings: <><path d="M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z" /><path d="M19.4 15a1.8 1.8 0 0 0 .36 1.98l.04.04a2.1 2.1 0 0 1-2.97 2.97l-.04-.04a1.8 1.8 0 0 0-1.98-.36 1.8 1.8 0 0 0-1.09 1.65V21.3a2.1 2.1 0 0 1-4.2 0v-.06a1.8 1.8 0 0 0-1.09-1.65 1.8 1.8 0 0 0-1.98.36l-.04.04a2.1 2.1 0 0 1-2.97-2.97l.04-.04A1.8 1.8 0 0 0 3.8 15a1.8 1.8 0 0 0-1.65-1.09H2.1a2.1 2.1 0 0 1 0-4.2h.06A1.8 1.8 0 0 0 3.8 8.62a1.8 1.8 0 0 0-.36-1.98l-.04-.04a2.1 2.1 0 0 1 2.97-2.97l.04.04a1.8 1.8 0 0 0 1.98.36 1.8 1.8 0 0 0 1.09-1.65V2.1a2.1 2.1 0 0 1 4.2 0v.06a1.8 1.8 0 0 0 1.09 1.65 1.8 1.8 0 0 0 1.98-.36l.04-.04a2.1 2.1 0 0 1 2.97 2.97l-.04.04a1.8 1.8 0 0 0-.36 1.98 1.8 1.8 0 0 0 1.65 1.09h.06a2.1 2.1 0 0 1 0 4.2h-.06A1.8 1.8 0 0 0 19.4 15Z" /></>,
    camera: <><rect x="3" y="6" width="18" height="13" rx="2" /><path d="m8 6 1.5-2h5L16 6" /><circle cx="12" cy="12.5" r="3" /></>,
    object: <><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z" /><path d="m4 7.5 8 4.5 8-4.5M12 12v9" /></>,
    tip: <><path d="M12 3v10" /><circle cx="12" cy="16.5" r="3.5" /></>,
    spark: <><path d="m12 2 1.5 5.5L19 9l-5.5 1.5L12 16l-1.5-5.5L5 9l5.5-1.5L12 2Z" /><path d="m18 15 .8 2.2L21 18l-2.2.8L18 21l-.8-2.2L15 18l2.2-.8L18 15Z" /></>,
  };
  return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>;
}

function ReferenceArtwork({ variant, compact = false }: { variant: ReferenceId; compact?: boolean }) {
  return (
    <div className={`reference-art ${variant} ${compact ? "compact" : ""}`}>
      <div className="reference-sun" />
      <div className="reference-cloud cloud-one" />
      <div className="reference-cloud cloud-two" />
      {variant === "paper" && <div className="paper-shape" />}
      {variant === "orb" && <div className="orb-shape"><span /></div>}
      {variant === "ramp" && <div className="ramp-shape" />}
      <div className="reference-ground" />
    </div>
  );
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
        {!pending && hasReferenceImage && <img
          className="stage-reference-image"
          src={referencePreviewUrl}
          alt="Uploaded reference"
          style={cameraMotion?.enabled ? {
            transform: `translate(${cameraMotion.panX / DEFAULT_WORKFLOW_WIDTH * 100}%, ${cameraMotion.panY / DEFAULT_WORKFLOW_HEIGHT * 100}%) rotate(${cameraMotion.roll}deg) scale(${cameraMotion.zoom})`,
          } : undefined}
        />}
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
        {showPath && gestureTracks.left?.map((track, index) => {
          const path = gesturePointsToPath(track);
          return path ? <path key={`left-${index}`} className={`left-hand-path ${selectedPath?.side === "left" && selectedPath.index === index ? "selected-path" : ""}`} d={path} onClick={(event) => { event.stopPropagation(); onSelectPath?.({ side: "left", index }); }} /> : null;
        })}
        {showPath && gestureTracks.right?.map((track, index) => {
          const path = gesturePointsToPath(track);
          return path ? <path key={`right-${index}`} className={`right-hand-path ${selectedPath?.side === "right" && selectedPath.index === index ? "selected-path" : ""}`} d={path} onClick={(event) => { event.stopPropagation(); onSelectPath?.({ side: "right", index }); }} /> : null;
        })}
        {showPath && gestureTracks.left?.map((track, index) => track.length >= 2 ? <g key={`left-node-${index}`} className={selectedPath?.side === "left" && selectedPath.index === index ? "selected-path-nodes" : ""}><circle className="left-hand-node" cx={track[0].x * STAGE_VIEWBOX_WIDTH} cy={track[0].y * STAGE_VIEWBOX_HEIGHT} r="8" /><circle className="left-hand-node" cx={track[track.length - 1].x * STAGE_VIEWBOX_WIDTH} cy={track[track.length - 1].y * STAGE_VIEWBOX_HEIGHT} r="8" /></g> : null)}
        {showPath && gestureTracks.right?.map((track, index) => track.length >= 2 ? <g key={`right-node-${index}`} className={selectedPath?.side === "right" && selectedPath.index === index ? "selected-path-nodes" : ""}><circle className="right-hand-node" cx={track[0].x * STAGE_VIEWBOX_WIDTH} cy={track[0].y * STAGE_VIEWBOX_HEIGHT} r="8" /><circle className="right-hand-node" cx={track[track.length - 1].x * STAGE_VIEWBOX_WIDTH} cy={track[track.length - 1].y * STAGE_VIEWBOX_HEIGHT} r="8" /></g> : null)}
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
  return <nav className="side-navigation" aria-label="Workspace navigation">
    <div className="brand-mark" title="MotionLab"><Icon name="brand" /></div>
    <div className="nav-primary">{items.map((item) => <button key={item.page} className={page === item.page ? "active" : ""} onClick={() => navigate(item.page)} title={item.label}><Icon name={item.icon} /><span>{item.label}</span></button>)}</div>
    <div className="nav-divider" />
    <div className="nav-secondary">
      <button className={page === "versions" ? "active" : ""} onClick={() => navigate("versions")}><Icon name="versions" /><span>Versions</span></button>
      <button onClick={onExport}><Icon name="export" /><span>Export</span></button>
      <button className={page === "settings" ? "active" : ""} onClick={() => navigate("settings")}><Icon name="settings" /><span>Setting</span></button>
    </div>
    <button className="help-button" title="Help">?</button>
  </nav>;
}

function TopBar({ page, segment, projectName, participant, navigate, onExport }: { page: Page; segment: SelectedSegment | null; projectName: string; participant: string; navigate: (page: Page) => void; onExport: () => void }) {
  const title = page === "create" ? "Create" : page === "text" ? "Text Edit" : page === "motion" ? "Motion Edit" : page === "versions" ? "Versions" : "Setting";
  return <header className="top-bar">
    <div className="page-heading"><h1>{title}</h1>{page === "create" ? <span>Build initial motion</span> : page === "versions" ? <span>Compare, preview, and apply generated takes</span> : segment && <><i>•</i><span>Segment {formatTime(segment.start)} – {formatTime(segment.end)}</span></>}</div>
    <div className="top-actions">
      {(page === "text" || page === "motion" || page === "settings") && <button className="back-button" onClick={() => navigate("create")}>↩ Back to Create</button>}
      <div className="project-name">{projectName}<span>⌄</span></div>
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
}: {
  trackingMode: HandTrackingMode;
  controlTarget: MotionControlTarget;
  gestureTracks: GestureTracks;
  cameraMotion: CameraMotionData;
  onGestureTracksChange: (tracks: GestureTracks) => void;
  onCameraMotionChange: (motion: CameraMotionData) => void;
  onTrackedHandsChange: (hands: TrackedHand[]) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const frameRef = useRef<number | null>(null);
  const tracksRef = useRef<GestureTracks>({});
  const recordingStartedAtRef = useRef<number | null>(null);
  const trackingModeRef = useRef(trackingMode);
  const controlTargetRef = useRef(controlTarget);
  const cameraMotionRef = useRef(cameraMotion);
  const cameraGestureAnchorRef = useRef<CameraGestureAnchor>(null);
  const pinchStatesRef = useRef<Record<HandSide, { pinching: boolean; pinchFrames: number; releaseFrames: number; startedAt: number }>>({
    left: { pinching: false, pinchFrames: 0, releaseFrames: 0, startedAt: 0 },
    right: { pinching: false, pinchFrames: 0, releaseFrames: 0, startedAt: 0 },
  });
  const [cameraState, setCameraState] = useState<"idle" | "requesting" | "active" | "denied">("idle");
  const stopTracking = useCallback(() => {
    if (frameRef.current) window.cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
  }, []);
  useEffect(() => () => {
    stopTracking();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    onTrackedHandsChange([]);
  }, [onTrackedHandsChange, stopTracking]);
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
  }, [controlTarget]);
  useEffect(() => {
    cameraMotionRef.current = cameraMotion;
  }, [cameraMotion]);
  useEffect(() => {
    tracksRef.current = cloneGestureTracks(gestureTracks);
    const hasAnyTrack = Boolean(gestureTracks.left?.some((track) => track.length) || gestureTracks.right?.some((track) => track.length));
    if (!hasAnyTrack) recordingStartedAtRef.current = null;
  }, [gestureTracks]);
  const disableCamera = () => {
    stopTracking();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    const context = canvasRef.current?.getContext("2d");
    if (context && canvasRef.current) context.clearRect(0, 0, canvasRef.current.width, canvasRef.current.height);
    onTrackedHandsChange([]);
    setCameraState("idle");
  };
  const enableCamera = async () => {
    setCameraState("requesting");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      const handLandmarker = await getHandLandmarker();
      tracksRef.current = cloneGestureTracks(gestureTracks);
      const hasExistingTrack = Boolean(gestureTracks.left?.some((track) => track.length) || gestureTracks.right?.some((track) => track.length));
      recordingStartedAtRef.current = hasExistingTrack ? performance.now() - maxGestureTrackTime(gestureTracks) : null;
      pinchStatesRef.current = {
        left: { pinching: false, pinchFrames: 0, releaseFrames: 0, startedAt: 0 },
        right: { pinching: false, pinchFrames: 0, releaseFrames: 0, startedAt: 0 },
      };
      setCameraState("active");
      const trackFrame = () => {
        const video = videoRef.current;
        const canvas = canvasRef.current;
        const context = canvas?.getContext("2d");
        if (!video || !canvas || !context || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
          frameRef.current = window.requestAnimationFrame(trackFrame);
          return;
        }
        let result: HandLandmarkerResult | null = null;
        try {
          result = handLandmarker.detectForVideo(video, performance.now());
        } catch {
          result = null;
        }
        const hands = result?.landmarks ?? [];
        const currentTrackingMode = trackingModeRef.current;
        const trackedHands = hands.flatMap((hand, handIndex) => {
          const handedness = result?.handednesses?.[handIndex]?.[0]?.categoryName?.toLowerCase();
          if (handedness !== "left" && handedness !== "right") return [];
          const side = handedness as HandSide;
          if (currentTrackingMode !== "both" && side !== currentTrackingMode) return [];
          return [{ side, landmarks: hand }];
        });
        drawHandSkeleton(context, trackedHands.map((hand) => hand.landmarks), canvas.width, canvas.height);
        onTrackedHandsChange(trackedHands);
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
            const nextPoint: GesturePoint = {
              x: Math.min(1, Math.max(0, 1 - indexTip.x)),
              y: Math.min(1, Math.max(0, indexTip.y)),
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
                activePinches.push({ side, point: { x: nextPoint.x, y: nextPoint.y } });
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
              commitCameraMotion({
                ...anchor.initial,
                enabled: true,
                panX: Math.round(clampNumber(anchor.initial.panX + (center.x - anchor.center.x) * 160, -80, 80)),
                panY: Math.round(clampNumber(anchor.initial.panY + (center.y - anchor.center.y) * 160, -80, 80)),
                zoom: Number(clampNumber(anchor.initial.zoom * distance / anchor.distance, 0.9, 1.15).toFixed(2)),
                roll: Number(clampNumber(anchor.initial.roll + normalizeAngleDelta(angle - anchor.angle), -8, 8).toFixed(1)),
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
    } catch { setCameraState("denied"); }
  };
  return <aside className="live-camera">
    <div className="live-camera-title"><strong>LIVE CAMERA</strong><span>⌗</span></div>
    <div className="camera-body">
      <video ref={videoRef} muted autoPlay playsInline />
      <canvas ref={canvasRef} className="hand-tracking-canvas" width="320" height="240" />
      {cameraState !== "active" && <div className="camera-placeholder"><div className="camera-symbol"><Icon name="camera" /></div><button onClick={enableCamera} disabled={cameraState === "requesting"}>{cameraState === "requesting" ? "Requesting…" : cameraState === "denied" ? "Retry Camera" : "Enable Camera"}</button>{cameraState === "denied" && <small>Camera access is required for motion input.</small>}</div>}
      {cameraState === "active" ? <button className="camera-off-chip" type="button" onClick={disableCamera} aria-label="Turn off camera">×</button> : <span className="joint-chip">{controlTarget === "camera" ? "✦ Camera" : `✦ ${trackingMode === "both" ? "Both hands" : `${trackingMode[0].toUpperCase()}${trackingMode.slice(1)} hand`}`}</span>}
    </div>
  </aside>;
}

function TrajectoryPreview({
  controlTarget,
  gestureTracks,
  cameraMotion,
}: {
  controlTarget: MotionControlTarget;
  gestureTracks: GestureTracks;
  cameraMotion: CameraMotionData;
}) {
  const hasLivePath = Boolean(gestureTracks.left?.some((track) => track.length) || gestureTracks.right?.some((track) => track.length));
  return <aside className="trajectory-preview">
    <div className="trajectory-title"><strong>{controlTarget === "camera" ? "CAMERA PREVIEW" : "TRAJECTORY PREVIEW"}</strong><span>{controlTarget === "camera" ? cameraMotion.enabled ? "LIVE" : "READY" : hasLivePath ? "LIVE" : "READY"}</span></div>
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
}: {
  referencePreviewUrl?: string;
  gestureTracks: GestureTracks;
  motionMapUrl?: string;
}) {
  return <section className="reference-path-panel">
    <h2><span>4</span> MOTION MAP</h2>
    <div className="reference-path-canvas">
      {motionMapUrl ? <video className="reference-path-video" src={motionMapUrl} muted autoPlay loop playsInline preload="metadata" /> : <>
        {referencePreviewUrl ? <img src={referencePreviewUrl} alt="Reference with trajectory overlay" /> : <div className="reference-path-empty"><Icon name="camera" /></div>}
        <svg className="reference-path-overlay" viewBox={`0 0 ${STAGE_VIEWBOX_WIDTH} ${STAGE_VIEWBOX_HEIGHT}`} aria-hidden="true">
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
        </svg>
      </>}
    </div>
  </section>;
}

function VersionPreview({ version }: { version: MotionVersion }) {
  const { previewUrl, imageOutput, isMotionMapPreview } = getVersionPreviewMedia(version);
  const showOutput = isDisplayableOutput(previewUrl);
  return <div className="version-preview" aria-label={`${version.title} preview`}>
    {showOutput && (imageOutput ? <img src={previewUrl} alt={`${version.title} preview`} /> : <video src={previewUrl} muted autoPlay loop playsInline preload="metadata" />)}
    <span>{isMotionMapPreview ? "Motion map" : version.sourceType === "initial" ? "Initial motion" : version.sourceType === "text_edit" ? "Text edit" : "Motion edit"}</span>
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
        <div><h2 id="version-preview-title">{version.title}</h2><p>{version.sourceType === "initial" ? "Initial Motion" : version.sourceType === "text_edit" ? "Text Edit" : "Motion Edit"}</p></div>
        <button className="version-preview-dialog-close" type="button" aria-label="Close preview" onClick={onClose}>Close</button>
      </div>
      <div className="version-preview-player">
        {showOutput ? imageOutput
          ? <img src={version.outputUrl} alt={`${version.title} full preview`} />
          : <video src={version.outputUrl} controls autoPlay muted playsInline preload="metadata" />
          : <div className="version-empty-preview" />}
      </div>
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
  onConfirm: (input: { file: File; previewUrl: string; versionId: string }) => void;
}) {
  const availableVersions = versions.filter((version) => isDisplayableOutput(version.outputUrl) && version.outputType === "video");
  const [selectedVersionId, setSelectedVersionId] = useState(availableVersions[0]?.id ?? "");
  const [frameTime, setFrameTime] = useState(0);
  const [selectedFrameUrl, setSelectedFrameUrl] = useState("");
  const [frameChoices, setFrameChoices] = useState<FrameChoice[]>([]);
  const [loadingFrames, setLoadingFrames] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const selectedVersion = availableVersions.find((version) => version.id === selectedVersionId) ?? availableVersions[0];
  const activeFrameChoice = frameChoices.find((choice) => Math.abs(choice.time - frameTime) < 0.0001) ?? frameChoices[0] ?? null;

  useEffect(() => {
    if (!selectedVersionId && availableVersions[0]) setSelectedVersionId(availableVersions[0].id);
  }, [availableVersions, selectedVersionId]);

  useEffect(() => {
    if (!selectedVersion?.id) return;
    let cancelled = false;
    setLoadingFrames(true);
    setFrameChoices([]);
    setSelectedFrameUrl("");
    setFrameTime(0);
    void api.getVersionFrames(selectedVersion.id).then((response) => {
      if (cancelled) return;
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
    }).catch(() => {
      if (!cancelled) setFrameChoices([]);
    }).finally(() => {
      if (!cancelled) setLoadingFrames(false);
    });
    return () => { cancelled = true; };
  }, [selectedVersion?.id]);

  const selectExactFrame = (choice: FrameChoice) => {
    setFrameTime(choice.time);
    setSelectedFrameUrl(choice.url);
  };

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

  return <div className="frame-picker-backdrop" role="dialog" aria-modal="true" aria-labelledby="frame-picker-title">
    <div className="frame-picker-modal">
      <div className="frame-picker-heading">
        <h2 id="frame-picker-title">Choose Motion Edit Input Frame</h2>
        <p>Select a generated version, scrub to a frame, then use that frame as the Wan-Move image input.</p>
      </div>
      {availableVersions.length ? <>
        <div className="frame-picker-layout">
          <div className="frame-version-list">
            {availableVersions.map((version, index) => <button type="button" key={version.id} className={version.id === selectedVersion?.id ? "active" : ""} onClick={() => { setSelectedVersionId(version.id); setFrameTime(0); }}>
              <span>V{availableVersions.length - index}</span>
              <strong>{version.title}</strong>
              <small>{version.sourceType === "initial" ? "Initial Motion" : version.sourceType === "text_edit" ? "Text Edit" : "Motion Edit"}</small>
            </button>)}
          </div>
          <div className="frame-picker-main">
            <div className="frame-selected-preview">
              {selectedFrameUrl ? <img src={selectedFrameUrl} alt={`Selected frame ${formatTime(frameTime)}`} /> : <div className="selected-frame-empty large" />}
              <div className="selected-frame-badge"><strong>Selected Frame</strong><span>{formatTime(frameTime)}</span></div>
            </div>
            <div className="selected-frame-summary">
              {selectedFrameUrl ? <img src={selectedFrameUrl} alt={`Selected frame ${formatTime(frameTime)}`} /> : <div className="selected-frame-empty" />}
              <div><strong>Frame {activeFrameChoice?.index ?? 1}</strong><span>{formatTime(frameTime)}</span><small>This exact frame will be sent as the Wan-Move image input.</small></div>
            </div>
            <label className="frame-time-control">
              <span>{loadingFrames ? "Loading" : formatTime(frameTime)}</span>
              <input type="range" min="1" max={Math.max(1, frameChoices.length)} step="1" value={activeFrameChoice?.index ?? 1} onChange={(event) => { const choice = frameChoices[Number(event.target.value) - 1]; if (choice) selectExactFrame(choice); }} />
            </label>
          </div>
        </div>
        <div className="frame-picker-actions">
          <button type="button" onClick={onCancel}>Cancel</button>
          <button type="button" className="primary" disabled={!selectedVersion || capturing} onClick={() => void captureFrame()}>{capturing ? "Capturing..." : "Use This Frame"}</button>
        </div>
      </> : <div className="frame-picker-empty">
        <p>No generated video version is available yet.</p>
        <button type="button" className="primary" onClick={onCancel}>Back to Create</button>
      </div>}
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
              {selectedVersion ? <video src={selectedVersion.outputUrl} muted autoPlay loop playsInline preload="metadata" /> : <div className="selected-frame-empty large" />}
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
  const [page, setPage] = useState<Page>(() => pageFromPath(window.location.pathname));
  const [reference, setReference] = useState<ReferenceId>("paper");
  const [referenceTab, setReferenceTab] = useState<"upload" | "presets">("upload");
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
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [lastMode, setLastMode] = useState<JobMode>("initial");
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [jobError, setJobError] = useState<{ code: string; message: string } | null>(null);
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
  const [aiWorkflowPrompt, setAiWorkflowPrompt] = useState(() => localStorage.getItem(AI_WORKFLOW_PROMPT_STORAGE) ?? "");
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
  const [versionSegments, setVersionSegments] = useState<Record<string, SelectedSegment>>(() => {
    try { return JSON.parse(sessionStorage.getItem("motionlab-version-segments") ?? "{}") as Record<string, SelectedSegment>; }
    catch { return {}; }
  });
  const [textResultReady, setTextResultReady] = useState(false);
  const [textVersionPickerOpen, setTextVersionPickerOpen] = useState(false);
  const [textVersionPickerDismissed, setTextVersionPickerDismissed] = useState(false);
  const [textReferenceVersionId, setTextReferenceVersionId] = useState("");
  const [targetId, setTargetId] = useState("paper");
  const [trackingMode, setTrackingMode] = useState<HandTrackingMode>("left");
  const [motionControlTarget, setMotionControlTarget] = useState<MotionControlTarget>("object");
  const [motionProperty, setMotionProperty] = useState("position");
  const [drawnGestureTracks, setDrawnGestureTracks] = useState<GestureTracks>({});
  const [cameraMotion, setCameraMotion] = useState<CameraMotionData>({ ...DEFAULT_CAMERA_MOTION });
  const [trackedHands, setTrackedHands] = useState<TrackedHand[]>([]);
  const [selectedPath, setSelectedPath] = useState<SelectedPath>(null);
  const [archivedVersions, setArchivedVersions] = useState<MotionVersion[]>([]);
  const [archivedVersionsOpen, setArchivedVersionsOpen] = useState(false);
  const [previewDialogVersionId, setPreviewDialogVersionId] = useState("");
  const smoothing = 40;
  const sensitivity = 55;
  const { versions, refresh: refreshVersions } = useProjectVersions(session?.project.id);

  const detectedSubjects = subjectsByReference[reference];
  const selectedTarget = detectedSubjects.find((subject) => subject.id === targetId) ?? detectedSubjects[1];
  const currentVersion = versions.find((version) => version.id === activeVersion);
  const createPreviewVersion = versions.find((version) => version.id === createPreviewVersionId)
    ?? versions.find((version) => version.sourceType === "initial" && isDisplayableOutput(version.outputUrl));
  const textResultVersion = versions.find((version) => version.id === textResultVersionId);
  const motionResultVersion = versions.find((version) => version.id === motionResultVersionId);
  const previewDialogVersion = versions.find((version) => version.id === previewDialogVersionId) ?? archivedVersions.find((version) => version.id === previewDialogVersionId);
  const createPreviewHasOutput = isDisplayableOutput(createPreviewVersion?.outputUrl);
  const textReferenceVersion = versions.find((version) => version.id === textReferenceVersionId && isSeedanceReferenceVideoCompatible(version));
  const textPreviewVersion = textResultReady ? textResultVersion : textReferenceVersion;
  const textPreviewHasOutput = isDisplayableOutput(textPreviewVersion?.outputUrl);
  const refreshArchivedVersions = useCallback(async () => {
    if (!session?.project.id) return;
    setArchivedVersions((await api.getArchivedVersions(session.project.id)).versions);
  }, [session]);
  const navigate = useCallback((nextPage: Page) => {
    const nextPath = pathForPage(nextPage);
    if (window.location.pathname !== nextPath) window.history.pushState({}, "", nextPath);
    if (nextPage === "text") {
      setTextResultReady(false);
      setTextVersionPickerDismissed(false);
    }
    setPage(nextPage);
  }, [setPage, setTextResultReady, setTextVersionPickerDismissed]);

  useEffect(() => {
    if (window.location.pathname === "/") window.history.replaceState({}, "", "/create");
    const onPopState = () => setPage(pageFromPath(window.location.pathname));
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  useEffect(() => { if (segment) sessionStorage.setItem("motionlab-selected-segment", JSON.stringify(segment)); else sessionStorage.removeItem("motionlab-selected-segment"); }, [segment]);
  useEffect(() => { sessionStorage.setItem("motionlab-version-segments", JSON.stringify(versionSegments)); }, [versionSegments]);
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
  }, [createPreviewVersionId, motionReferencePreviewUrl, motionResultVersionId, page, textPreviewVersion?.id]);
  useEffect(() => { if (!toast) return undefined; const id = window.setTimeout(() => setToast(""), 2400); return () => window.clearTimeout(id); }, [toast]);
  useEffect(() => { if (page === "settings") void refreshArchivedVersions(); }, [page, refreshArchivedVersions]);
  useEffect(() => {
    if (workflowWidth * workflowHeight >= 409600) return;
    setWorkflowWidth(DEFAULT_WORKFLOW_WIDTH);
    setWorkflowHeight(DEFAULT_WORKFLOW_HEIGHT);
    localStorage.setItem(AI_WORKFLOW_WIDTH_STORAGE, String(DEFAULT_WORKFLOW_WIDTH));
    localStorage.setItem(AI_WORKFLOW_HEIGHT_STORAGE, String(DEFAULT_WORKFLOW_HEIGHT));
  }, [workflowHeight, workflowWidth]);

  const onJobSettled = useCallback((result: GetJobResponse) => {
    if (result.job.status === "SUCCEEDED") {
      if (result.version) {
        void refreshVersions().then(() => setActiveVersion(result.version!.id));
        if (result.job.mode === "initial") setCreatePreviewVersionId(result.version.id);
        if (result.job.mode === "text_edit") setTextResultVersionId(result.version.id);
        if (result.job.mode === "motion_edit") setMotionResultVersionId(result.version.id);
        const associatedSegment = result.job.mode === "initial"
          ? { start: 0, end: TOTAL_DURATION, duration: TOTAL_DURATION }
          : segment ?? { start: 0, end: TOTAL_DURATION, duration: TOTAL_DURATION };
        setVersionSegments((current) => ({ ...current, [result.version!.id]: associatedSegment }));
      }
      setPlaying(true);
      if (result.job.mode === "text_edit") setTextResultReady(true);
      if (result.job.mode === "motion_edit") {
        setMotionInputPendingGeneration(false);
        setToast("Motion generated");
      }
      else setToast("Generation completed");
    } else if (result.job.status === "FAILED") setJobError({ code: result.job.error?.code ?? "GENERATION_FAILED", message: result.job.error?.message ?? "Generation failed." });
    else if (result.job.status === "CANCELLED") setToast("Generation cancelled");
  }, [refreshVersions, segment, setActiveVersion, setCreatePreviewVersionId, setJobError, setMotionInputPendingGeneration, setMotionResultVersionId, setPlaying, setTextResultReady, setTextResultVersionId, setToast, setVersionSegments]);
  const { result: jobResult, connectionError } = useJobPolling(activeJobId, { onSettled: onJobSettled });
  const isTerminal = jobResult && ["SUCCEEDED", "FAILED", "CANCELLED"].includes(jobResult.job.status);
  const actualBusy = submitting || uploading || Boolean(activeJobId && (!jobResult || !isTerminal));
  const statusLabel = jobResult ? JOB_STATUS_LABELS[jobResult.job.status] : "";

  const gestureDraft = useMemo<GestureData>(() => {
    const draftDurationMs = Math.round((segment?.duration ?? TOTAL_DURATION) * 1000);
    const leftTracks = (drawnGestureTracks.left ?? []).filter((track) => track.length >= 2);
    const rightTracks = (drawnGestureTracks.right ?? []).filter((track) => track.length >= 2);
    const draft: GestureData = { durationMs: draftDurationMs, cameraMotion: { ...cameraMotion } };
    if (leftTracks.length) draft.leftHand = { pathPoints: leftTracks[leftTracks.length - 1], pathSegments: leftTracks, speedProfile: [smoothing / 100, sensitivity / 100, 0.6] };
    if (rightTracks.length) draft.rightHand = { pathPoints: rightTracks[rightTracks.length - 1], pathSegments: rightTracks, speedProfile: [smoothing / 100, sensitivity / 100, 0.6] };
    const endTimes = [...leftTracks, ...rightTracks].map((track) => track[track.length - 1]?.t).filter((value): value is number => typeof value === "number");
    if (endTimes.length) draft.durationMs = Math.max(1, draftDurationMs, ...endTimes);
    return draft;
  }, [cameraMotion, drawnGestureTracks, segment?.duration, sensitivity, smoothing]);

  const submitGeneration = async (mode: JobMode) => {
    if (!session) return;
    const workflowPrompt = aiWorkflowPrompt.trim();
    const brief = mode === "motion_edit" ? workflowPrompt : intent.trim();
    if (!brief) { setToast(mode === "motion_edit" ? "Add a prompt in Setting first." : "请先填写动画意图。"); return; }
    if (mode === "initial" && !pendingFile && !referenceAssetId) { setToast("Upload a reference image first."); return; }
    if ((mode === "initial" || mode === "text_edit") && !seedanceApiKey.trim()) { setToast("Add Doubao Seedance API key in Setting first."); return; }
    if (mode === "text_edit" && !textReferenceVersion) { setToast("Choose a compatible reference video first."); setTextVersionPickerOpen(true); return; }
    if (mode === "motion_edit" && !motionReferenceFile && !motionReferenceAssetId) { setToast("Choose a version frame first."); setMotionFramePickerOpen(true); return; }
    if (mode === "motion_edit" && !gestureDraft.leftHand && !gestureDraft.rightHand && !gestureDraft.cameraMotion?.enabled) { setToast("Draw an object path or add camera motion first."); return; }
    if (mode === "motion_edit" && !aiWorkflowApiKey.trim()) { setToast("Add RunningHub API key in Setting first."); return; }
    const runningHubWorkflowId = normalizeRunningHubWorkflowId(aiWorkflowId) || DEFAULT_RUNNINGHUB_WORKFLOW_ID;
    setJobError(null); setLastMode(mode); setSubmitting(true);
    if (mode === "motion_edit") {
      setMotionInputPendingGeneration(true);
      setPlaying(false);
    }
    const createGenerationJob = async (forceReferenceUpload = false) => {
      const textBaseVersionId = textReferenceVersion?.id;
      const uploadFile = mode === "motion_edit" ? motionReferenceFile : pendingFile;
      let assetId = forceReferenceUpload ? undefined : mode === "motion_edit" ? motionReferenceAssetId ?? undefined : referenceAssetId ?? undefined;
      if (uploadFile && !assetId) {
        setUploading(true);
        const uploaded = await api.uploadAsset(uploadFile, { projectId: session.project.id, assetType: "reference" });
        assetId = uploaded.asset.id;
        if (mode === "motion_edit") setMotionReferenceAssetId(assetId);
        else { setReferenceAssetId(assetId); setUploadedFileName(uploaded.asset.originalName); }
      }
      return api.createJob({
        clientRequestId: createClientRequestId(), projectId: session.project.id, mode, brief,
        instruction: mode === "initial" || mode === "motion_edit" ? "" : instruction,
        negativePrompt: mode === "motion_edit" ? aiWorkflowNegativePrompt.trim() : undefined,
        referenceAssetId: assetId,
        baseVersionId: mode === "initial" ? null : mode === "motion_edit" ? motionReferenceSourceVersionId || activeVersion || null : textBaseVersionId ?? null,
        gesture: mode === "motion_edit" ? gestureDraft : undefined,
        target: mode === "motion_edit" ? `${motionControlTarget}:${trackingMode}:index_tip:${selectedTarget.id}:${motionProperty}` : mode === "text_edit" ? selectedTarget.id : undefined,
        settings: {
          seed: Math.floor(Math.random() * 2_147_483_647),
          steps: 20,
          durationSeconds: mode === "initial" ? initialDuration : segment?.duration ?? initialDuration,
          width: workflowWidth,
          height: workflowHeight,
          frames: workflowFrames,
          frameRate: workflowFrameRate,
          workflowId: mode === "motion_edit" ? runningHubWorkflowId : undefined,
          seedanceModel: mode === "initial" || mode === "text_edit" ? seedanceModel : undefined,
        },
      });
    };
    const queueJob = (result: Awaited<ReturnType<typeof createGenerationJob>>) => {
      setActiveJobId(result.job.id); setPlaying(false); setTime(segment?.start ?? 0); setToast("Generation queued");
    };
    try {
      queueJob(await createGenerationJob());
    } catch (reason) {
      if (reason instanceof ApiRequestError && reason.code === "SESSION_NOT_FOUND") {
        try {
          await api.startSession(session.participant.code);
          queueJob(await createGenerationJob(true));
          setToast("Session restored. Generation queued");
        } catch (retryReason) {
          setJobError({ code: "SUBMIT_FAILED", message: retryReason instanceof Error ? retryReason.message : "Could not submit generation." });
        }
      } else setJobError({ code: "SUBMIT_FAILED", message: reason instanceof Error ? reason.message : "Could not submit generation." });
    }
    finally { setUploading(false); setSubmitting(false); }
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
    setSeedanceApiKey("");
    setSeedanceModel(DEFAULT_SEEDANCE_MODEL);
    setShowSeedanceApiKey(false);
    setToast("API keys cleared");
  };

  const segmentForVersion = (version: MotionVersion): SelectedSegment => versionSegments[version.id]
    ?? (version.sourceType === "initial"
      ? { start: 0, end: TOTAL_DURATION, duration: TOTAL_DURATION }
      : segment ?? { start: 0, end: TOTAL_DURATION, duration: TOTAL_DURATION });

  const archiveVersion = async (version: MotionVersion) => {
    await api.archiveVersion(version.id);
    if (activeVersion === version.id) setActiveVersion("");
    if (textReferenceVersionId === version.id) setTextReferenceVersionId("");
    await refreshVersions();
    await refreshArchivedVersions();
    setToast("Version archived");
  };

  const deleteArchivedVersion = async (version: MotionVersion) => {
    if (!window.confirm(`Delete ${version.title}?`)) return;
    await api.deleteVersion(version.id);
    if (activeVersion === version.id) setActiveVersion("");
    if (textReferenceVersionId === version.id) setTextReferenceVersionId("");
    await refreshArchivedVersions();
    setToast("Archived version deleted");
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

  if (session === undefined) return <main className="session-gate"><div className="loading-session">Loading study…</div></main>;
  if (session === null) return <SessionGate onStart={startParticipantSession} error={sessionError} />;

  const renderStatus = () => <>{statusLabel && actualBusy && <div className="job-status"><span>{statusLabel}</span><button onClick={() => activeJobId && void api.cancelJob(activeJobId)}>Cancel</button></div>}{connectionError && <div className="connection-warning">连接暂时不稳定，前端会继续重试任务状态。</div>}{jobError && <div className="job-error"><div><strong>{jobError.message}</strong><small>Error {jobError.code}</small></div><button onClick={() => setJobError(null)}>Dismiss</button></div>}</>;
  const hasGeneratedOutput = createPreviewHasOutput;
  const motionGeneratedOutput = page === "motion" && !motionInputPendingGeneration && motionResultVersion?.sourceType === "motion_edit" && isDisplayableOutput(motionResultVersion.outputUrl);
  const motionReferenceInputUrl = motionReferencePreviewUrl || referencePreviewUrl;
  const cropBoxStyle = cropDraft ? {
    left: `${cropDraft.cropX / cropDraft.naturalWidth * 100}%`,
    top: `${cropDraft.cropY / cropDraft.naturalHeight * 100}%`,
    width: `${cropDraft.cropWidth / cropDraft.naturalWidth * 100}%`,
    height: `${cropDraft.cropHeight / cropDraft.naturalHeight * 100}%`,
  } : undefined;

  return <main className="app-shell">
    <SideNavigation page={page} navigate={navigate} onExport={exportState} />
    <section className="app-main">
      <TopBar page={page} segment={segment} projectName={session.project.title} participant={session.participant.code} navigate={navigate} onExport={exportState} />

      {page === "create" && <div className="create-workspace page-workspace">
        <div className="create-left">
          <section className="panel reference-panel">
            <h2>REFERENCE</h2>
            <div className="segmented"><button className={referenceTab === "upload" ? "active" : ""} onClick={() => setReferenceTab("upload")}>Upload</button><button className={referenceTab === "presets" ? "active" : ""} onClick={() => setReferenceTab("presets")}>Presets</button></div>
            {referencePreviewUrl ? <img className="reference-upload-preview" src={referencePreviewUrl} alt="Reference preview" /> : <ReferenceUploadPlaceholder />}
            {referenceTab === "presets" && <div className="reference-thumbs">{referencePresets.map((preset) => <button key={preset.id} className={reference === preset.id ? "active" : ""} title={preset.label} onClick={() => { setReference(preset.id); setTargetId(subjectsByReference[preset.id][1].id); setMotionProperty("position"); }}><ReferenceArtwork variant={preset.id} compact /></button>)}</div>}
            <label className="replace-image"><input type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => { handleUpload(event.target.files?.[0]); event.currentTarget.value = ""; }} /><Icon name="export" /> {uploadedFileName ? "Replace Image" : "Upload Reference"}</label>
          </section>
          <section className="panel initial-panel"><h2>INITIAL MOTION INTENT</h2><textarea aria-label="Initial motion intent" value={intent} onChange={(event) => setIntent(event.target.value)} /><label className="duration-picker"><span>Duration</span><input aria-label="Initial motion duration seconds" type="number" min="4" max="15" step="1" value={initialDuration} onChange={(event) => setInitialDuration(Math.max(4, Math.min(15, Math.round(Number(event.target.value) || 4))))} /></label><button className="primary wide" disabled={!intent.trim() || actualBusy} onClick={() => void submitGeneration("initial")}>{actualBusy && lastMode === "initial" ? "Generating…" : createPreviewHasOutput ? "Regenerate Motion" : "Generate Initial Motion"}</button>{renderStatus()}</section>
        </div>
        <div className="create-center">
          <section ref={createPreviewRef} className="panel preview-panel"><div className="panel-title-row"><h2>MOTION PREVIEW</h2></div><MotionStage referencePreviewUrl={referencePreviewUrl} mode="create" playing={playing} currentTime={time} onTimeChange={setTime} onDurationChange={handleMediaDurationChange} onPlayingChange={setPlaying} fitView={false} showPath={false} previewUrl={createPreviewVersion?.outputUrl} previewType={createPreviewVersion?.outputType} pending={!hasGeneratedOutput} />{hasGeneratedOutput && <PlaybackControls time={time} setTime={setTime} playing={playing} setPlaying={setPlaying} duration={mediaDuration} onFullscreen={() => toggleFullscreen(createPreviewRef.current)} />}<div className="tips-card create-tips"><Icon name="spark" /><div><strong>TIPS</strong><p>Keep prompts focused so generated versions are easier to compare.</p></div></div></section>
        </div>
        <aside className="panel help-panel"><h2>HOW TO START</h2><ol><li><span>1</span><div><strong>Upload Reference</strong><p>Upload a 16:9 reference image for the first generation.</p></div></li><li><span>2</span><div><strong>Generate Motion</strong><p>Create an initial video from the reference and motion intent.</p></div></li><li><span>3</span><div><strong>Refine</strong><p>Use Text Edit or Motion Edit from the left toolbar when needed.</p></div></li></ol></aside>
      </div>}

      {page === "text" && <div className="edit-workspace text-workspace page-workspace">
        <section ref={textPreviewRef} className="panel focused-preview"><div className="panel-title-row"><h2>PREVIEW</h2><div className="preview-toolbar"><button onClick={() => setTextVersionPickerOpen(true)}>Choose Version</button><span className="version-pill">{textPreviewHasOutput ? textResultReady ? "Edited Version" : "Reference Video" : "Empty"}</span></div></div><MotionStage referencePreviewUrl={undefined} mode="text" playing={playing} currentTime={time} segment={segment} onTimeChange={setTime} onDurationChange={handleMediaDurationChange} onPlayingChange={setPlaying} fitView={false} showPath={false} previewUrl={textPreviewVersion?.outputUrl} previewType={textPreviewVersion?.outputType} pending={!textPreviewHasOutput} />{textPreviewHasOutput && <PlaybackControls time={time} setTime={setTime} playing={playing} setPlaying={setPlaying} duration={mediaDuration} segment={segment} onFullscreen={() => toggleFullscreen(textPreviewRef.current)} />}</section>
        <aside className="panel instruction-panel"><h2>TEXT INSTRUCTION</h2>{textReferenceVersion ? <div className="selected-reference-video"><VersionPreview version={textReferenceVersion} /><div><strong>{textReferenceVersion.title}</strong><small>Reference video for this text edit</small></div></div> : <button className="choose-reference-button" type="button" onClick={() => setTextVersionPickerOpen(true)}>Choose Reference Video</button>}<div className="textarea-wrap"><textarea aria-label="Text instruction" maxLength={500} value={instruction} onChange={(event) => setInstruction(event.target.value)} /><small>{instruction.length}/500</small></div>{renderStatus()}<div className="instruction-actions">{!textResultReady ? <button className="primary wide" disabled={!instruction.trim() || actualBusy || !textReferenceVersion} onClick={() => void submitGeneration("text_edit")}>{actualBusy && lastMode === "text_edit" ? "Generating…" : "Generate Text Edit"}</button> : <><button className="wide" disabled={actualBusy} onClick={() => { setTextResultReady(false); void submitGeneration("text_edit"); }}>Try Another Version</button><button className="primary wide" onClick={() => { setToast("Text edit applied"); navigate("create"); }}>Apply to Segment</button></>}</div></aside>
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
              previewUrl={motionGeneratedOutput ? motionResultVersion?.outputUrl : undefined}
              previewType={motionResultVersion?.outputType}
              gestureTracks={drawnGestureTracks}
              trackedHands={trackedHands}
              selectedPath={selectedPath}
              onSelectPath={setSelectedPath}
              cameraMotion={cameraMotion}
              pending={!motionGeneratedOutput && !motionReferenceInputUrl}
            />
          </div>
          {motionGeneratedOutput && <PlaybackControls time={time} setTime={setTime} playing={playing} setPlaying={setPlaying} duration={mediaDuration} segment={segment} onFullscreen={() => toggleFullscreen(motionPreviewRef.current)} />}
          <div className="path-actions"><button onClick={deleteSelectedPath} disabled={!selectedPath}>Delete Path</button></div>
          {renderStatus()}
        </section>
        <aside className="panel mapping-inspector">
          <section className="control-mode-section">
            <h2><span>1</span> CONTROL MODE</h2>
            <div className="motion-control-grid">
              <button className={motionControlTarget === "object" ? "active" : ""} onClick={() => setMotionControlTarget("object")}>Object Motion</button>
              <button className={motionControlTarget === "camera" ? "active" : ""} onClick={() => {
                setMotionControlTarget("camera");
                setTrackingMode("both");
              }}>Camera Motion</button>
            </div>
            <div className="hand-mode-grid">{([
              ["left", "Left Hand"],
              ["right", "Right Hand"],
              ["both", "Both Hands"],
            ] as Array<[HandTrackingMode, string]>).map(([mode, label]) => <button key={mode} className={trackingMode === mode ? "active" : ""} onClick={() => setTrackingMode(mode)}>{label}</button>)}</div>
          </section>
          <section className="capture-preview-panel">
            <h2><span>2</span> LIVE INPUT</h2>
            <div className="capture-preview-grid">
              <LiveCameraOverlay
                trackingMode={trackingMode}
                controlTarget={motionControlTarget}
                gestureTracks={drawnGestureTracks}
                cameraMotion={cameraMotion}
                onGestureTracksChange={setDrawnGestureTracks}
                onCameraMotionChange={setCameraMotion}
                onTrackedHandsChange={setTrackedHands}
              />
              <TrajectoryPreview controlTarget={motionControlTarget} gestureTracks={drawnGestureTracks} cameraMotion={cameraMotion} />
            </div>
          </section>
          {motionControlTarget === "object" ? <section>
            <h2><span>3</span> MOTION PROPERTY</h2>
            <select aria-label="Motion property" value={motionProperty} onChange={(event) => setMotionProperty(event.target.value)}>{propertyOptions[selectedTarget.type].map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select>
          </section> : <section>
            <h2><span>3</span> CAMERA TRANSFORM</h2>
            <CameraMotionControls value={cameraMotion} onChange={setCameraMotion} />
          </section>}
          <ReferencePathPreview referencePreviewUrl={motionReferenceInputUrl} gestureTracks={drawnGestureTracks} motionMapUrl={motionGeneratedOutput ? motionResultVersion?.motionMapUrl ?? undefined : undefined} />
          <div className="capture-actions"><button className="primary wide" disabled={actualBusy || !motionReferencePreviewUrl} onClick={() => void submitGeneration("motion_edit")}>{actualBusy ? "Generating…" : "Generate"}</button></div>
        </aside>
      </div>}

      {page === "versions" && <section className="versions-workspace page-workspace">
        <div className="versions-intro"><div><h2>VERSION WORKSPACE</h2><p>Preview each generated take, compare its source and apply it to the associated segment.</p></div><span>{versions.length} version{versions.length === 1 ? "" : "s"}</span></div>
        {versions.length ? <div className="version-card-grid">{versions.map((version, index) => {
          const versionSegment = segmentForVersion(version);
          const isActive = version.id === activeVersion;
          return <article className={`version-card ${isActive ? "active" : ""}`} key={version.id}>
            <VersionPreview version={version} />
            <div className="version-card-heading"><span>V{versions.length - index}</span><div><strong>{version.title}</strong><small>{version.sourceType === "initial" ? "Initial Motion" : version.sourceType === "text_edit" ? "Text Edit" : "Motion Edit"}</small></div>{isActive && <em>Active</em>}</div>
            <div className="version-segment"><span>SEGMENT</span><strong>{formatTime(versionSegment.start)} – {formatTime(versionSegment.end)}</strong><small>{versionSegment.duration.toFixed(2)}s</small></div>
            <p className="version-description">{version.instruction || version.brief || "Generated motion take"}</p>
            <div className="version-card-actions"><button className="primary" onClick={() => setPreviewDialogVersionId(version.id)}>Preview</button><button onClick={() => void archiveVersion(version)}>Archive</button></div>
          </article>;
        })}</div> : <div className="empty-versions panel"><Icon name="versions" /><h2>No versions yet</h2><p>Generate an initial motion in Create to begin comparing versions.</p><button className="primary" onClick={() => navigate("create")}>Go to Create</button></div>}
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
          <label className="settings-field">
            <span>Prompt</span>
            <textarea className="settings-prompt" aria-label="RunningHub Wan-Move prompt" value={aiWorkflowPrompt} onChange={(event) => setAiWorkflowPrompt(event.target.value)} placeholder="Describe the motion and visual result for Wan-Move" />
          </label>
          <label className="settings-field">
            <span>Negative Prompt</span>
            <textarea className="settings-prompt" aria-label="RunningHub Wan-Move negative prompt" value={aiWorkflowNegativePrompt} onChange={(event) => setAiWorkflowNegativePrompt(event.target.value)} placeholder="Describe what the video should avoid" />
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
        <aside className="panel archived-panel">
          <div className="settings-heading">
            <h2>ARCHIVED VERSIONS</h2>
            <p>Archived versions are kept out of the main Versions page until you delete them here.</p>
          </div>
          <button className="archive-toggle" type="button" onClick={() => { setArchivedVersionsOpen((open) => !open); void refreshArchivedVersions(); }}>
            {archivedVersionsOpen ? "Hide Archived Versions" : "Show Archived Versions"}
            <span>{archivedVersions.length}</span>
          </button>
          {archivedVersionsOpen && <div className="archived-version-list">
            {archivedVersions.length ? archivedVersions.map((version) => <article key={version.id} className="archived-version-item">
              <VersionPreview version={version} />
              <div>
                <strong>{version.title}</strong>
                <small>{version.sourceType === "initial" ? "Initial Motion" : version.sourceType === "text_edit" ? "Text Edit" : "Motion Edit"}</small>
              </div>
              <div className="archived-actions"><button type="button" onClick={() => setPreviewDialogVersionId(version.id)}>Preview</button><button type="button" onClick={() => void deleteArchivedVersion(version)}>Delete</button></div>
            </article>) : <p className="archived-empty">No archived versions.</p>}
          </div>}
        </aside>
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
        setMotionReferencePreviewUrl(previewUrl);
        setMotionReferenceAssetId(null);
        setMotionReferenceSourceVersionId(versionId);
        setActiveVersion("");
        setMotionResultVersionId("");
        setMotionInputPendingGeneration(true);
        setPlaying(false);
        setTime(segment?.start ?? 0);
        setJobError(null);
        setMotionFramePickerOpen(false);
        setToast("Motion input frame selected");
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
        setTextResultReady(false);
        setPlaying(false);
        setTime(segment?.start ?? 0);
        setTextVersionPickerOpen(false);
        setTextVersionPickerDismissed(true);
      }}
    />}
    {previewDialogVersion && <VersionPreviewDialog
      version={previewDialogVersion}
      onClose={() => setPreviewDialogVersionId("")}
    />}
    {toast && <div className="toast" role="status">{toast}</div>}
  </main>;
}

export default App;
