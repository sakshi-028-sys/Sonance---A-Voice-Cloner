import express from "express";
import dotenv from "dotenv";
import path from "path";
import fs from "fs";
import http from "http";
import crypto from "crypto";
import net from "net";
import { fileURLToPath, pathToFileURL } from "url";

dotenv.config();

function getRequestId(): string {
  return `req-${crypto.randomUUID().slice(0, 8)}`;
}

function isServerlessRuntime(): boolean {
  return Boolean(
    process.env.NETLIFY ||
      process.env.AWS_LAMBDA_FUNCTION_NAME ||
      process.env.LAMBDA_TASK_ROOT ||
      (globalThis as { __SONANCE_SERVERLESS__?: boolean }).__SONANCE_SERVERLESS__
  );
}

function isPrivateOrRestrictedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "0.0.0.0" ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower === "metadata.google.internal"
  ) {
    return true;
  }
  const ipType = net.isIP(lower);
  if (ipType === 4) {
    const parts = lower.split(".").map((n) => Number(n));
    const [a, b] = parts;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  } else if (ipType === 6) {
    if (
      lower === "::1" ||
      lower === "::" ||
      lower.startsWith("fe80:") ||
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("::ffff:127.") ||
      lower.startsWith("::ffff:10.") ||
      lower.startsWith("::ffff:169.254.") ||
      lower.startsWith("::ffff:192.168.")
    ) {
      return true;
    }
  }
  return false;
}

function validateCloneBackendUrl(rawUrl?: string): string {
  const candidate = (rawUrl || process.env.LOCAL_CLONE_BACKEND_URL || "")
    .trim()
    .replace(/\/+$/, "");
  if (!candidate) {
    throw new Error(
      "Optional expert Python backend URL is not set. Primary browser-native voice cloning runs directly on-device with no server required."
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("Invalid local cloning backend URL.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Credentials in backend URL are not allowed.");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  const allowLocalProxy =
    !isServerlessRuntime() && process.env.ALLOW_LOCAL_PYTHON_PROXY === "true";

  if (parsed.protocol === "http:") {
    if (!isLoopback || !allowLocalProxy) {
      throw new Error(
        "Plain HTTP cloning URLs are restricted to local development loopback with ALLOW_LOCAL_PYTHON_PROXY=true. Use HTTPS for remote GPU servers or switch to Primary Browser-Native ONNX mode."
      );
    }
  } else if (parsed.protocol !== "https:") {
    throw new Error("Cloning backend URL must use https:// (or local loopback http:// in dev).");
  }

  if (!isLoopback && isPrivateOrRestrictedHost(host)) {
    throw new Error("Restricted private or metadata network target rejected.");
  }

  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

function getResolvedDirname(): string {
  if (typeof __dirname === "string" && __dirname.length > 0) {
    return __dirname;
  }
  try {
    if (typeof import.meta !== "undefined" && import.meta.url) {
      return path.dirname(fileURLToPath(import.meta.url));
    }
  } catch {
    // ignore in non-ESM runtimes
  }
  return process.cwd();
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  timeoutMessage: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), Math.max(1000, ms));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;

export function createApiApp(): express.Express {
  const app = express();

  app.use((req, res, next) => {
    if (req.url.startsWith("/.netlify/functions/api")) {
      const stripped = req.url.replace(/^\/\.netlify\/functions\/api/, "") || "/";
      req.url = stripped.startsWith("/api")
        ? stripped
        : `/api${stripped.startsWith("/") ? "" : "/"}${stripped}`;
    }
    if (req.path.startsWith("/api/") || req.path === "/api") {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      if (req.method === "OPTIONS") {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  app.use(express.json({ limit: "60mb" }));

  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      mode: "browser-native",
      externalAiRequired: false,
      hasApiKey: false,
      runtime: isServerlessRuntime() ? "serverless" : "server",
      localCloneProxyEnabled:
        !isServerlessRuntime() && process.env.ALLOW_LOCAL_PYTHON_PROXY === "true",
      localCloneConfigured: Boolean(process.env.LOCAL_CLONE_BACKEND_URL),
    });
  });

  // Optional SSRF-Safe Proxy Routes for Self-Hosted Python Open-Source Expert Mode
  app.post("/api/local-clone/health", async (req, res) => {
    const requestId = getRequestId();
    try {
      const { backendUrl, authToken } = (req.body || {}) as {
        backendUrl?: string;
        authToken?: string;
      };
      const base = validateCloneBackendUrl(backendUrl);
      const token = (authToken || process.env.LOCAL_CLONE_API_KEY || "").trim();
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;

      const upstream = await withTimeout(
        fetch(`${base}/health`, { method: "GET", headers }),
        isServerlessRuntime() ? 5500 : 10000,
        "Timed out connecting to optional local voice cloning server."
      );
      const bodyText = await upstream.text();
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(bodyText || "{}") as Record<string, unknown>;
      } catch {
        throw new Error(`Invalid health payload from cloning server (HTTP ${upstream.status}).`);
      }
      if (!upstream.ok) {
        res.status(upstream.status).json({
          error: String(payload.detail || payload.error || `Cloning server HTTP ${upstream.status}`),
          requestId,
          failingEngine: "local-clone-backend",
        });
        return;
      }
      res.json({ ...payload, requestId, connectedViaProxy: true });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Failed to reach optional local cloning server.",
        requestId,
        failingEngine: "local-clone-backend",
      });
    }
  });

  app.post("/api/local-clone/generate", async (req, res) => {
    const requestId = getRequestId();
    try {
      const { backendUrl, authToken, payload } = (req.body || {}) as {
        backendUrl?: string;
        authToken?: string;
        payload?: Record<string, unknown>;
      };
      if (!payload || typeof payload !== "object") {
        res.status(400).json({ error: "Missing cloning synthesis payload.", requestId });
        return;
      }
      const base = validateCloneBackendUrl(backendUrl);
      const token = (authToken || process.env.LOCAL_CLONE_API_KEY || "").trim();
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-Request-Id": requestId,
      };
      if (token) headers.Authorization = `Bearer ${token}`;

      const upstream = await withTimeout(
        fetch(`${base}/clone/generate`, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
        }),
        isServerlessRuntime() ? 8200 : 120000,
        "Optional Python voice cloning inference timed out."
      );
      const bodyText = await upstream.text();
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(bodyText || "{}") as Record<string, unknown>;
      } catch {
        throw new Error(`Cloning server returned non-JSON response (HTTP ${upstream.status}).`);
      }
      if (!upstream.ok) {
        res.status(upstream.status).json({
          error: String(data.detail || data.error || `Cloning server HTTP ${upstream.status}`),
          requestId,
          failingEngine: String(payload.model_id || "local-clone"),
        });
        return;
      }
      res.json({ ...data, requestId: data.request_id || requestId });
    } catch (err) {
      res.status(502).json({
        error:
          err instanceof Error
            ? err.message
            : "Optional Python cloning server failed. Speaker Identity Lock prevented fallback.",
        requestId,
        failingEngine: "local-clone-backend",
      });
    }
  });

  app.post("/api/local-clone/jobs/:id/cancel", async (req, res) => {
    const requestId = getRequestId();
    try {
      const { backendUrl, authToken } = (req.body || {}) as {
        backendUrl?: string;
        authToken?: string;
      };
      const jobId = encodeURIComponent(String(req.params.id || ""));
      const base = validateCloneBackendUrl(backendUrl);
      const token = (authToken || process.env.LOCAL_CLONE_API_KEY || "").trim();
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const upstream = await fetch(`${base}/clone/jobs/${jobId}/cancel`, {
        method: "POST",
        headers,
      });
      const text = await upstream.text();
      res.status(upstream.status).json({
        ...(text ? JSON.parse(text) : {}),
        requestId,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Failed to cancel local cloning job.",
        requestId,
      });
    }
  });

  app.all("/api/*", (_req, res) => {
    res.status(404).json({
      error: "This endpoint is not active. Sonance Studio runs all AI cloning, transcription, analysis, and mastering locally in your browser without external APIs.",
    });
  });

  app.use(
    (
      err: unknown,
      req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (!req.path.startsWith("/api/")) {
        next(err);
        return;
      }
      const anyErr = err as { status?: number; statusCode?: number; type?: string; message?: string };
      if (anyErr?.type === "entity.too.large" || anyErr?.status === 413 || anyErr?.statusCode === 413) {
        res.status(413).json({
          error: "Uploaded payload exceeds size limit.",
        });
        return;
      }
      if (anyErr?.type === "entity.parse.failed") {
        res.status(400).json({ error: "Invalid JSON request body." });
        return;
      }
      res.status(anyErr?.status || anyErr?.statusCode || 500).json({
        error: anyErr?.message || "Unexpected server error.",
      });
    }
  );

  return app;
}

