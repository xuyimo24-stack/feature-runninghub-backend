export const AI_WORKFLOW_API_KEY_STORAGE = "motionlab-ai-workflow-api-key";
export const AI_WORKFLOW_ID_STORAGE = "motionlab-ai-workflow-id";
export const SEEDANCE_API_KEY_STORAGE = "motionlab-seedance-api-key";
export const SEEDANCE_MODEL_STORAGE = "motionlab-seedance-model";
export const AI_WORKFLOW_PROMPT_STORAGE = "motionlab-ai-workflow-prompt";
export const AI_WORKFLOW_NEGATIVE_PROMPT_STORAGE = "motionlab-ai-workflow-negative-prompt";
export const AI_WORKFLOW_WIDTH_STORAGE = "motionlab-ai-workflow-width";
export const AI_WORKFLOW_HEIGHT_STORAGE = "motionlab-ai-workflow-height";
export const AI_WORKFLOW_FRAMES_STORAGE = "motionlab-ai-workflow-frames";
export const AI_WORKFLOW_FRAME_RATE_STORAGE = "motionlab-ai-workflow-frame-rate";
export const GESTURE_SEMANTIC_OPEN_PALM_PROMPT_STORAGE = "motionlab-gesture-semantic-open-palm-prompt";
export const GESTURE_SEMANTIC_PINCH_PROMPT_STORAGE = "motionlab-gesture-semantic-pinch-prompt";
export const GESTURE_SEMANTIC_FIST_PROMPT_STORAGE = "motionlab-gesture-semantic-fist-prompt";

export function getAiWorkflowApiKey() {
  if (typeof window === "undefined") return "";
  return localStorage.getItem(AI_WORKFLOW_API_KEY_STORAGE)?.trim() ?? "";
}

export function getAiWorkflowId() {
  if (typeof window === "undefined") return "";
  return localStorage.getItem(AI_WORKFLOW_ID_STORAGE)?.trim() ?? "";
}

export function getSeedanceApiKey() {
  if (typeof window === "undefined") return "";
  return localStorage.getItem(SEEDANCE_API_KEY_STORAGE)?.trim() ?? "";
}

export function getSeedanceModel() {
  if (typeof window === "undefined") return "";
  return localStorage.getItem(SEEDANCE_MODEL_STORAGE)?.trim() ?? "";
}

export function getAiWorkflowPrompt() {
  if (typeof window === "undefined") return "";
  return localStorage.getItem(AI_WORKFLOW_PROMPT_STORAGE)?.trim() ?? "";
}

export function getAiWorkflowNegativePrompt() {
  if (typeof window === "undefined") return "";
  return localStorage.getItem(AI_WORKFLOW_NEGATIVE_PROMPT_STORAGE)?.trim() ?? "";
}
