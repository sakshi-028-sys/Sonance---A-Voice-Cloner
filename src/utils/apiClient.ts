export class ApiResponseError extends Error {
  status: number;
  requestId?: string;
  failingEngine?: string;

  constructor(
    message: string,
    status = 500,
    requestId?: string,
    failingEngine?: string
  ) {
    super(message);
    this.name = "ApiResponseError";
    this.status = status;
    this.requestId = requestId;
    this.failingEngine = failingEngine;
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
      throw new ApiResponseError(
        `Endpoint unavailable (HTTP ${res.status}). Primary browser-native AI runs directly on-device with no server needed.`,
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
    throw new ApiResponseError(
      `Optional backend endpoint returned HTML (HTTP ${res.status}).`,
      res.status || 500
    );
  }

  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    throw new ApiResponseError(
      `Unexpected non-JSON response (HTTP ${res.status}).`,
      res.status || 500
    );
  }

  if (!res.ok) {
    const errObj = data as {
      error?: string;
      errorMessage?: string;
      message?: string;
      requestId?: string;
      failingEngine?: string;
    };
    const extracted = errObj?.error || errObj?.errorMessage || errObj?.message;
    throw new ApiResponseError(
      extracted || `Request failed with HTTP ${res.status}.`,
      res.status,
      errObj?.requestId,
      errObj?.failingEngine
    );
  }

  return data as T;
}
