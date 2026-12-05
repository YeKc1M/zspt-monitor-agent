import { withRequestLogging } from "@/lib/debug-log";
import { getSessionBackend } from "@/lib/session-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" };

async function handleGet() {
  try {
    const backend = getSessionBackend();
    return Response.json(
      { store: backend.store, sessions: backend.listSessions() },
      { headers: NO_STORE },
    );
  } catch (error) {
    console.error("[monitor] sessions.list_error", error instanceof Error ? error.message : error);
    return Response.json(
      { error: "读取历史会话失败，请稍后重试。" },
      { status: 500, headers: NO_STORE },
    );
  }
}

export const GET = (request: Request) => withRequestLogging(request, handleGet);
