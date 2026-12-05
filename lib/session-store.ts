import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { InMemoryAgentRunner, type AgentRunner } from "@copilotkit/runtime/v2";
import { SqliteAgentRunner } from "@copilotkit/sqlite-runner";
import { getSessionStore, type SessionStore } from "./config";
import { debugLog } from "./debug-log";

/** 与 @ag-ui/client 的 Message 兼容的最小形状，避免直接依赖传递依赖。 */
interface ThreadMessage {
  role: string;
  content?: unknown;
}

export const MONITOR_AGENT_ID = "k8s-monitor";
export const SQLITE_DB_PATH = path.join(process.cwd(), "local", "copilotkit-threads.db");

const ANONYMOUS_OWNER = "";
const UNTITLED_SESSION = "新会话";
const TITLE_MAX_LENGTH = 40;

export interface SessionSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface SessionBackend {
  store: SessionStore;
  runner: AgentRunner;
  listSessions(): SessionSummary[];
  close(): void;
}

export interface SessionBackendOptions {
  store: SessionStore;
  /** 仅 sqlite 有效；缺省为 SQLITE_DB_PATH。测试可注入临时路径。 */
  dbPath?: string;
}

function normalizeTitle(content: string | undefined): string {
  const compact = content?.replace(/\s+/g, " ").trim() ?? "";
  if (!compact) return UNTITLED_SESSION;
  return compact.length > TITLE_MAX_LENGTH ? `${compact.slice(0, TITLE_MAX_LENGTH)}…` : compact;
}

function messageText(message: ThreadMessage): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && (part as { type?: unknown }).type === "text"
          ? String((part as { text?: unknown }).text ?? "")
          : "",
      )
      .join(" ");
  }
  return "";
}

function firstUserTitle(messages: ThreadMessage[]): string {
  const user = messages.find((message) => message.role === "user");
  return normalizeTitle(user ? messageText(user) : undefined);
}

function createInMemoryBackend(): SessionBackend {
  const runner = new InMemoryAgentRunner();
  const scope = { ownerId: ANONYMOUS_OWNER };
  return {
    store: "in_memory",
    runner,
    listSessions() {
      return runner
        .listThreads(scope)
        .filter((thread) => thread.agentId === MONITOR_AGENT_ID)
        .map((thread) => ({
          id: thread.id,
          title: firstUserTitle(runner.getThreadMessages(thread.id, scope)),
          createdAt: thread.createdAt,
          updatedAt: thread.updatedAt,
        }))
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    },
    close() {
      // InMemoryAgentRunner 的存储是进程级单例，无需显式清理。
    },
  };
}

interface ThreadRow {
  thread_id: string;
  created_at: number;
  updated_at: number;
}

function createSqliteBackend(dbPath: string): SessionBackend {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const runner = new SqliteAgentRunner({ dbPath });
  // 摘要查询走独立的只读连接，避免与 Runner 的写连接互相影响；随 backend 一起关闭。
  const reader = new Database(dbPath, { readonly: true, fileMustExist: true });
  const listStmt = reader.prepare(`
    SELECT thread_id, MIN(created_at) AS created_at, MAX(created_at) AS updated_at
    FROM agent_runs
    GROUP BY thread_id
    ORDER BY updated_at DESC
  `);
  const firstInputStmt = reader.prepare(`
    SELECT input FROM agent_runs
    WHERE thread_id = ?
    ORDER BY created_at ASC, id ASC
    LIMIT 1
  `);

  return {
    store: "sqlite",
    runner,
    listSessions() {
      const rows = listStmt.all() as ThreadRow[];
      return rows.map((row) => {
        let title = UNTITLED_SESSION;
        try {
          const raw = (firstInputStmt.get(row.thread_id) as { input: string } | undefined)?.input;
          const input = raw ? (JSON.parse(raw) as { messages?: ThreadMessage[] }) : undefined;
          title = firstUserTitle(input?.messages ?? []);
        } catch {
          // 单条输入解析失败不应拖垮整个列表，回退到默认标题。
        }
        return {
          id: row.thread_id,
          title,
          createdAt: new Date(row.created_at).toISOString(),
          updatedAt: new Date(row.updated_at).toISOString(),
        };
      });
    },
    close() {
      reader.close();
      runner.close();
    },
  };
}

export function createSessionBackend(options: SessionBackendOptions): SessionBackend {
  if (options.store === "sqlite") {
    return createSqliteBackend(options.dbPath ?? SQLITE_DB_PATH);
  }
  return createInMemoryBackend();
}

const GLOBAL_KEY = Symbol.for("k8s-monitor.session-backend");

interface SessionGlobal {
  backend?: SessionBackend;
}

/** 进程级单例：跨 Next.js 开发模式的热更新复用同一个 Runner 与数据库连接。 */
export function getSessionBackend(): SessionBackend {
  const store = getSessionStore();
  const globalRef = globalThis as SessionGlobal & { [GLOBAL_KEY]?: SessionBackend };
  const cached = globalRef[GLOBAL_KEY];
  if (cached && cached.store === store) return cached;
  if (cached) {
    try {
      cached.close();
    } catch (error) {
      debugLog("session.backend.close_error", { error: error instanceof Error ? error.message : String(error) });
    }
  }
  const backend = createSessionBackend({ store });
  globalRef[GLOBAL_KEY] = backend;
  debugLog("session.backend.create", { store });
  return backend;
}
