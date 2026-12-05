import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { once } from "node:events";
import type { ApiProtocol, SessionStore } from "../lib/config";
import type { startMockServices } from "./mock-services";

type Services = Awaited<ReturnType<typeof startMockServices>>;

export interface MockNextOptions {
  /** 显式指定时优先；否则继承调用进程的 SESSION_STORE，最后缺省 in_memory。 */
  sessionStore?: SessionStore;
}

/**
 * 决定传给 mock Next 的 SESSION_STORE：显式选项 > 调用进程环境 > in_memory。
 * 之前这里写死 `?? "in_memory"`，会把 `SESSION_STORE=sqlite npm run mock` 覆盖回内存。
 */
export function resolveSessionStoreEnv(
  options: MockNextOptions,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (options.sessionStore) return options.sessionStore;
  const inherited = env.SESSION_STORE?.trim();
  return inherited || "in_memory";
}

export async function freePort(): Promise<number> {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no free port");
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

export async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
  await exited;
  clearTimeout(timeout);
}

export async function startMockNext(protocol: ApiProtocol, port: number, services: Services, options: MockNextOptions = {}) {
  let output = "";
  const child = spawn(process.execPath, [
    path.join(process.cwd(), "node_modules/next/dist/bin/next"),
    "dev",
    "--hostname",
    "127.0.0.1",
    "--port",
    String(port),
  ], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "development",
      access_key: "mock-ak",
      secret_key: "mock-sk",
      api: protocol,
      llm_host: `${services.llmOrigin}/v1`,
      llm_apikey: "mock-llm-key",
      llm_model: "mock-model",
      ENABLE_MOCK_SERVICES: "true",
      MOCK_PLATFORM_ORIGIN: services.platformOrigin,
      SESSION_STORE: resolveSessionStoreEnv(options, process.env),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => { output = `${output}${chunk}`.slice(-4000); });
  child.stderr.on("data", (chunk) => { output = `${output}${chunk}`.slice(-4000); });

  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Next.js mock server exited before ready: ${output}`);
    try {
      const response = await fetch(`${origin}/api/copilotkit/info`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) {
        const info = await response.json() as { agents?: Record<string, unknown> };
        if (info.agents && "k8s-monitor" in info.agents) return { child, origin };
      }
    } catch {
      // Wait for the compiler and listener.
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  await stopProcess(child);
  throw new Error("Timed out waiting for Next.js mock server");
}
