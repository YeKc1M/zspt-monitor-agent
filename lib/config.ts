export type ApiProtocol = "openai" | "anthropic";
export type SessionStore = "in_memory" | "sqlite";

export const DEFAULT_SESSION_STORE: SessionStore = "in_memory";

const REQUIRED_KEYS = [
  "access_key",
  "secret_key",
  "api",
  "llm_host",
  "llm_apikey",
  "llm_model",
] as const;

export interface ConfigStatus {
  ready: boolean;
  missing: string[];
  issues: string[];
  api?: ApiProtocol;
  sessionStore: SessionStore;
}

export interface RuntimeConfig {
  accessKey: string;
  secretKey: string;
  api: ApiProtocol;
  llmHost: string;
  llmApiKey: string;
  llmModel: string;
}

export function inspectConfig(env: NodeJS.ProcessEnv = process.env): ConfigStatus {
  const missing = REQUIRED_KEYS.filter((key) => !env[key]?.trim());
  const issues: string[] = [];
  const api = env.api?.trim().toLowerCase();
  const sessionStore = parseSessionStore(env, issues);

  if (api && api !== "openai" && api !== "anthropic") {
    issues.push("api 只能是 openai 或 anthropic");
  }

  const host = env.llm_host?.trim();
  if (host) {
    try {
      const url = new URL(host);
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        issues.push("llm_host 必须使用 HTTP 或 HTTPS");
      }
      if (url.username || url.password || url.search || url.hash) {
        issues.push("llm_host 不能包含凭据、查询参数或片段");
      }
      if (!url.pathname.replace(/\/$/, "").endsWith("/v1")) {
        issues.push("llm_host 必须是以 /v1 结尾的基础地址");
      }
    } catch {
      issues.push("llm_host 不是有效 URL");
    }
  }

  return {
    ready: missing.length === 0 && issues.length === 0,
    missing,
    issues,
    ...(api === "openai" || api === "anthropic" ? { api } : {}),
    sessionStore,
  };
}

function parseSessionStore(env: NodeJS.ProcessEnv, issues: string[]): SessionStore {
  const raw = env.SESSION_STORE?.trim().toLowerCase();
  if (!raw) return DEFAULT_SESSION_STORE;
  if (raw === "in_memory" || raw === "sqlite") return raw;
  issues.push("SESSION_STORE 只能是 in_memory 或 sqlite");
  return DEFAULT_SESSION_STORE;
}

export function getSessionStore(env: NodeJS.ProcessEnv = process.env): SessionStore {
  return parseSessionStore(env, []);
}

export function getRuntimeConfig(): RuntimeConfig {
  const status = inspectConfig();
  if (!status.ready) {
    const details = [
      status.missing.length > 0 ? `缺少变量：${status.missing.join("、")}` : "",
      ...status.issues,
    ].filter(Boolean);
    throw new Error(`服务配置不完整。${details.join("；")}`);
  }

  return {
    accessKey: process.env.access_key!.trim(),
    secretKey: process.env.secret_key!.trim(),
    api: status.api!,
    llmHost: process.env.llm_host!.trim().replace(/\/$/, ""),
    llmApiKey: process.env.llm_apikey!.trim(),
    llmModel: process.env.llm_model!.trim(),
  };
}
