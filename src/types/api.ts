import type { CreateJobInput, Job } from "./job";
import type { MotionVersion } from "./version";
import type { MotionWork, WorkClipInput } from "./work";
import type { ParticipantSession, UploadedAsset } from "./project";

export type StartSessionResponse = ParticipantSession;
export type CurrentSessionResponse = ParticipantSession;

export interface UploadAssetInput {
  projectId: string;
  assetType: "reference" | "gesture" | "other";
}
export interface UploadAssetResponse { asset: UploadedAsset }
export interface CreateJobResponse { job: Job }
export interface GetJobResponse { job: Job; version: MotionVersion | null }
export interface CancelJobResponse { job: Job }
export interface GetVersionsResponse { versions: MotionVersion[] }
export interface VersionActionResponse { version: MotionVersion }
export interface DeleteVersionResponse { ok: true }
export interface ExtractedFrame {
  index: number;
  time: number;
  url: string;
}
export interface GetVersionFramesResponse { frames: ExtractedFrame[] }
export interface GetWorksResponse { works: MotionWork[] }
export interface CreateWorkInput {
  projectId: string;
  title?: string;
  clips: WorkClipInput[];
}
export interface CreateWorkResponse { work: MotionWork }
export interface DeleteWorkResponse { ok: true }

export interface LogEventInput {
  projectId: string;
  eventType: string;
  eventData?: Record<string, unknown>;
}

export interface GetSemanticPromptsResponse {
  semanticPrompts: Record<"open_palm" | "pinch" | "fist", string>;
}

export interface ApiService {
  startSession(participantCode: string): Promise<StartSessionResponse>;
  getCurrentSession(): Promise<CurrentSessionResponse>;
  getSemanticPrompts(): Promise<GetSemanticPromptsResponse>;
  uploadAsset(file: File, input: UploadAssetInput): Promise<UploadAssetResponse>;
  createJob(input: CreateJobInput): Promise<CreateJobResponse>;
  getJob(jobId: string, options?: { signal?: AbortSignal }): Promise<GetJobResponse>;
  cancelJob(jobId: string): Promise<CancelJobResponse>;
  getProjectVersions(projectId: string): Promise<GetVersionsResponse>;
  getArchivedVersions(projectId: string): Promise<GetVersionsResponse>;
  archiveVersion(versionId: string): Promise<VersionActionResponse>;
  deleteVersion(versionId: string): Promise<DeleteVersionResponse>;
  getVersionFrames(versionId: string): Promise<GetVersionFramesResponse>;
  getProjectWorks(projectId: string): Promise<GetWorksResponse>;
  createWork(input: CreateWorkInput): Promise<CreateWorkResponse>;
  deleteWork(workId: string): Promise<DeleteWorkResponse>;
  logEvent(input: LogEventInput): Promise<void>;
}
