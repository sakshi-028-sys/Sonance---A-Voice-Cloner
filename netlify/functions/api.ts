import serverless from "serverless-http";
import { createApiApp } from "../../server.ts";

(globalThis as { __SONANCE_SERVERLESS__?: boolean }).__SONANCE_SERVERLESS__ = true;

type ServerlessHandler = ReturnType<typeof serverless>;

let cachedHandler: ServerlessHandler | null = null;

function getHandler(): ServerlessHandler {
  if (!cachedHandler) {
    const app = createApiApp();
    cachedHandler = serverless(app, {
      binary: ["audio/*", "application/octet-stream"],
    });
  }
  return cachedHandler;
}

export const handler = async (
  event: Parameters<ServerlessHandler>[0],
  context: Parameters<ServerlessHandler>[1]
) => {
  try {
    (globalThis as { __SONANCE_SERVERLESS__?: boolean }).__SONANCE_SERVERLESS__ = true;
    const fn = getHandler();
    return await fn(event, context);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Serverless function execution failed.";
    return {
      statusCode: 500,
      headers: {
        "content-type": "application/json",
        "access-control-allow-origin": "*",
      },
      body: JSON.stringify({ error: message }),
    };
  }
};
