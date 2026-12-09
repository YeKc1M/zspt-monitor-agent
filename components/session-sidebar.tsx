"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export interface SessionSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

type StoreKind = "in_memory" | "sqlite";

interface SessionsPayload {
  store: StoreKind;
  sessions: SessionSummary[];
}

interface SessionSidebarProps {
  currentThreadId: string;
  onSelect: (threadId: string) => void;
  onNew: () => void;
}

const STORE_LABELS: Record<StoreKind, string> = {
  in_memory: "内存存储",
  sqlite: "SQLite 存储",
};

const POLL_INTERVAL_MS = 4000;

const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function formatTime(iso: string): string {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? "" : timeFormatter.format(time);
}

export function SessionSidebar({ currentThreadId, onSelect, onNew }: SessionSidebarProps) {
  const [payload, setPayload] = useState<SessionsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const response = await fetch("/api/sessions", { cache: "no-store" });
      const body = (await response.json()) as SessionsPayload & { error?: string };
      if (!response.ok) throw new Error(body.error ?? "读取历史会话失败");
      setPayload({ store: body.store, sessions: body.sessions });
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : "读取历史会话失败，请稍后重试。");
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  return (
    <aside className={collapsed ? "session-sidebar collapsed" : "session-sidebar"} aria-label="历史会话" data-testid="session-sidebar">
      <div className="session-sidebar-header">
        <div>
          <span className="eyebrow">历史会话</span>
          {payload && (
            <span className="store-badge" data-testid="session-store">
              {STORE_LABELS[payload.store]}
            </span>
          )}
        </div>
        <div className="session-sidebar-actions">
          <button
            type="button"
            onClick={() => setCollapsed((current) => !current)}
            aria-expanded={!collapsed}
            data-testid="session-toggle"
          >
            {collapsed ? "展开" : "收起"}
          </button>
          <button type="button" onClick={() => void refresh()} data-testid="session-refresh">
            刷新
          </button>
          <button type="button" className="primary" onClick={onNew} data-testid="session-new">
            新建会话
          </button>
        </div>
      </div>

      {!collapsed && loading && <p className="session-status">正在加载会话…</p>}
      {!collapsed && !loading && error && (
        <p className="session-status error" role="alert" data-testid="session-error">
          {error}
        </p>
      )}
      {!collapsed && !loading && !error && payload && payload.sessions.length === 0 && (
        <p className="session-status" data-testid="session-empty">
          暂无历史会话，发送第一条消息后出现在这里。
        </p>
      )}

      {!collapsed && (
        <ul className="session-list">
          {payload?.sessions.map((session) => (
            <li key={session.id}>
              <button
                type="button"
                className={session.id === currentThreadId ? "session-item active" : "session-item"}
                aria-current={session.id === currentThreadId ? "true" : undefined}
                onClick={() => onSelect(session.id)}
                data-testid="session-item"
              >
                <span className="session-title">{session.title}</span>
                <span className="session-time">{formatTime(session.updatedAt)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}
