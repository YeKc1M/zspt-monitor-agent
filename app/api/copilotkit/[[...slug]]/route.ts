import {
  CopilotRuntime,
  createCopilotRuntimeHandler,
  InMemoryAgentRunner,
} from "@copilotkit/runtime/v2";
import { createMonitorAgent } from "@/lib/agent";
import { withRequestLogging } from "@/lib/debug-log";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const copilotRuntime = new CopilotRuntime({
  agents: () => ({ "k8s-monitor": createMonitorAgent() }),
  runner: new InMemoryAgentRunner(),
});

const handler = createCopilotRuntimeHandler({
  runtime: copilotRuntime,
  basePath: "/api/copilotkit",
});

const loggedHandler = (request: Request) => withRequestLogging(request, () => handler(request));

export const GET = loggedHandler;
export const POST = loggedHandler;
export const PATCH = loggedHandler;
export const DELETE = loggedHandler;
export const OPTIONS = loggedHandler;