export async function startServer() {
  const app = createApiApp();
  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== "production") {
    const viteModule = "vite";
    const { createServer: createViteServer } = await import(/* @vite-ignore */ viteModule);
    const disableHmr = process.env.DISABLE_HMR === "true";
    const disableWsClientPlugin = disableHmr
      ? {
          name: "sonance-disable-hmr-ws-client",
          enforce: "post" as const,
          transform(code: string, id: string) {
            const cleanId = id.split("?")[0].replace(/\\/g, "/");
            if (cleanId.endsWith("/vite/dist/client/client.mjs")) {
              return code
                .replace(
                  "transport.connect(createHMRHandler(handleMessage));",
                  "/* HMR disabled: skip WebSocket connect */"
                )
                .replace(
                  'else throw new SendBeforeConnectError("send was called before connect");',
                  "else return;"
                );
            }
            return null;
          },
        }
      : null;

    const vite = await createViteServer({
      plugins: disableWsClientPlugin ? [disableWsClientPlugin] : [],
      server: {
        middlewareMode: true,
        ws: disableHmr ? false : { server: httpServer },
        hmr: disableHmr ? false : { server: httpServer },
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(getResolvedDirname(), "dist");
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get("*", (_req, res) => {
        res.sendFile(path.join(distPath, "index.html"));
      });
    }
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Sonance Studio running at http://localhost:${PORT}`);
  });
}

const isEntryModule = (() => {
  try {
    if (isServerlessRuntime() || !process.argv[1]) return false;
    if (typeof require !== "undefined" && typeof module !== "undefined" && require.main === module) {
      return true;
    }
    const metaUrl = typeof import.meta !== "undefined" ? import.meta.url : undefined;
    if (!metaUrl) return false;
    return metaUrl === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isEntryModule && !isServerlessRuntime()) {
  void startServer();
}
