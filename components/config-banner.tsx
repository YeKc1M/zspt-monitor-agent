"use client";

import { useEffect, useState } from "react";
import type { ConfigStatus } from "@/lib/config";

export function ConfigBanner() {
  const [status, setStatus] = useState<ConfigStatus>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    fetch("/api/config-status", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("config status failed");
        setStatus(await response.json() as ConfigStatus);
      })
      .catch(() => setFailed(true));
  }, []);

  if (failed) {
    return <div className="config-banner" role="alert">无法读取服务配置状态，请确认 Next.js 服务已正常启动。</div>;
  }
  if (!status || status.ready) return null;

  return (
    <div className="config-banner" role="alert">
      <strong>服务尚未配置完成</strong>
      {status.missing.length > 0 && (
        <p>请在 <code>.env.local</code> 填写：{status.missing.map((key) => <code key={key}>{key}</code>)}</p>
      )}
      {status.issues.map((issue) => <p key={issue}>{issue}</p>)}
      <p>修改后重启服务。模型 ID 不会自动猜测。</p>
    </div>
  );
}
