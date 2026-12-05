# 绵阳智算平台 Prometheus 指标查询

平台入口为 `https://zspt.myzsjd.com`。平台网关将 `/api/cloud/` 转发到 Cloud 的 `/v1/`。Cloud 按集群 ID 选择目标集群，通过 Kubernetes Service Proxy 转发到 `rune-system/kube-prometheus-stack-prometheus:9090`。

## 认证和集群 ID

使用平台 IAM 的 AK/SK。请求头为 `Authorization: Basic <base64(AK:SK)>`，AK 是用户名，SK 是密码。下面的 Bash 示例交互读取凭据，后续命令共用 `cloud_get`。

```bash
platform_url='https://zspt.myzsjd.com'
read -r -p 'AK: ' ak
read -r -s -p 'SK: ' sk
printf '\n'
basic_token=$(printf '%s:%s' "$ak" "$sk" | base64 | tr -d '\n')
unset ak sk

cloud_get() {
  printf 'Authorization: Basic %s\n' "$basic_token" |
    curl --silent --show-error --fail-with-body --header @- "$@"
}
```

- 集群列表为 `GET /api/cloud/clusters`。响应中的 `items[].id` 用作后续路径的集群 ID。
- 集群详情为 `GET /api/cloud/clusters/{id}`。响应的顶层 `id` 是同一个值。
- 实测返回基地集群 `ji-di-ji-qun` 和四川电信集群 `dian-xin-ji-qun`。

```bash
cloud_get "$platform_url/api/cloud/clusters" |
  jq -r '.items[] | [.id, .name] | @tsv'

cluster_id='ji-di-ji-qun'
cloud_get "$platform_url/api/cloud/clusters/$cluster_id" |
  jq '{id, name}'
```

本次测试的 AK/SK 起初已通过身份认证，集群 List/Get 因业务授权返回 `403 Forbidden`。已有平台管理员在 [BOSS 的系统成员页](https://zspt.myzsjd.com/boss/settings/members) 给该账号分配系统角色 `admin` 后，同一组 AK/SK 重试成功。若采用 OAuth access token，集群 List/Get 对应 `read:clusters`，Prometheus GET 对应 `read:observability`。

## 列出指标和执行 PromQL

以 `/api/cloud/clusters/{id}/prometheus/api/v1` 为前缀。

| 目的 | GET 路径 | 参数或响应 |
|---|---|---|
| 列出指标名 | `/label/__name__/values` | `data` 为指标名数组 |
| 查即时值 | `/query` | `query`，可选 `time` |
| 查一段时间的值 | `/query_range` | `query`、`start`、`end`、`step` |

指标名称和样本的可查询范围取决于所选集群的 Prometheus。Cloud 的 `/metrics/{metric}` 接口使用平台预定义指标映射。任意 PromQL 通过上面的 Prometheus 代理执行。

```bash
prometheus_api="$platform_url/api/cloud/clusters/$cluster_id/prometheus/api/v1"

cloud_get "$prometheus_api/label/__name__/values" |
  jq '.data | length'
```

基地集群在本次测试中返回了 **2,467 个指标名**。具体数量会随集群的采集和保留情况变化。

## 示例：查询最近 5 分钟的集群 CPU 占用

集群 CPU 使用率按已用核数之和除以总核数之和计算。下面用 Unix 秒作为查询时间，每 30 秒取一个数据点。

```bash
end=$(date +%s)
start=$((end - 300))
cloud_get --get "$prometheus_api/query_range" \
  --data-urlencode 'query=100 * sum(rune_node_cpu_used_cores) / sum(rune_node_cpu_total_cores)' \
  --data-urlencode "start=$start" \
  --data-urlencode "end=$end" \
  --data-urlencode 'step=30' |
  jq '.data.result[].values'
```

分别用 `sum(rune_node_cpu_used_cores)` 和 `sum(rune_node_cpu_total_cores)` 替换 `query`，可以得到占用核数和总核数。每个区间样本为 `[Unix 时间戳, 值字符串]`。

本次实测窗口为 2026-12-05 11:32:32 至 11:37:32（北京时间）。基地集群 11 个采样点的平均 CPU 使用率为 **0.82%**，平均占用 **76.78 / 9,344 核**。

查询结束后，运行 `unset basic_token` 清理当前 shell 中的变量。
