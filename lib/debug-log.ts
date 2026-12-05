import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

type LogDetails = Record<string, unknown>;

const requestContext = new AsyncLocalStorage<{ requestId: string }>();

function debugEnabled(): boolean {
  if (process.env.MONITOR_DEBUG === "true") return true;
  if (process.env.MONITOR_DEBUG === "false") return false;
  return process.env.NODE_ENV !== "production";
}

function elapsedMs(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}

function errorDetails(error: unknown): LogDetails {
  if (!(error instanceof Error)) return { error: String(error) };
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  return {
    name: error.name,
    message: error.message,
    ...(code ? { code } : {}),
    ...(error.stack ? { stack: error.stack } : {}),
  };
}

export function debugLog(event: string, details: LogDetails = {}): void {
  if (!debugEnabled()) return;
  const requestId = requestContext.getStore()?.requestId;
  console.log(`[monitor]${requestId ? ` [${requestId}]` : ""} ${event}`, details);
}

export function debugError(event: string, error: unknown, details: LogDetails = {}): void {
  if (!debugEnabled()) return;
  const requestId = requestContext.getStore()?.requestId;
  console.error(`[monitor]${requestId ? ` [${requestId}]` : ""} ${event}`, {
    ...details,
    ...errorDetails(error),
  });
}

export async function withRequestLogging(
  request: Request,
  operation: () => Promise<Response>,
): Promise<Response> {
  const requestId = randomUUID().slice(0, 8);
  const startedAt = performance.now();
  const url = new URL(request.url);

  return requestContext.run({ requestId }, async () => {
    debugLog("http.request", { method: request.method, path: url.pathname });
    try {
      const response = await operation();
      debugLog("http.response", {
        status: response.status,
        contentType: response.headers.get("content-type") ?? "unknown",
        durationMs: elapsedMs(startedAt),
      });
      return response;
    } catch (error) {
      debugError("http.error", error, { durationMs: elapsedMs(startedAt) });
      throw error;
    }
  });
}
