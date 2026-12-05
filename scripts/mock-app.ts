import { startMockServices } from "./mock-services";
import { startMockNext, stopProcess } from "./mock-runtime";

const port = Number(process.env.MOCK_APP_PORT ?? 3210);
const services = await startMockServices();
let stopping = false;
let child: Awaited<ReturnType<typeof startMockNext>>["child"] | undefined;

async function stop() {
  if (stopping) return;
  stopping = true;
  if (child) await stopProcess(child);
  await services.close();
}

process.on("SIGINT", () => { void stop().then(() => process.exit(0)); });
process.on("SIGTERM", () => { void stop().then(() => process.exit(0)); });

try {
  const app = await startMockNext("openai", port, services);
  child = app.child;
  console.log(`模拟页面已启动：${app.origin}`);
  console.log("可输入“请查询 ji-di-ji-qun 最近 5 分钟的 CPU 使用率”查看双序列图表。");
  console.log("其他场景：未选集群趋势、继续已选集群、断点、全空样本、截断、空结果、权限错误、超时。");
  console.log("按 Ctrl+C 停止模拟服务和 Next.js，不会访问真实上游。");
  child.on("exit", () => { void stop(); });
} catch (error) {
  await stop();
  throw error;
}
