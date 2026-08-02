import type { JobMode } from "./job";

export type MotionOutputType = "video" | "image" | "gif" | "json" | "unknown";

export interface MotionVersion {
  id: string;
  projectId: string;
  sourceJobId: string;
  parentVersionId?: string | null;
  title: string;
  sourceType: JobMode;
  target?: string;
  brief?: string;
  instruction?: string;
  outputUrl: string;
  outputType: MotionOutputType;
  mimeType?: string;
  fileName?: string;
  previewUrl?: string | null;
  posterUrl?: string | null;
  previewRemoteUrl?: string | null;
  remoteOutputUrl?: string | null;
  motionMapUrl?: string | null;
  motionMapRemoteUrl?: string | null;
  videoWidth?: number;
  videoHeight?: number;
  pixelCount?: number;
  duration?: number;
  provider?: "seedance" | "runninghub" | string;
  model?: string | null;
  localArchiveStatus?: "pending" | "ready" | "failed";
  archivedAt?: string | null;
  createdAt: string;
}
