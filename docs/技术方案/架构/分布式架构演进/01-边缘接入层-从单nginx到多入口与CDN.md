# 01 · 边缘接入层：从单 nginx 到多入口与 CDN

> 结论：**边缘层是当前最容易被低估的单点。** 它同时承载 REST、WebSocket、SSE、SPA 静态资源和 LiveKit 信令；`worker_connections 1024` 先把长连接规模卡在几千级，单容器故障又会让所有能力一起不可用。
> 改造目标不是“把 nginx 换成更快的”，而是把**入口变成可冗余、可灰度、可观测的一层**，并把静态/媒体流量从业务入口剥离。
> 2026-12-13 起 game agent 下线，`/game/` 路由整体 404；本文保留 AI SSE 路径描述时只写 `/agent/`。

---

## 1. 现状事实

| 事实 | 证据 |
|---|---|
| 唯一入口是 `our-chat-web` 容器内的 nginx，80/443 对外 | `docker/docker-compose.prod.yml:155-193` |
| `worker_processes auto`，但 `worker_connections 1024` | `docker/nginx/nginx.conf:4` |
| TLS 证书来自宿主机 `/etc/letsencrypt`，certbot HTTP-01 续期 | `docker/nginx/conf.d/default.conf:8-29`、`docker/docker-compose.prod.yml:180-190` |
| REST 直连 `biz:3007`，WS 直连 `gateway:8090`，AI 走 `/agent/`，LiveKit 走 `/livekit/`；`/game/` 已下线（404） | `docker/nginx/conf.d/default.conf:32-72,89-105,137-158` |
| `/ws` 的 `proxy_read_timeout 3600s`；Upgrade 后由 nginx 透传双向字节流 | `docker/nginx/conf.d/default.conf:74-87` |
| SSE 路径已显式 `proxy_buffering off` / `proxy_cache off` | `docker/nginx/conf.d/default.conf:137-158` |
| 上传体积上限 100MB，与 biz 的 `MaxMultipartMemory` 对齐 | `docker/nginx/nginx.conf:13`、`biz/internal/api/router.go:32` |
| web 容器没有 healthcheck，compose 无 `deploy.resources` / `ulimits` | `docker/docker-compose.prod.yml:155-193` |
| 静态 SPA 由同一个 nginx 从本地 `root` 提供，无 CDN | `docker/nginx/conf.d/default.conf:206-208` |

### 1.1 连接数上限的算术

```
单 worker 可用连接 = worker_connections = 1024
每条 WebSocket 在 nginx 侧占 2 条连接（client + upstream）
→ 单 worker 约 512 条 WS
总上限 ≈ worker_processes × 512
```

`worker_processes auto` 会按 CPU 核数起进程，所以 8 核机器理论上限约 4096 条 WS，**仍比 gateway 单进程 50000 的上限低一个数量级**。这不是 gateway 的问题，是边缘先撞墙。

### 1.2 单容器的故障面

```mermaid
flowchart TD
    U["客户端"] --> N["nginx 单容器"]
    N --> A["REST /api"]
    N --> W["WS /ws"]
    N --> S["SSE /agent"]
    N --> L["LiveKit 信令"]
    N --> ST["SPA 静态资源"]
    N -.->|"容器/宿主机故障"| X["全部入口同时不可用"]
    X --> X1["REST 无法登录"]
    X --> X2["WS 全部断开"]
    X --> X3["AI 进度流中断"]
    X --> X4["会议无法入会"]
```

**REST 与长连接本来在架构上已经解耦（README §1 设计的“故障面分离”），但因为共用同一个 nginx 进程，物理上又被重新耦合了。**

---

## 2. 瓶颈与风险清单

| # | 问题 | 影响 | 量化/边界 |
|---|---|---|---|
| E1 | `worker_connections 1024` | WS 规模被卡在千级 | 每条 WS 占 2 连接；单 worker ≈512 |
| E2 | nginx 单副本、单宿主机 | 入口整体不可用 | 无冗余、无 VIP、无跨 AZ |
| E3 | 静态资源与 API/WS 共用入口 | 静态流量挤占连接与带宽；发布 SPA 要动入口 | SPA 资源每次发布全量重下 |
| E4 | 无 CDN | 用户媒体下载走 COS 源站，延迟与回源成本高 | 图片/头像/游戏产物均为直链 |
| E5 | 边缘无全局限流 | biz 的登录限流是**进程内**计数，多副本后每个副本各算一份 | `biz/internal/api/middleware.go:132-144` |
| E6 | 无 `worker_rlimit_nofile` / `ulimits` | 高连接时 `too many open files` | 容器默认 nofile 可能仅 1024/4096 |
| E7 | 上传 100MB 直穿边缘 | 慢上传长期占用 worker 连接；放大 slowloris 风险 | `client_max_body_size 100m` |
| E8 | 无 healthcheck / 无优雅摘流 | 发布或故障时新请求仍被转发到正在退出的实例 | web 容器无 healthcheck |

