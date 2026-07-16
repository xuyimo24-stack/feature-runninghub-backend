export const AI_WORKFLOW_API_KEY_STORAGE = "motionlab-ai-workflow-api-key";

export function getAiWorkflowApiKey() {
  if (typeof window === "undefined") return "";
  return localStorage.getItem(AI_WORKFLOW_API_KEY_STORAGE)?.trim() ?? "";
}
