"use client";

import { useCallback, useEffect, useState } from "react";
import { CopilotChat, CopilotKit } from "@copilotkit/react-core/v2";
import { ConfigBanner } from "@/components/config-banner";
import { SessionSidebar } from "@/components/session-sidebar";
import { ChoiceChatView, RequestChoiceTool } from "@/components/choice";
import { ChartPanel, ChartPanelProvider } from "@/components/chart-panel";
import { ToolRenderers } from "./tool-renderers";

export default function Home() {
  // threadId 只在客户端 effect 中生成，避免 SSR hydration 随机值不一致。
  const [threadId, setThreadId] = useState<string | null>(null);

  useEffect(() => {
    setThreadId((current) => current ?? crypto.randomUUID());
  }, []);

  const startNewSession = useCallback(() => {
    setThreadId(crypto.randomUUID());
  }, []);

  return (
    <CopilotKit runtimeUrl="/api/copilotkit" agent="k8s-monitor">
      <ToolRenderers />
      <RequestChoiceTool />
      <ChartPanelProvider>
      <main className="app-shell">
        <header className="app-header">
          <div>
            <span className="eyebrow">KUBERNETES OBSERVABILITY</span>
            <h1>集群监控助手</h1>
            <p>用中文查询真实 Prometheus 指标，生成可核对的多序列趋势图。</p>
          </div>
          <span className="local-badge"><span />本地单用户</span>
        </header>

        <ConfigBanner />

        <div className="workspace">
          <aside className="guide-panel">
            <span className="eyebrow">使用指南</span>
            <h2>从集群到服务</h2>
            <ol>
              <li><div><strong>选择集群</strong><p>多个集群时先选择，追问会沿用当前选择。</p></div></li>
              <li><div><strong>确认指标</strong><p>服务查询会先确认指标与标签，再进行过滤。</p></div></li>
              <li><div><strong>查看趋势</strong><p>默认最近 1 小时，也可直接给出完整 PromQL。</p></div></li>
            </ol>
            <div className="example-box">
              <span>可以这样问</span>
              <p>“查看基地集群最近 1 小时的 CPU 使用率趋势”</p>
              <p>“用 up 查询最近 30 分钟的即时标签和趋势”</p>
            </div>
            <p className="privacy-note">凭据仅用于服务端对应上游。会话只保存在本地服务端：内存模式重启后清空，SQLite 模式重启后仍可恢复；不写入浏览器存储。</p>
          </aside>

          <ChartPanel />

          <div className="chat-column">
            {threadId && (
              <SessionSidebar
                currentThreadId={threadId}
                onSelect={setThreadId}
                onNew={startNewSession}
              />
            )}

            <section className="chat-panel" aria-label="监控助手对话">
              {threadId ? (
                <CopilotChat
                  agentId="k8s-monitor"
                  threadId={threadId}
                  labels={{
                    modalHeaderTitle: "监控查询",
                    chatInputPlaceholder: "输入集群、指标或 PromQL 查询…",
                    welcomeMessageText: "你好，我可以查询 Kubernetes 与服务监控。",
                    chatDisclaimerText: "图表只使用工具返回的真实样本；缺失值显示为断点。",
                  }}
                  messageView={{ toolCallDisplay: "separate" }}
                  chatView={ChoiceChatView}
                />
              ) : (
                <p className="session-status chat-preparing">正在准备会话…</p>
              )}
            </section>
          </div>
        </div>
      </main>
      </ChartPanelProvider>
    </CopilotKit>
  );
}
