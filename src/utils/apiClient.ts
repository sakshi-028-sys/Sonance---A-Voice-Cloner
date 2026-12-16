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

export async function safeFetchJson<T = Record<string, unknown>>(
  url: string,
  init?: RequestInit
): Promise<T> {
  const res = await fetch(url, init);
  const text = await res.text();
  const trimmed = text.trim();

  if (!trimmed) {
    if (!res.ok) {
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
    if (res.status === 502 || res.status === 503 || res.status === 504) {
      throw new ApiResponseError(
        `Live server gateway timed out or is restarting (HTTP ${res.status}). Please retry in a moment.`,
        res.status
      );
    }
    throw new ApiResponseError(
      `Live API endpoint returned HTML instead of JSON (HTTP ${res.status}). Ensure the latest backend server is deployed and running.`,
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
    const errObj = data as { error?: string; message?: string; requiresPaidKey?: boolean };
    throw new ApiResponseError(
      errObj?.error || errObj?.message || `Request failed with HTTP ${res.status}.`,
      res.status,
      Boolean(errObj?.requiresPaidKey)
    );
  }

  return data as T;
}
