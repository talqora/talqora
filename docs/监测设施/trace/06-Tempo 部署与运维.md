# Tempo 部署与运维

> 面向开发/运维：如何启动、验证、扩容、备份、排障 Tempo。
> 本项目是 dev 单机模式；生产建议见文末。

---

## 1. 本仓库部署

### 1.1 compose 服务

`docker/monitoring/docker-compose.monitoring.yml`：

```yaml
services:
  tempo:
    image: grafana/tempo:2.6.1
    container_name: our-chat-tempo
    restart: unless-stopped
    command: ['-config.file=/etc/tempo.yaml']
    volumes:
      - ./tempo.yaml:/etc/tempo.yaml:ro
      - tempo-data:/var/tempo
    ports:
      - '3200:3200'   # query API
      # 4317/4318 只给 Collector 容器内使用，不暴露到宿主机
    networks:
      - monitoring
```

### 1.2 启动

```bash
cd /Users/jaytu/talqora
make monitoring
# 等价于（Grafana 账号密码从 docker/.env.debug 读取）：
docker compose --env-file docker/.env.debug \
  -f docker/monitoring/docker-compose.monitoring.yml up -d tempo prometheus grafana
# 旧版 compose：
docker-compose --env-file docker/.env.debug \
  -f docker/monitoring/docker-compose.monitoring.yml up -d tempo prometheus grafana
```

### 1.3 配置

```yaml
server:
  http_listen_port: 3200
  grpc_listen_port: 9096

distributor:
  receivers:
    otlp:
      protocols:
        grpc: { endpoint: 0.0.0.0:4317 }
        http: { endpoint: 0.0.0.0:4318 }

ingester:
  max_block_duration: 5m

compactor:
  compaction:
    block_retention: 24h

storage:
  trace:
    backend: local
    local:
      path: /var/tempo/traces
    wal:
      path: /var/tempo/wal

usage_report:
  reporting_enabled: false
```

### 1.4 应用侧配置

`docker/.env.debug`：

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
OTEL_TRACE_SAMPLE_RATIO=1.0
OTEL_SDK_DISABLED=false
```

- `biz/gateway` 向宿主机 `4318`（OTel Collector）发 OTLP/HTTP；
- Collector 以 OTLP/gRPC 写 `tempo:4317`；
- Tempo 的 4317/4318 不再映射到宿主机；如果应用跑在容器内，endpoint 应指向 `http://otel-collector:4318`；
- 应用日志写 `logs/ourchat-*.log`，由 Collector filelog 采集到 Loki。

### 1.5 Grafana 账号密码

Grafana 账号密码不再写死在 compose 中，而是来自 `docker/.env.debug`：

```bash
GRAFANA_ADMIN_USER=admin
GRAFANA_ADMIN_PASSWORD=admin
GRAFANA_ANONYMOUS_ENABLED=true
GRAFANA_ANONYMOUS_ORG_ROLE=Viewer
```

启动时必须让 compose 读到该文件：

```bash
make monitoring
# 等价：
docker compose --env-file docker/.env.debug \
  -f docker/monitoring/docker-compose.monitoring.yml up -d
```

如果直接 `docker compose -f ... up -d` 而不带 `--env-file`，compose 会回退到 `admin/admin`。

注意：`GF_SECURITY_ADMIN_PASSWORD` 主要用于**首次创建 admin 用户**；已有 Grafana 数据卷时，改 env 后可能需要重置密码：

```bash
docker exec -it our-chat-grafana grafana cli admin reset-admin-password 'new-password'
```

生产不要使用 `admin/admin`，应关闭匿名访问并接入 SSO/密钥管理。

---

## 2. 健康检查与冒烟

```bash
# 1) 进程健康
curl -s localhost:3200/ready
# 刚启动可能返回 "Ingester not ready: waiting for 15s after being ready"

# 2) Grafana 健康
curl -s localhost:3001/api/health

# 3) 产生一条 trace
cd perf && node gw-probe.mjs

# 4) 搜索
curl -s --get 'http://localhost:3200/api/search' \
  --data-urlencode 'q={ resource.service.name = "our-chat-gateway" && name = "gateway.message.send" }' \
  --data-urlencode 'limit=5'

# 5) 按 traceID 取完整链路
curl -s http://localhost:3200/api/traces/<traceID>
```

