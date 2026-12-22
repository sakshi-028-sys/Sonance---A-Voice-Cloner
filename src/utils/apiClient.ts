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

function shouldUseSameOriginApi(configuredBase: string): boolean {
  if (!configuredBase || typeof window === "undefined") return true;
  try {
    const baseUrl = new URL(configuredBase, window.location.origin);
    if (baseUrl.origin === window.location.origin) return true;
    const host = window.location.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host.endsWith(".run.app") ||
      host.endsWith(".aistudio.google.com") ||
      host.endsWith(".netlify.app")
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

function resolveApiUrl(url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  const normalizedPath = url.startsWith("/") ? url : `/${url}`;
  const configuredBase = (
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env
      ?.VITE_API_BASE_URL || ""
  )
    .trim()
    .replace(/\/+$/, "");
  if (!configuredBase || shouldUseSameOriginApi(configuredBase)) {
    return normalizedPath;
  }
  return `${configuredBase}${normalizedPath}`;
}

async function clearStaleServiceWorkers(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  let cleared = false;
  try {
    if ("serviceWorker" in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      if (registrations.length > 0) {
        await Promise.all(registrations.map((reg) => reg.unregister().catch(() => false)));
        cleared = true;
      }
    }
    if ("caches" in window) {
      const keys = await window.caches.keys();
      if (keys.length > 0) {
        await Promise.all(keys.map((key) => window.caches.delete(key).catch(() => false)));
        cleared = true;
      }
    }
  } catch {
    // Ignore storage/serviceWorker access errors in restricted iframes.
  }
  return cleared;
}

const STALE_ENDPOINT_MESSAGE =
  "The deployed backend for this URL is still running an older browser-only build. Redeploy this restored version (with GEMINI_API_KEY configured in your Netlify environment variables), or hard-refresh if your browser cached an older service worker.";

export async function safeFetchJson<T = Record<string, unknown>>(
  url: string,
  init?: RequestInit,
  _retried = false
): Promise<T> {
  const targetUrl = _retried && !/^https?:\/\//i.test(url)
    ? (url.startsWith("/") ? url : `/${url}`)
    : resolveApiUrl(url);
  const res = await fetch(
    targetUrl,
    _retried ? { ...init, cache: "no-store" } : init
  );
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
    if (extracted && /endpoint is not active/i.test(extracted)) {
      if (!_retried) {
        const cleared = await clearStaleServiceWorkers();
        if (cleared || targetUrl !== url) {
          return safeFetchJson<T>(url, init, true);
        }
      }
      throw new ApiResponseError(STALE_ENDPOINT_MESSAGE, res.status);
    }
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
