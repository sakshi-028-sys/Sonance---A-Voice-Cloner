export class ApiResponseError extends Error {
  status: number;
  requiresPaidKey?: boolean;

  constructor(message: string, status = 500, requiresPaidKey = false) {
    super(message);
    this.name = "ApiResponseError";
    this.status = status;
    this.requiresPaidKey = requiresPaidKey;
  }
}

function resolveApiUrl(url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  const configuredBase = (
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env
      ?.VITE_API_BASE_URL || ""
  )
    .trim()
    .replace(/\/+$/, "");
  if (!configuredBase) return url;
  return `${configuredBase}${url.startsWith("/") ? url : `/${url}`}`;
}

export async function safeFetchJson<T = Record<string, unknown>>(
  url: string,
  init?: RequestInit
): Promise<T> {
  const targetUrl = resolveApiUrl(url);
  const res = await fetch(targetUrl, init);
  const text = await res.text();
  const trimmed = text.trim();

  if (!trimmed) {
    if (!res.ok) {
      if (res.status === 404 || res.status === 405) {
        throw new ApiResponseError(
          `Backend API endpoint is unavailable on this static host (HTTP ${res.status}). Deploy the Netlify Functions backend with GEMINI_API_KEY configured, or set VITE_API_BASE_URL to your live server URL.`,
          res.status
        );
      }
      throw new ApiResponseError(
        `Server returned an empty error response (HTTP ${res.status}).`,
        res.status
      );
    }
    return {} as T;
  }

  const looksLikeHtml =
    trimmed.startsWith("<") ||
    trimmed.toLowerCase().startsWith("<!doctype") ||
    trimmed.toLowerCase().startsWith("<html");

  if (looksLikeHtml) {
    if (res.status === 413) {
      throw new ApiResponseError(
        "Media payload is too large for the live server (limit ~20 MB). Please upload a shorter clip or MP3.",
        413
      );
    }
    if (res.status === 404 || res.status === 405) {
      throw new ApiResponseError(
        `Backend API endpoint is unavailable on this static host (HTTP ${res.status}). Deploy the Netlify Functions backend with GEMINI_API_KEY configured, or set VITE_API_BASE_URL to your live server URL.`,
        res.status
      );
    }
    if (res.status === 502 || res.status === 503 || res.status === 504) {
      throw new ApiResponseError(
        `Live server gateway timed out or is restarting (HTTP ${res.status}). Please retry in a moment.`,
        res.status
      );
    }
    throw new ApiResponseError(
      `Live API endpoint returned HTML instead of JSON (HTTP ${res.status}). Ensure the backend API server or Netlify Function is deployed and running.`,
      res.status || 500
    );
  }

  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    throw new ApiResponseError(
      `Unexpected non-JSON response from server (HTTP ${res.status}).`,
      res.status || 500
    );
  }

  if (!res.ok) {
    const errObj = data as {
      error?: string;
      errorMessage?: string;
      message?: string;
      requiresPaidKey?: boolean;
    };
    const extracted = errObj?.error || errObj?.errorMessage || errObj?.message;
    const fallbackMsg =
      res.status === 502 || res.status === 504
        ? `Live API function timed out or crashed (HTTP ${res.status}). Retry with a shorter script or High-Quota Fast mode, or check GEMINI_API_KEY in Netlify environment variables.`
        : `Request failed with HTTP ${res.status}.`;
    throw new ApiResponseError(
      extracted || fallbackMsg,
      res.status,
      Boolean(errObj?.requiresPaidKey)
    );
  }

  return data as T;
}