---

## 3. 存储与保留

### 3.1 数据位置

- 容器内：`/var/tempo/traces`、`/var/tempo/wal`；
- Docker volume：`our-chat-monitoring-tempo-data`；
- 查看：

```bash
docker volume inspect our-chat-monitoring-tempo-data
docker exec our-chat-tempo du -sh /var/tempo/traces /var/tempo/wal
docker exec our-chat-tempo ls -lh /var/tempo/traces | tail
```

### 3.2 保留期

- `block_retention: 24h`；
- compactor 定期删除过期 block；
- 不保留 24h 以外的 trace；
- 需要保留更久 → 对象存储 + 更大 retention。

### 3.3 备份

dev 单机：

```bash
docker run --rm -v our-chat-monitoring-tempo-data:/data -v "$PWD":/backup \
  alpine tar czf /backup/tempo-data-$(date +%F).tgz -C /data .
```

生产：

- 对象存储版本化 + 生命周期；
- 不备份本地 WAL（可重建）；
- Tempo 配置/租户配置纳入 Git。

---

## 4. 扩容与性能

### 4.1 单机瓶颈

- ingester 内存/磁盘；
- compactor CPU/IO；
- TraceQL 大范围扫描；
- 24h 保留 + 高吞吐 → 磁盘增长快。

### 4.2 生产拓扑

```text
LB → distributor × N
        ↓
   ingester × N (RF=2/3)
        ↓
   object storage
        ↑
   querier × N ← query-frontend × N
        ↑
   compactor × 1/2
```

建议：

- ingester 用本地 SSD 做 WAL；
- compactor 独立节点；
- query-frontend + 缓存（Redis/Memcached）；
- 对象存储开启生命周期；
- 监控 `tempo_ingester_*`、`tempo_compactor_*`、`tempo_query_frontend_*`。

### 4.3 容量估算（粗略）

```text
每日 span 数 = 消息速率 × span/消息 × 86400 × 采样率
每日存储 ≈ 每日 span 数 × 平均 span 大小 / 压缩比
```

例：

```text
7,000 msg/s × 10 span/msg × 86,400 × 5% ≈ 3,024 万 span/天
```

实际大小取决于属性数量/长度、压缩、索引；用 Tempo 自身 metrics 校准。

---

## 5. 排障

| 现象 | 可能原因 | 处理 |
|---|---|---|
| `/ready` 不 ready | ingester 启动中 | 等待 15s；看 `docker logs` |
| 搜不到 trace，但按 ID 能查到 | 时间范围/TraceQL 条件 | 放宽时间；检查属性名 |
| 完全查不到 | 应用没发 OTLP / endpoint 错 | 看应用日志、Tempo 接收指标 |
| 磁盘满 | local 存储 + retention 太大 | 清理/扩盘/换对象存储 |
| 查询慢 | 时间范围大/block 多 | 缩小范围、加缓存、compactor |
| Grafana 报 `unsupported query type` | Grafana/Tempo 插件查询模型 | 用 Trace 列表 table / 升级 Grafana |
| 容器重启丢数据 | local 存储未持久化 | 检查 volume mount |

常用命令：

```bash
docker logs our-chat-tempo --tail 200
docker exec our-chat-tempo du -sh /var/tempo/*
curl -s localhost:3200/metrics | grep tempo_
```

---

## 6. 生产检查清单

- [ ] 对象存储（S3/GCS/Azure）+ 生命周期
- [ ] Tempo 多副本/HA
- [ ] compactor 独立资源
- [ ] query-frontend + 缓存
- [ ] OTLP 内网/TLS/鉴权
- [ ] 采样（head + tail）与成本评估
- [ ] retention 合规
- [ ] 监控/告警：ingester、compactor、query、丢弃
- [ ] 备份/恢复演练
- [ ] 多租户限流
