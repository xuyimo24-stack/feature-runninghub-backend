const rawBaseUrl = import.meta.env.VITE_API_BASE_URL?.trim() || "";
export const API_BASE_URL = rawBaseUrl.replace(/\/$/, "");

export class ApiRequestError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export async function apiRequest<T>(path: string, options: RequestInit = {}) {
  const isForm = options.body instanceof FormData;
  const method = String(options.method || "GET").toUpperCase();
  // Job creation is idempotent through clientRequestId on the server. Retrying
  // the same payload recovers a lost Funnel response without creating or
  // charging for a second generation. GET requests are naturally safe too.
  const retryable = method === "GET" || (method === "POST" && path === "/api/jobs");
  const maxAttempts = retryable ? 3 : 1;
  let response: Response | undefined;
  let networkError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      response = await fetch(`${API_BASE_URL}${path}`, {
        ...options,
        credentials: "include",
        headers: isForm ? options.headers : { "Content-Type": "application/json", ...options.headers },
      });
      const transientGatewayFailure = [502, 503, 504].includes(response.status);
      if (retryable && transientGatewayFailure && attempt < maxAttempts - 1) {
        await response.body?.cancel().catch(() => undefined);
        await new Promise((resolve) => window.setTimeout(resolve, attempt === 0 ? 500 : 1200));
        continue;
      }
      break;
    } catch (error) {
      networkError = error;
      if (!retryable || options.signal?.aborted || attempt === maxAttempts - 1) throw error;
      await new Promise((resolve) => window.setTimeout(resolve, attempt === 0 ? 450 : 1100));
    }
  }
  if (!response) throw networkError instanceof Error ? networkError : new Error("网络请求失败。");
  const payload = await response.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
  if (!response.ok) {
    throw new ApiRequestError(
      payload?.error?.message ?? `请求失败，状态码：${response.status}`,
      response.status,
      payload?.error?.code,
    );
  }
  return payload as T;
}

export function resolveApiUrl(url?: string) {
  if (!url || /^(https?:|blob:|data:)/i.test(url) || !API_BASE_URL) return url;
  return `${API_BASE_URL}${url.startsWith("/") ? url : `/${url}`}`;
}
