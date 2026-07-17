export const AI_WORKFLOW_API_KEY_STORAGE = "motionlab-ai-workflow-api-key";
export const AI_WORKFLOW_PROMPT_STORAGE = "motionlab-ai-workflow-prompt";
export const AI_WORKFLOW_NEGATIVE_PROMPT_STORAGE = "motionlab-ai-workflow-negative-prompt";

export function getAiWorkflowApiKey() {
  if (typeof window === "undefined") return "";
  return localStorage.getItem(AI_WORKFLOW_API_KEY_STORAGE)?.trim() ?? "";
}

export function getAiWorkflowPrompt() {
  if (typeof window === "undefined") return "";
  return localStorage.getItem(AI_WORKFLOW_PROMPT_STORAGE)?.trim() ?? "";
}

export function getAiWorkflowNegativePrompt() {
  if (typeof window === "undefined") return "";
  return localStorage.getItem(AI_WORKFLOW_NEGATIVE_PROMPT_STORAGE)?.trim() ?? "";
}
