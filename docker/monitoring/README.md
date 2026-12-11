# 监控栈(Prometheus + Grafana)

> **2026-12-11 更新**：dev/prod compose 均已扩展为 Prometheus + Grafana + Tempo + Loki + OTel Collector + Alertmanager。生产 Grafana 加载 `grafana/provisioning-prod`（三个数据源）和 `grafana/dashboards` + `grafana/dashboards-observability`；dev 使用 `provisioning-dev`。
>
> 链路追踪/日志/告警的完整设计见 `docs/监测设施/trace/`。

一套监控/观测栈,同时覆盖两个仓库的服务；服务总览仍只维护一个权威面板:

| 栈 | 服务 | 抓取地址 | 指标来源 |
|---|---|---|---|
| our-chat | biz(Go) | `our-chat-biz:3007/metrics` | `biz/internal/metrics/metrics.go` |
| our-chat | gateway(Go) | `our-chat-gateway:8090/metrics` | `gateway/internal/metrics/metrics.go` |
| agent | rag-http(Python) | `agent-rag-http:3101/metrics` | `agent_core/metrics.py`(fastapi instrumentator) |
| agent | game-http(Python) | `agent-game-http:3102/metrics` | 同上 |

面板:`grafana/dashboards/talqora-overview.json`(uid `talqora-overview`,标题「Talqora 服务监控总览」)。
行结构:总览 → our-chat 连接面 / 消息链路 / 保护面 / 通话面 → HTTP 接口 → 数据面 → 运行时 → 抓取健康。

## 命名规范

改监控前先读这一节,新增服务/副本必须按同一套命名,否则面板查询会漂移。

1. **job 名 = 容器名**(`container_name`),不带副本后缀、不带 `_1`:
   `our-chat-biz`、`our-chat-gateway`、`agent-rag-http`、`agent-game-http`。
   看到 Grafana 里的 job,就能直接 `docker logs <容器名>`。
2. **副本用标签区分,不新建 job**:同一个 job 下加 `static_configs` 条目,标 `replica: biz-2`。
   历史上的 `server`(Node 时代遗留)与 `biz2` 两个 job 已删除,统一为 `our-chat-biz` + `replica`。
3. 每个 target 统一带 `stack` / `service`(/`replica`)标签:
   `stack=ourchat|agent`,`service=biz|gateway|rag-http|game-http`。
4. 面板查询只按 `job` 与上述标签聚合;不要再写死 `instance` 或依赖 job 名里的序号。
5. 文件/uid:`talqora-overview.json` / `talqora-overview`;Grafana 文件夹 `Talqora`。
6. 容器名/数据卷名(`oc-monitor-*`、`our-chat-monitoring-prod-*`)保持不动:
   nginx 反代与线上历史数据都依赖它们,改名需要停旧容器 + 迁移卷,不在日常整理范围内。

## 本地开发

前提:biz 跑在宿主机 `:3007`(`PORT` 默认 3007),gateway 跑在 `:8090`(`GATEWAY_ADDR` 默认 `:8090`)。
`make dev` 会把两者都拉起来。

```bash
docker compose -f docker/monitoring/docker-compose.monitoring.yml up -d
docker compose -f docker/monitoring/docker-compose.monitoring.yml down   # 停止
```

- Prometheus: http://localhost:9090(Status → Targets)
- Grafana: http://localhost:3001(admin/admin,匿名只读也可访问)

本地抓 `host.docker.internal`,需要在 Linux 上映射到宿主机网关(compose 已加 `extra_hosts`)。

`docker/monitoring/prometheus.yml` 里 `our-chat-biz` 有两个 target:`:3007`(`replica=biz-1`)与 `:3009`(`replica=biz-2`)。
单副本日常开发时 `:3009` 抓取失败属正常;面板「抓取健康」按 job 聚合,不会因此变红。
需要跑双副本演练时,按 `biz/README.md` 用 `PORT=3009 EDGE_GRPC_ADDR=127.0.0.1:30081 REPLICA_ID=biz-2` 起第二个进程即可。

本地要同时看 agent-server 时,把 `prometheus.yml` 末尾注释掉的 `agent-rag-http` / `agent-game-http` 打开。

## 生产部署

监控栈随 **our-chat** 仓库的 GitHub Actions 部署(`docker/ci-deploy.sh`):

- 生成 `monitoring/.env`(`GF_ADMIN_PASSWORD` 来自 Secret,`GF_ROOT_URL` 由 `WEB_PUBLIC_ORIGIN` 派生);
- `docker compose -f docker-compose.monitoring.prod.yml up -d --force-recreate --remove-orphans`，
  启动 Prometheus/Grafana/Tempo/Loki/Collector/Alertmanager 六个服务。
  所有配置都是 bind mount,内容变更不会触发 compose 重建,所以必须 force-recreate；
  Grafana 面板由 provider 每 30s 轮询挂载目录,新增/删除 JSON 无需重启。
- 入口:`https://<WEB_PUBLIC_ORIGIN>/monitor/`,由 our-chat 的 nginx 子路径反代到 `oc-monitor-grafana:3000`;
  Prometheus/Grafana/Tempo/Loki/Collector/Alertmanager 都不暴露宿主机端口，只在 `oc-shared` 内网。