> 关键理解：**E1/E2 是容量与可用性问题，E3/E4 是成本与体验问题，E5/E8 是多副本化的前置条件。** 如果只加 nginx 副本但不做健康检查与摘流，多副本反而会把请求打到正在退出的实例。

---

## 3. 目标架构

```mermaid
flowchart TD
    C["客户端"] --> D["DNS / GSLB<br/>按地域/健康分流"]
    D --> LB["云 L4/L7 负载均衡<br/>健康检查 · TLS 可选终结"]
    LB --> N1["nginx-ingress-1<br/>同 AZ"]
    LB --> N2["nginx-ingress-2<br/>跨 AZ"]
    N1 --> R["biz-api 副本组"]
    N1 --> G["gateway 副本组"]
    N2 --> R
    N2 --> G
    N1 --> AI["rag-http"]
    N1 --> LK["LiveKit 信令"]
    C -->|"静态资源"| CDN["CDN"]
    CDN -->|"回源"| COS["COS 静态桶"]
    C -->|"用户媒体"| CDN
    CDN -->|"回源"| MEDIA["COS 媒体桶"]
```

### 3.1 分层职责

| 层 | 职责 | 不做什么 |
|---|---|---|
| DNS / GSLB | 地域分流、健康探测、故障切换 | 不做 TLS、不做业务路由 |
| L4/L7 LB | 四层转发或七层路由、连接保持、健康检查 | 不解析业务 body、不做鉴权 |
| nginx-ingress | TLS 终结（可选）、路径分发、SSE 关缓冲、WS Upgrade、边缘限流 | 不承载业务状态 |
| CDN | 静态与媒体缓存、就近接入、签名校验 | 不缓存 API 响应（除显式规则） |
| 对象存储 | 静态/媒体源站、版本与生命周期 | 不直接暴露私有桶 |

### 3.2 方案对比

| 方案 | 可用性 | 运维成本 | WS/SSE 支持 | 适用阶段 |
|---|---|---|---|---|
| **A. 单机 nginx + keepalived VIP** | 主备切换，仍单活 | 低 | 好 | 预算极低的过渡 |
| **B. 云 LB → 2+ nginx 副本** | 跨 AZ、健康检查 | 中 | 好（L4 或 L7） | **推荐：P1 首选** |
| **C. K8s Ingress Controller** | 跨 AZ、与 HPA/Service 集成 | 中高 | 好 | P5 上 K8s 后 |
| **D. Envoy Gateway / Istio** | 最强 L7、mTLS、灰度 | 高 | 好 | 需要服务网格时 |

**推荐 B 作为 P1 落点，C 作为 P5 的收敛目标。** 理由：当前没有编排层，直接上 K8s Ingress 会把“边缘冗余”和“整站上 K8s”绑在一起，风险不可控；先用云 LB + 两个 nginx 副本拿到可用性，再随 P5 迁移。

TLS 终结位置对比：

| 方式 | 优点 | 缺点 |
|---|---|---|
| LB 终结，回源 HTTP | 证书集中、nginx 轻 | 内网明文，需信任网络边界 |
| LB 终结，回源 HTTPS（re-encrypt） | 端到端加密 | 多一次握手，证书要分发到 nginx |
| LB 四层透传，nginx 终结 | 证书在自有环境 | LB 看不到路径，无法做 L7 健康检查 |
| **推荐** | 公网段 LB 终结 + 内网 re-encrypt（或同 VPC 明文 + 安全组） | 按合规要求选择 |

---

## 4. 具体改造方案

### 4.1 入口冗余与健康检查

1. 新增云 LB（CLB/NLB/ALB），后端挂 **≥2 个 nginx 实例**，分布在不同可用区。
2. nginx 增加 `/healthz`（返回 200）与 `/readyz`（检查上游 biz/gateway 的 TCP 可达性；不可达返回 503）。
3. LB 健康检查用 `/healthz`，间隔 5s，失败 2 次摘除；**不要**用 `/`（SPA 永远 200，无法反映上游）。
4. 发布时先把实例从 LB 摘除（或 `/readyz` 返回 503），等待存量连接排空，再停进程。
5. 会话保持：**不需要**。WS 连接落在哪个 gateway 由 presence 记录；REST 任意副本可处理；SSE 由 `Last-Event-ID` 续传。

