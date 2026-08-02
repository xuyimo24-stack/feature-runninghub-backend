import type { JobMode } from "./job";

export interface WorkClipInput {
  versionId: string;
  start: number;
  end: number;
}

export interface MotionWorkClip extends WorkClipInput {
  title: string;
  sourceType: JobMode;
  duration: number;
}

export interface MotionWork {
  id: string;
  projectId: string;
  title: string;
  outputUrl: string;
  posterUrl?: string | null;
  outputType: "video";
  mimeType: "video/mp4";
  fileName: string;
  duration: number;
  clips: MotionWorkClip[];
  createdAt: string;
}