- 生产禁匿名、禁注册,登录后默认进入「Talqora 服务监控总览」。

跨仓契约:本 compose 在 our-chat 仓库,但抓取 agent-server 的容器。任一侧改 `container_name`,
必须同步 `prometheus.prod.yml` 的 `targets`,否则面板上该 job 会 DOWN。agent-server 侧无需维护监控配置。
另外,被抓取的容器必须加入 `oc-shared` 网络(monitoring compose 只接这个网);`our-chat-gateway`
已在 `docker-compose.prod.yml` 中同时加入 `our-chat` 与 `oc-shared`。

## 面板口径提醒

- 延迟分位一律 `histogram_quantile(..., rate(..._bucket[1m]))`;唯一例外是 Go 的 `go_gc_duration_seconds`:
  它是 `client_golang` 默认注册的 Summary(自带 `quantile` 标签,没有 `_bucket`),直接取 `quantile="1"`。
- `server_ws_connections` 口径是 biz 本副本的 gRPC edge 流数(每后端默认 4 流/副本),不是用户连接数;
  用户连接数看 `gateway_connections`。`server_online_users` 恒 0(占位),已从面板移除。
- our-chat 的 HTTP 指标(`http_request_duration_seconds`,带 `method/route/status`)与 agent 的
  `http_requests_total` / `http_request_duration_seconds`(`handler/method`,无 `status` 直方图)
  标签集不同:跨栈只按 `job` 聚合,按路由/handler 的细分面板各自独立。
- 直方图尾分位受桶宽影响(如 0.1~0.25 之间靠插值),需要精确尾延迟时以客户端 RTT 为准。

## 如何改抓取目标

编辑 `prometheus.yml`(本地)或 `prometheus.prod.yml`(生产)里对应 job 的 `static_configs`:

- 加副本:同 job 下复制一段,改 `targets` 与 `replica`;
- 加服务:新建 job,**job 名 = 容器名**,并补 `stack` / `service` 标签;
- 本地改完 `docker compose -f docker-compose.monitoring.yml restart prometheus`;
- 生产改完随 CI 部署自动 force-recreate,或在服务器 `cd monitoring && docker compose -f docker-compose.monitoring.prod.yml up -d --force-recreate prometheus`。

## 目录结构

```
docker/monitoring/
├── docker-compose.monitoring.yml       # 本地:prometheus + grafana,独立网络
├── docker-compose.monitoring.prod.yml  # 生产:接 oc-shared,不暴露端口,经 nginx /monitor/ 访问
├── prometheus.yml                      # 本地抓取(host.docker.internal)
├── prometheus.prod.yml                 # 生产抓取(oc-shared 容器名)
├── grafana/
│   ├── provisioning/                   # 共享 fallback：只有 Prometheus
│   │   ├── datasources/datasource.yml
│   │   └── dashboards/dashboards.yml
│   ├── provisioning-dev/               # 仅 dev：Prometheus exemplar + Tempo + Loki
│   │   ├── datasources/datasources.yml
│   │   └── dashboards/dashboards.yml
│   ├── provisioning-prod/              # 生产：Prometheus exemplar + Tempo + Loki
│   │   ├── datasources/datasources.yml
│   │   └── dashboards/dashboards.yml
│   ├── dashboards/                     # 共享：talqora-overview.json
│   └── dashboards-observability/       # 共享：tracing/logs/slo
├── otel-collector.yaml / .prod.yaml    # dev/prod 尾采样与日志采集
├── tempo.yaml / .prod.yaml             # dev/prod trace 后端
├── loki.yaml / .prod.yaml              # dev/prod 日志后端
├── alertmanager.yml / .prod.yml        # dev/prod 告警路由
├── alerts.yml                          # Prometheus 告警规则
└── README.md
```

## 已知限制 / 后续

- **只有业务指标,没有主机/容器指标**:仓库里没有 node-exporter / cadvisor 配置。
  需要 CPU、磁盘、网络、容器内存上限时再加,并注意单机资源占用。历史上的 Node.js 对比面板
  (`realtime-node-vs-go.json`)与 Node 后端一起下线,已删除;`nodejs_*` 指标不再有人暴露。
- **告警**：dev/prod 均已挂载 `alerts.yml` + Alertmanager（8 条规则）；生产 Alertmanager 默认只在 UI/API 展示，外部通知需另配 webhook。
- **Trace/日志**：dev/prod 均已接 Tempo/Loki/Collector；生产应用通过共享 `logs/` 写 JSON 日志，Collector filelog 采集。
- **磁盘**：Loki/Tempo 用本地持久卷，Docker 磁盘使用率超过 90% 时 Loki 会 throttle/停止接收；`ci-deploy.sh` 在可用空间 <5 GiB 时会打 warning。长期方案是换对象存储并设置更短 retention。
- 中间件(PostgreSQL / Redis / Pulsar / Milvus)自身指标未采集,需要各自 exporter。
- 数据保留:Prometheus 默认 15 天(未显式设置 retention);Grafana 数据在
  `our-chat-monitoring-prod-grafana-data` 卷中,重建容器不丢。
