import type { ApiService, MotionVersion, MotionWork, UploadedAsset } from "../types";
import { getAiWorkflowApiKey, getSeedanceApiKey } from "../utils/ai-workflow-api-key";
import { apiRequest, resolveApiUrl } from "./client";

const normalizeVersion = (version: MotionVersion): MotionVersion => ({
  ...version,
  outputUrl: resolveApiUrl(version.outputUrl) ?? version.outputUrl,
  previewUrl: version.previewUrl ? resolveApiUrl(version.previewUrl) ?? version.previewUrl : version.previewUrl,
  motionMapUrl: version.motionMapUrl ? resolveApiUrl(version.motionMapUrl) ?? version.motionMapUrl : version.motionMapUrl,
});

const normalizeAsset = (asset: UploadedAsset): UploadedAsset => ({
  ...asset,
  previewUrl: resolveApiUrl(asset.previewUrl),
});

const normalizeWork = (work: MotionWork): MotionWork => ({
  ...work,
  outputUrl: resolveApiUrl(work.outputUrl) ?? work.outputUrl,
});

export const realApi: ApiService = {
  startSession(participantCode) {
    return apiRequest("/api/session/start", { method: "POST", body: JSON.stringify({ participantCode }) });
  },
  getCurrentSession() {
    return apiRequest("/api/session/current");
  },
  async uploadAsset(file, input) {
    const formData = new FormData();
    formData.append("file", file);
    formData.append("projectId", input.projectId);
    formData.append("assetType", input.assetType);
    const response = await apiRequest<Awaited<ReturnType<ApiService["uploadAsset"]>>>("/api/assets", { method: "POST", body: formData });
    return { asset: normalizeAsset(response.asset) };
  },
  createJob(input) {
    const runningHubApiKey = getAiWorkflowApiKey();
    const seedanceApiKey = getSeedanceApiKey();
    return apiRequest("/api/jobs", {
      method: "POST",
      headers: {
        ...(runningHubApiKey ? { "x-runninghub-api-key": runningHubApiKey } : {}),
        ...(seedanceApiKey ? { "x-seedance-api-key": seedanceApiKey } : {}),
      },
      body: JSON.stringify(input),
    });
  },
  async getJob(jobId, options) {
    const response = await apiRequest<Awaited<ReturnType<ApiService["getJob"]>>>(`/api/jobs/${encodeURIComponent(jobId)}`, { signal: options?.signal });
    return { ...response, version: response.version ? normalizeVersion(response.version) : null };
  },
  cancelJob(jobId) {
    return apiRequest(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: "POST" });
  },
  async getProjectVersions(projectId) {
    const response = await apiRequest<Awaited<ReturnType<ApiService["getProjectVersions"]>>>(`/api/projects/${encodeURIComponent(projectId)}/versions`);
    return { versions: response.versions.map(normalizeVersion) };
  },
  async getArchivedVersions(projectId) {
    const response = await apiRequest<Awaited<ReturnType<ApiService["getArchivedVersions"]>>>(`/api/projects/${encodeURIComponent(projectId)}/versions/archived`);
    return { versions: response.versions.map(normalizeVersion) };
  },
  async archiveVersion(versionId) {
    const response = await apiRequest<Awaited<ReturnType<ApiService["archiveVersion"]>>>(`/api/versions/${encodeURIComponent(versionId)}/archive`, { method: "POST" });
    return { version: normalizeVersion(response.version) };
  },
  deleteVersion(versionId) {
    return apiRequest(`/api/versions/${encodeURIComponent(versionId)}`, { method: "DELETE" });
  },
  async getVersionFrames(versionId) {
    const response = await apiRequest<Awaited<ReturnType<ApiService["getVersionFrames"]>>>(`/api/versions/${encodeURIComponent(versionId)}/frames`);
    return { frames: response.frames.map((frame) => ({ ...frame, url: resolveApiUrl(frame.url) ?? frame.url })) };
  },
  async getProjectWorks(projectId) {
    const response = await apiRequest<Awaited<ReturnType<ApiService["getProjectWorks"]>>>(`/api/projects/${encodeURIComponent(projectId)}/works`);
    return { works: response.works.map(normalizeWork) };
  },
  async createWork(input) {
    const response = await apiRequest<Awaited<ReturnType<ApiService["createWork"]>>>("/api/works", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return { work: normalizeWork(response.work) };
  },
  deleteWork(workId) {
    return apiRequest(`/api/works/${encodeURIComponent(workId)}`, { method: "DELETE" });
  },
  async logEvent(input) {
    await apiRequest("/api/events", { method: "POST", body: JSON.stringify(input) });
  },
};