### 4.2 nginx 调优

```nginx
# 全局
worker_processes auto;
worker_rlimit_nofile 200000;
events {
    worker_connections 65535;
    multi_accept on;
    use epoll;
}

http {
    # 上游连接复用，降低 TIME_WAIT
    upstream biz_upstream {
        server biz-api:3007;
        keepalive 128;
    }
    upstream gateway_upstream {
        server gateway:8090;
        keepalive 64;
    }

    # 慢连接防护
    client_header_timeout 10s;
    client_body_timeout 30s;
    send_timeout 30s;
    keepalive_timeout 65s;

    # 边缘限流（按 IP；全局限流仍在 Redis，见 03）
    limit_req_zone $binary_remote_addr zone=api_rl:20m rate=50r/s;
    limit_conn_zone $binary_remote_addr zone=ws_conn:20m;

    # WS 路径
    location /ws {
        proxy_pass http://gateway_upstream;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        limit_conn ws_conn 20;
        # 不要在 WS 路径开 proxy_buffering；Upgrade 后 nginx 不缓冲
    }

    # SSE 路径必须关缓冲（game 已下线，恢复时再补 /game/）
    location /agent/ { proxy_buffering off; proxy_cache off; proxy_read_timeout 3600s; }
}
```

要点：
- `worker_connections` 与 `worker_rlimit_nofile` 必须一起调；只调前者会在 fd 层失败。
- 容器需显式 `ulimits.nofile`（compose `ulimits: nofile: {soft: 200000, hard: 200000}`），否则宿主机/容器运行时默认值会截断。
- 上游 `keepalive` 减少到 biz/gateway 的建连开销；但 WS 是长连接，不受此影响。
- 上传直传后（见 08），把 `client_max_body_size` 从 100m 降到 2m，API 面不再接受大 body。

### 4.3 静态资源与 CDN

| 资源 | 缓存策略 | 说明 |
|---|---|---|
| `index.html` | `no-cache` / `max-age=0, must-revalidate` | 保证发版立即生效 |
| `assets/*.[hash].js/css` | `public, max-age=31536000, immutable` | 内容哈希文件名，永不覆盖 |
| 字体/图片（构建产物） | `max-age=604800` | 可接受一周缓存 |
| 用户上传图片 | `private, max-age=3600` + 签名 URL | 私有桶，不直接公开 |
| 游戏产物 HTML | `private, max-age=300` + 属主校验 | 分享链接单独签名 |
| API 响应 | `no-store` | 避免中间层缓存敏感数据 |

落地步骤：
1. 构建产物上传到 COS `web-static` 桶（带 hash 的 assets + index.html）。
2. CDN 回源该桶，配置 `index.html` 不缓存、assets 长缓存。
3. nginx 只保留 SSR/回退能力，或直接 302 到 CDN（如果不想保留静态托管）。
4. 用户媒体走 `media` 桶 + CDN 签名 URL；回源鉴权由 COS 完成。

### 4.4 边缘安全与限流

| 控制 | 位置 | 说明 |
|---|---|---|
| DDoS / CC 防护 | 云 WAF / LB | 清洗 SYN Flood、HTTP Flood |
| IP 级速率限制 | nginx `limit_req` | 第一道，粗粒度 |
| 用户级/接口级限流 | biz + Redis | 第二道，精确到用户与接口（见 03） |
| 请求体大小 | nginx + biz | API 2MB；上传走直传后不再经过 nginx |
| 连接数限制 | nginx `limit_conn` | 防单 IP 占满 WS |
| 隐藏内部端点 | nginx 精确匹配 | 已有 `/agent/metrics` 404（`/game/metrics` 随下线一并移除） |
| 超时 | nginx + 上游 | 防 slowloris；SSE/WS 单独放宽 |

> **反向理解**：边缘限流只能挡“无差别攻击”，挡不住“已登录用户的分布式刷接口”；后者必须靠 Redis 全局限流（见 03）与业务配额（AI 日限额）。

### 4.5 可观测性

- nginx 开启 `stub_status`（仅内网），由 `nginx-prometheus-exporter` 抓取：`nginx_connections_active`、`nginx_http_requests_total`、`nginx_upstream_*`。
- access log 加 `$request_time`、`$upstream_response_time`、`$upstream_addr`、`$http_x_request_id`；接入 Loki/日志平台。
- 关键告警：5xx 比例、上游健康检查失败、WS 握手 101 比例、连接数接近上限、证书到期 < 14 天。

