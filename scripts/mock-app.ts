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
  console.log("图形场景：服务平均请求速率、组成饼图、显式组成饼图、错误率饼图、单值图表、单点趋势。");
  console.log("边界场景：零总量组成、负值组成、溢出组成、截断组成、缺失组成、无有效即时图、即时折线回退、趋势饼图回退。");
  console.log("其他场景：继续已选集群、断点、全空样本、截断、空结果、权限错误、超时。");
  console.log("交互选择：输入“模拟：未选集群趋势”出现集群选择卡片，点击选项或在输入框输入集群名称 / ID / 常见别名（如 jidijiqun、基地）继续原始查询，输入“取消”停止；输入“模拟：同名服务 namespace”出现 namespace 选择卡片，选择后按发现窗口出图。");
  console.log("namespace 发现：唯一（自动沿用）、为空、截断、无效分别演示自动沿用与要求显式范围的路径；“模拟：请求选择集群”演示 list_clusters requestSelection。");
  console.log("单集群：MOCK_SINGLE_CLUSTER=true npm run mock 时仅一个可访问集群，查询自动沿用。");
  console.log("按 Ctrl+C 停止模拟服务和 Next.js，不会访问真实上游。");
  child.on("exit", () => { void stop(); });
} catch (error) {
  await stop();
  throw error;
}