---

## 5. 请求处理全流程（含分支与异常）

```mermaid
flowchart TD
    A["客户端请求"] --> B{"DNS/GSLB 选入口"}
    B --> C["云 LB 健康检查"]
    C -->|"后端不健康"| C1["摘除该 nginx"]
    C1 --> C2["转发到健康实例"]
    C -->|"健康"| D["nginx 接收"]
    C2 --> D
    D --> E{"路径类型"}
    E -->|"静态 assets"| F{"CDN 命中?"}
    F -->|"命中"| F1["直接返回"]
    F -->|"未命中"| F2["回源 COS 并缓存"]
    E -->|"REST /api"| G{"边缘限流通过?"}
    G -->|"否"| G1["429 + Retry-After"]
    G -->|"是"| H["转发 biz-api"]
    H -->|"上游 5xx/超时"| H1["proxy_next_upstream 重试另一副本"]
    H1 -->|"仍失败"| H2["502/504 + 请求 ID"]
    E -->|"WS /ws"| I{"Upgrade 头?"}
    I -->|"否"| I1["400"]
    I -->|"是"| J["转发 gateway"]
    J -->|"连接数超限"| J1["503 / 关闭"]
    E -->|"SSE /agent"| K["关缓冲 + 长读超时"]
    K --> L["转发 rag-http"]
    E -->|"LiveKit /livekit/"| M["WebSocket 信令反代"]
    D -.->|"实例退出"| N["/readyz 返回 503<br/>等待连接排空"]
```

---

## 6. 实施步骤与验收

### 6.1 步骤

| 步 | 动作 | 回滚 |
|---|---|---|
| 1 | 加 `worker_rlimit_nofile`、`ulimits.nofile`、`worker_connections 65535` | 改回配置即回滚 |
| 2 | 加 `/healthz`、`/readyz`，LB 接入两个 nginx 副本 | 保留单实例入口 |
| 3 | 静态资源上传 COS + CDN，nginx 保留回退 | CDN 故障时回源 nginx |
| 4 | 边缘限流 + 上传体积下调到 2MB | 按路径灰度 |
| 5 | 接入 nginx 指标与日志 | 无侵入 |

### 6.2 验收

| 指标 | 目标 |
|---|---|
| 单 nginx 实例 WS 承载 | ≥ 20,000（`worker_connections 65535`，2 连接/WS） |
| 杀任一 nginx 实例 | 新请求 0 失败；存量 WS 客户端在 30s 内重连成功 |
| 静态首屏 | CDN 命中率 ≥ 95%，P95 TTFB ≤ 200ms |
| 边缘 5xx | < 0.1% |
| 证书到期 | 自动续期，告警提前 14 天 |
| 发布 | 摘流 → 排空 → 退出，无 502 |

### 6.3 风险

| 风险 | 缓解 |
|---|---|
| LB 不支持 WS 长连接 | 选 L4/L7 明确支持 Upgrade 的产品；或 L4 透传到 nginx |
| CDN 缓存了 `index.html` | 显式 `no-cache` + 版本化发布 |
| 多 nginx 配置漂移 | 配置进 Git，镜像/ConfigMap 统一分发 |
| 边缘限流误伤 NAT 用户 | 按 IP 的阈值放宽，精确限流放 Redis |
| 证书在多实例不一致 | cert-manager/ACM 统一签发，禁止手工拷贝 |

---

## 7. 证据索引

| 事实 | 位置 |
|---|---|
| nginx 单容器、80/443、证书挂载 | `docker/docker-compose.prod.yml:155-193` |
| `worker_connections 1024` | `docker/nginx/nginx.conf:4` |
| `/ws` 反代与长读超时 | `docker/nginx/conf.d/default.conf:74-87` |
| SSE 关缓冲 | `docker/nginx/conf.d/default.conf:137-158` |
| 上传 100MB 上限 | `docker/nginx/nginx.conf:13` |
| biz multipart 100MB | `biz/internal/api/router.go:32` |
| 登录限流为进程内计数 | `biz/internal/api/middleware.go:127-204` |
| 内部 metrics 端点已封禁 | `docker/nginx/conf.d/default.conf:128` |
| `/game/` 已下线（404） | `docker/nginx/conf.d/default.conf:129,160-175` |

> 未验证项：云 LB 的具体产品能力（是否支持 WS/SSE、连接空闲超时上限）需按所选云厂商文档确认；本文只给选型维度，不假设具体产品参数。
