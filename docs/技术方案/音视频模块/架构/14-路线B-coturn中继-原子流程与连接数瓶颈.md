# 14 · 路线 B：coturn TURN 中继的原子流程与连接数瓶颈

> 本章版本：以仓库代码为准（`web/src/utils/iceServers.ts`、`web/src/utils/webrtc.ts`、`biz/internal/api/auth_routes.go`、`docker/coturn/turnserver.conf`、`docker-compose.prod.yml`），协议侧 RFC 8656 / 8489。
> 本章目标：读完能回答 ① 1v1 打洞失败后，从取凭据到媒体经中继转发，逐步发生了什么；② 这条路线里服务器要维护多少 allocation、端口、连接与带宽，具体上限是多少；③ 按什么顺序优化，代价是什么。
> 本章定位：三条音视频路线系列的第 2 篇，是 [13 篇](./13-路线A-1v1-P2P直连-原子流程与连接数瓶颈.md) 的失败分支；多人会议见 [15 篇](./15-路线C-LiveKit会议-原子流程与连接数瓶颈.md)，端口复用原理见 [11 篇](./11-端口复用与连接数上限-四元组与UDP-Mux.md)，容量总公式见 [10 篇](./10-服务器转发能力上限与优化.md)。
>
> 读前提示：本篇会出现 `client`、`peer`（对端）、`allocation`、`session`、`channel`、`配额` 等 TURN 专词，第一次读请先翻 [00.1 术语速查表](./00.1-术语速查表-从零读懂本系列.md) §1，那里用一次通话把五个角色串起来了。

P2P 打不通时（对称 NAT、企业防火墙、VPN 虚拟网卡），浏览器会向 coturn 申请一个「中继地址」，双方都把媒体发到这个地址，由 coturn 转发。**服务器第一次开始接触媒体包，但只按地址转发，不解码、不理解房间**。代价很直接：每通双边中继要在服务器上占 2 个 allocation、2 个 relay 端口、2 份入向与 2 份出向带宽，于是连接数、端口、配额、带宽四类约束同时出现——这条路线是三条路线里服务器资源压力最「按会话线性增长」的一条。

---

## 0. 先列全：这条路线覆盖的环节

| # | 环节 | 主线 / 分支 / 异常 | 展开位置 |
|---|---|---|---|
| ① | 凭据获取与前端缓存 | 主线 + 异常 | §4.1 |
| ② | 建 PeerConnection 与 STUN 反射 | 主线 | §4.2 |
| ③ | Allocate / Permission / ChannelBind | 主线 | §4.3 |
| ④ | relay 候选经业务 WS 交换 | 主线 + 缓存 | §4.4 |
| ⑤ | 连通性检查与 ChannelData 转发 | 主线 + 分支 | §4.5 |
| ⑥ | 配额、端口、权限、凭据、时钟异常 | 异常 | §4.6、§5 |
| ⑦ | 会话结束与资源释放 | 主线 | §4.7 |
| ⑧ | 连接数瓶颈与优化 | 分析 | §6、§7 |

**未展开声明**：TURN 报文逐字段（Allocate/Refresh/CreatePermission/ChannelBind 的属性编码）、DTLS 握手细节、coturn 内部线程模型；只讲与连接数相关的部分，深入见 [11 篇](./11-端口复用与连接数上限-四元组与UDP-Mux.md)。

---

## 1. 参与角色与状态

| 角色 | 干什么 | 状态 |
|---|---|---|
| 浏览器 A / B | 拉凭据、建 PC、收集 srflx/relay 候选、收发 SRTP | `iceServers` 模块缓存、`pendingIceCandidates` |
| biz REST | `GET /api/turn-credentials` 鉴权后算短期 HMAC 凭据 | `TURN_SECRET`、`TURN_HOST`、`TURN_TTL_SEC` |
| 业务 WS + biz | 转发 `call:ice`（relay 候选）与 `call:start/accept` | Redis `call:session` |
| coturn | STUN 反射、分配 relay 地址、权限校验、双向转发 | 每个 allocation：5-tuple、relayed address、permissions、channels |

**凭据契约**（`auth_routes.go:419-439,455-460`，B）：

```text
username   = "<到期 Unix 秒>:<userId>"        例：1780000000:10301
credential = base64(HMAC-SHA1(TURN_SECRET, username))
iceServers = stun:host:3478 + turn:host:3478?transport=udp
             + turn:host:3478?transport=tcp + turns:host:5349?transport=tcp
```

默认 `TURN_TTL_SEC=86400`，响应 `Cache-Control: no-store`（`auth_routes.go:414-416`）。

---

## 2. 全景流程图（主流程 / 分支 / 异常 / 缓存）

```mermaid
flowchart TD
    START["P2P 失败或 forceRelay"] --> CRED["ensureIceServers 查缓存"]
    CRED --> HIT{"缓存未过期?"}
    HIT -->|"是"| CFG["用缓存 iceServers"]
    HIT -->|"否"| REST["GET /api/turn-credentials"]
    REST --> AUTH{"会话鉴权通过?"}
    AUTH -->|"否"| DEG["退化为空候选"]
    AUTH -->|"是"| SIGN["算 expiry 冒号 uid 与 HMAC"]
    SIGN --> CACHE[("按 ttl 缓存并提前 60 秒刷新")]
    CACHE --> CFG
    CFG --> PC["建 PeerConnection 带 STUN 与 TURN"]
    PC --> STUN["STUN Binding 取 srflx 候选"]
    PC --> ALLOC["向 coturn 发 Allocate"]
    ALLOC --> Q1{"配额与端口够吗?"}
    Q1 -->|"否"| E1["486 配额或 508 端口"]
    Q1 -->|"是"| RELAY["返回 XOR-RELAYED-ADDRESS"]
    RELAY --> PERM["CreatePermission 与 ChannelBind"]
    PERM --> CAND["生成 relay 候选经 call ice 交换"]
    CAND --> CHECK{"ICE 选中 relay 路径?"}
    CHECK -->|"否"| P2P["回到路线 A 直连"]
    CHECK -->|"是"| MEDIA["ChannelData 经中继双向转发"]
    MEDIA --> Q2{"配额 端口 带宽到顶?"}
    Q2 -->|"是"| E2["降质 拒绝或全员卡顿"]
    Q2 -->|"否"| KEEP["维持中继"]
    KEEP --> END["会话结束释放 allocation"]
    END --> FREE["端口与配额回池"]
    DEG -.->|"仅 host 候选"| P2P
    PERM -.->|"权限被拒"| E3["403 Forbidden IP"]
```

图中缓存通道是前端 `iceServers`（`cached`/`expiresAt`/`inflight`）与 coturn 的 allocation 状态表；异常分支覆盖 486 / 508 / 403 / 鉴权失败 / 配额打满。

---

## 3. 时序图：凭据 → 中继 → 媒体

```mermaid
sequenceDiagram
    autonumber
    participant A as 浏览器 A
    participant API as biz REST
    participant W as 业务 WS
    participant T as coturn
    participant B as 浏览器 B
    A->>API: GET /api/turn-credentials
    API->>API: 校验会话并算短期凭据
    API-->>A: 返回 iceServers 与 ttl
    A->>T: STUN Binding 取 srflx
    T-->>A: 返回映射地址
    A->>T: Allocate 带 username 与 credential
    T->>T: 校验时间戳与 HMAC 签名
    T-->>A: 返回 relay 地址与端口
    A->>T: CreatePermission 与 ChannelBind
    A->>W: call ice 发 relay 候选
    W-->>B: 转发 relay 候选
    B->>T: 向 relay 地址发媒体
    T-->>A: 从该 allocation 转发给 A
    A-->>B: 反向媒体经 relay
    Note over A,B: 每个 allocation 独占一个 relay 端口
    A->>T: Refresh 或结束释放
```

---

## 4. 原子步骤（输入 → 动作 → 输出）

### 4.1 阶段 A：凭据（建连前）

| # | 输入 | 动作 | 输出 | 证据 |
|---|---|---|---|---|
| 1 | 发起/接听/rejoin | `await ensureIceServers()` | 有效 `iceServers` | `useCall.ts:466,640,308,530`、`iceServers.ts:29-46` |
| 2 | 缓存 | 若 `cached.length && now < expiresAt - 60_000` 直接返回；否则查 `inflight` 去重 | 命中或一次请求 | `iceServers.ts:30-31` |
| 3 | — | `http.get('/api/turn-credentials')`，带会话 cookie | HTTP 请求 | `iceServers.ts:34`、`auth_routes.go:36` |
| 4 | 会话 | `AuthenticateToken` 校验；无 `TURN_SECRET`/`TURN_HOST` 时返回空数组 + `ttl=0`（降级） | 鉴权结果 | `auth_routes.go:411-423` |
| 5 | `userId`、当前时间 | `expiry = now + ttlSec`；`username = expiry:uid`；`credential = base64(HMAC-SHA1)` | 短期凭据 | `auth_routes.go:424-426,455-460` |
| 6 | 凭据 | 组装 `stun:` 一项 + `turn:udp` / `turn:tcp` / `turns:tls` 三项，写 `username/credential` | `iceServers` | `auth_routes.go:427-438` |
| 7 | 响应 | `Cache-Control: no-store`；前端写 `cached`、`expiresAt = now + ttl*1000` | 缓存（提前 60s 刷新） | `auth_routes.go:415`、`iceServers.ts:35-36` |
| 8 | 请求失败 | 不抛错，退化为已有缓存或空数组 | 仅 host 候选，通话不阻断 | `iceServers.ts:37-40` |

### 4.2 阶段 B：建 PC 与 STUN

| # | 输入 | 动作 | 输出 | 证据 |
|---|---|---|---|---|
| 9 | `iceServers` | `new RTCPeerConnection(buildRtcConfiguration(forceRelay))`，`iceCandidatePoolSize: 0` | PC 对象 | `webrtc.ts:12-19,151` |
| 10 | `forceRelay && hasTurn` | 设 `iceTransportPolicy='relay'`，只收 relay 候选；否则默认 `all` | 候选策略 | `webrtc.ts:26-30` |
| 11 | PC | 浏览器向 `stun:host:3478` 发 Binding Request | srflx 候选 | RFC 8489，A；`turnserver.conf:10` |
| 12 | 反射地址 | `XOR-MAPPED-ADDRESS` 返回，客户端得到 srflx | 候选 | RFC 8489，A |

### 4.3 阶段 C：Allocate 与权限

| # | 输入 | 动作 | 输出 | 证据 |
|---|---|---|---|---|
| 13 | 凭据 | 向 coturn `3478` 发 `Allocate`（UDP/TCP）或 `5349`（TLS） | 请求 | `turnserver.conf:10,12` |
| 14 | 凭据 | coturn 用 `static-auth-secret` 校验时间戳与 HMAC；检查 `user-quota` / `total-quota` | 通过或 486 | `turnserver.conf:18,55-56`、`compose:225` |
| 15 | 端口池 | `turnipports_allocate()` 从 `49160-50159` 取一个空闲端口，`socket(2)+bind(2)` | 1 个 relay socket | `turnserver.conf:24-25`、coturn 官方设计文档，A |
| 16 | allocation | 返回 `XOR-RELAYED-ADDRESS = 公网IP:端口`；写 `external-ip` 保证地址可达 | relay 候选地址 | `compose:228`、RFC 8656，A |
| 17 | 对端 IP | `CreatePermission` 授权对端 IP，`ChannelBind` 绑定 channel number | 权限与通道 | RFC 8656，A |
| 18 | 地址黑名单 | `denied-peer-ip` 检查：回环、云元数据、VPC 私网、docker 网桥被拒 | 通过或 403 | `turnserver.conf:36-49` |

> 为什么每个 allocation 独占端口：relay 地址要发给「不知情的第三方 peer」，peer 发回的加密媒体包不是 STUN、不带 ICE ufrag，coturn 不解析内容，只能靠目的端口区分会话。这是实现选择而非 UDP 硬限制，详见 [11 篇](./11-端口复用与连接数上限-四元组与UDP-Mux.md) §2–3。

### 4.4 阶段 D：候选交换与连通

| # | 输入 | 动作 | 输出 | 证据 |
|---|---|---|---|---|
| 19 | relay 候选 | `onicecandidate` → `wsClient.send('call:ice')` | 上行帧 | `useCall.ts:91-99` |
| 20 | `call:ice` | biz 按 `callId` 解析双方并 `PublishDownlink`（排除本设备） | 对端收到 relay 候选 | `callRelay.go:205-222` |
| 21 | 对端候选 | `addIceCandidate`，远端描述未到先入 `pendingIceCandidates` | 候选对 | `webrtc.ts:621-649` |
| 22 | 候选对 | ICE 连通性检查：host/srflx 优先，全失败则提名 relay；`forceRelay` 时只有 relay 可选 | 选中路径 | `webrtc.ts:20-30`、RFC 8445，A |
| 23 | 首次 `failed` | `escalateToRelay()` → `setForceRelay(true)` → 仅主叫 `rejoinCall(..., true)`，对端同步标志 | relay-only 重连 | `useCall.ts:107-137,303-306,584-602` |

### 4.5 阶段 E：媒体转发与释放

| # | 输入 | 动作 | 输出 | 证据 |
|---|---|---|---|---|
| 24 | 客户端包 | `Send Indication` / `ChannelData` 经 3478 到 coturn，从 relay socket 发给对端 | 一份下行 | RFC 8656，A |
| 25 | 对端包 | 从 relay 端口进入，按 allocation 的 permission/channel 转回客户端 | 反向一份 | 同上 |
| 26 | 双向 | A、B 各自一个 allocation → 每通 2 个端口、2 份入向、2 份出向 | 服务器媒体成本 | [10 篇](./10-服务器转发能力上限与优化.md) §4.2 |
| 27 | 会话期内 | `Refresh` 续期；结束或超时后 `shutdown` 释放 socket 与配额 | 端口与 allocation 回池 | coturn 官方设计文档，A |

---

## 5. 状态与缓存

| 状态 / 缓存 | 位置 | 生命周期 | 陈旧后果 |
|---|---|---|---|
| `cached` / `expiresAt` / `inflight` | 前端模块 | `ttl`（默认 86400s），提前 60s 刷新 | 凭据过期 → Allocate 被拒 → 只有 host 候选 |
| TURN allocation | coturn | TTL 内 + Refresh 续期 | 端口/配额不释放，后续 486/508 |
| relay 端口 | 内核 socket | allocation 生命周期 | 端口池耗尽 → 508 |
| permissions / channels | coturn | allocation 内 | 权限过期 → 媒体单向 |
| `pendingIceCandidates` | 前端 | SDP 到齐后清空 | relay 候选丢失 → 退回 P2P 或失败 |
| `call:session` | Redis | 1h | 忙线误判 |

**异常速查**：`486 Allocation Quota Reached`（`user-quota` 或 `total-quota`）、`508 Insufficient Capacity`（端口段耗尽或 EVEN-PORT 不支持）、`403 Forbidden IP`（`denied-peer-ip` 误伤合法 peer）、凭据过期（时钟偏差或 ttl 缓存）、源 IP 被 SNAT（若将来启用 multiplex-peer 会破坏源地址唯一性）。

---

## 6. 连接数瓶颈分析（图后的文字分析）

### 6.1 一条中继会话要维护多少连接

设并发通话 `C`、relay 命中率 `r`（[13 篇](./13-路线A-1v1-P2P直连-原子流程与连接数瓶颈.md) §6.3），双边中继每通：

| 资源 | 每通 | `C×r` 通合计 |
|---|---|---|
| TURN allocation | 2 | `2×C×r` |
| relay UDP 端口 | 2 | `2×C×r`（标准模式） |
| 客户端↔coturn 控制 5-tuple | 2 | `2×C×r` |
| coturn↔peer 媒体路径 | 2 入 + 2 出 | `4×C×r` 份流 |
| 服务器出向带宽 | `2×b` | `2×b×C×r` |
| 权限/通道表项 | 每 allocation ≥1 | 随会话线性增长 |

单边 relay（一端 host/srflx 可达）时上述全部减半；两端 P2P 直连时为 0。

### 6.2 当前配置下的具体上限

| 约束 | 数值 | 结果 |
|---|---|---|
| relay 端口池 | `49160-50159` = **1000** 个 | ≤1000 allocation |
| `total-quota` | **500** | **≤500 allocation ≈ 250 通双边中继** |
| `user-quota` | 100 | 单用户 ≤100 allocation |
| 100 Mbps 出向、720p 1.5 Mbps | `100/(2×1.5)` | **≈33 通** |
| 100 Mbps 出向、360p 0.4 Mbps | `100/(2×0.4)` | **≈125 通** |
| 1 Gbps 出向、720p | `1000/3` | ≈330 通 → 配额 250 通先到顶 |
| 250 通双边 @1.5 Mbps | `250×3` | ≈750 Mbps，单机硬墙 |

来源：[10 篇](./10-服务器转发能力上限与优化.md) §4.2、[04 规模化](./04-规模化-容量模型故障域与可观测性.md) §1.1，B/C。

**瓶颈排序**：视频场景 **出向带宽第一**（33 通就打满 100 Mbps），`total-quota=500` 第二，1000 端口第三；音频或大带宽机器上配额先到顶。TURN over TCP/TLS 还额外消耗连接与 CPU，容量低于纯 UDP。

### 6.3 与另两条路线的对比

| 维度 | [13 P2P](./13-路线A-1v1-P2P直连-原子流程与连接数瓶颈.md) | 本篇 TURN | [15 SFU](./15-路线C-LiveKit会议-原子流程与连接数瓶颈.md) |
|---|---|---|---|
| 服务器媒体连接 | 0 | `2×C×r` 个 allocation + 同量端口 | N 条发布流 + N×s 条订阅流，单 UDP 端口 mux |
| 是否按会话占端口 | 否 | **是**（标准 coturn） | 否（ufrag mux） |
| 会话语义 | Redis 通话态 | allocation + permission/channel | Room/Participant/Track |
| 主要瓶颈 | P2P 成功率 `r` | 带宽 → 配额 → 端口 | 轨道数 → 出向带宽 → 单节点 |

> ★ 关键理解点：这里「连接数」真正被端口卡住，是**因为 coturn 标准实现选择每会话一个 relay 端口**，不是 UDP 协议限制。coturn 官方 `--multiplex-peer` 用「peer 源 IP:port → session 表」分用，4 线程 8 个端口可跑 2 万 allocation（[11 篇](./11-端口复用与连接数上限-四元组与UDP-Mux.md) §3，A）。**版本已复核：PR #1916 于 2026-05-18 才合并进 master，4.6.x / 4.7.0 均不含该特性，项目 `4.6-alpine` 无法启用**；完整技术拆解、与 LiveKit 的对比及适用性结论见 [14.1 子文档](./14.1-coturn-Multiplex-Peer-端口复用与LiveKit连接模型对比.md)。

---

## 7. 具体优化方案

| 优先级 | 动作 | 量化收益 | 代价 / 选错会怎样 |
|---|---|---|---|
| P0 | 提高 P2P 成功率（[13 篇](./13-路线A-1v1-P2P直连-原子流程与连接数瓶颈.md) §7） | `r` 每降 10 个百分点，allocation 与出向带宽同步降 `0.2×C` | 最有效且成本最低；候选过多会拖慢 ICE |
| P0 | QoE 上报，统计 relay 命中率与 486/508/403 分布 | 才能知道 `r` 与真实瓶颈 | 无数据就调配额=盲调 |
| P1 | 降码率 / 音频优先 / 语音模式 | 720p→360p 让 100 Mbps 从 33 通升到 125 通；关视频降到 kbps 级 | 画质取舍；需业务侧降级阶梯 |
| P1 | 配额、端口段与带宽**联动**调整 | 消除 486/508 | 只扩端口不改 `total-quota` 无效；只扩配额不扩带宽会把故障变成全员卡顿 |
| P1 | 保持 `iceCandidatePoolSize: 0`、减少通话内 `reset()` | 少占十几个 allocation/用户 | 候选收集略慢 |
| P1 | 多 coturn 实例 + L4 LB / DNS 轮询 / Anycast | 端口、配额、带宽一起水平扩 | 需共享 `TURN_SECRET`、会话亲和、源 IP 保留与健康检查 |
| P2 | 评估 `--multiplex-peer`（**版本复核已完成：4.6/4.7 不含，需跨大版本升级**） | 4 线程 8 端口替代 1000 端口池，官方测试 2 万 allocation；实测 `UdpRcvbufErrors` −99.6%、CPU −65% | 依赖源 IP 不被 SNAT、`EVEN-PORT` 被拒、每 allocation 256 peer 上限；且**当前带宽与 `total-quota` 先到顶，端口不是瓶颈**。详见 [14.1 子文档](./14.1-coturn-Multiplex-Peer-端口复用与LiveKit连接模型对比.md) |
| P2 | 启用 TURN/TLS 443 覆盖企业网络 | 提升连通率，减少「完全打不通」 | TLS 与 TCP 增加 CPU/延迟；证书与域名要匹配 |
| P2 | NTP 时钟同步、凭据 TTL 与前端 60s skew 复核 | 消除「凭据刚拿就过期」 | 跨机部署尤其重要 |
| P2 | 监控 allocation 数、端口占用、486/508/403、出向 pps | 容量水位可预警 | 需要 Prometheus/日志采集 |

**验收清单**：`ss -lunp` 确认 relay 端口段；压测 10/33/100/250 通双边中继，观察谁先到顶；注入配额打满与端口耗尽用例；验证 UDP 被封时 TCP/TLS 兜底可用。

---

## 8. ★ 关键理解点与自检

- **核心机制**：每 allocation 一个 relayed transport address，第三方 peer 往这个地址发加密媒体包；coturn 靠目的端口分用，因此端口与配额按会话线性增长。
- **反向理解**：扩端口段不等于扩容，`total-quota` 与出向带宽仍卡着；配额放宽而带宽没扩，故障从明确报错退化为无声卡顿。反过来，提高 P2P 成功率能同时削减所有服务器资源。
- **边界**：单边 relay 只占一半资源；TCP/TLS 是控制入口的差异，relay 侧仍占端口；`multiplex-peer` 能消除端口项但引入源 IP 与 peer 表的新约束。
- **对比性理解**：与 [13 篇](./13-路线A-1v1-P2P直连-原子流程与连接数瓶颈.md) 比，服务器从「零媒体连接」变成 `2×C×r`；与 [15 篇](./15-路线C-LiveKit会议-原子流程与连接数瓶颈.md) 比，TURN 不懂房间/轨道，所以按会话占端口，SFU 懂会话所以能单端口 mux。

**自检**：① 一通双边中继占几个 allocation、几个端口？② 为什么 peer 发回的包没有会话标识？③ 100 Mbps 下 720p 与 360p 各能跑多少通？④ 为什么「只扩端口」常常没用？⑤ `multiplex-peer` 消除了哪一项约束、留下了哪几项？

**通关标准**：能复述 27 个原子步骤，能写出 `出向 = 2×b×C×r`，并能给出四类约束的瓶颈排序。

---

## 9. 参考与引用

| 类别 | 来源 |
|---|---|
| 规范（A） | RFC 8656 / 5766（TURN allocation、relayed address、permissions、channels）、RFC 8489（STUN）、RFC 8445（ICE）、RFC 7983（同端口分用） |
| 官方实现（A） | coturn `docs/multiplex-peer.md`（标准模式一会话一 socket、`mp_peer_table`、8 端口/4 线程、限制） |
| 仓库事实（B） | `web/src/utils/iceServers.ts`、`web/src/utils/webrtc.ts`、`web/src/hooks/useCall.ts`、`biz/internal/api/auth_routes.go:411-460`、`docker/coturn/turnserver.conf`、`docker/docker-compose.prod.yml:213-228`、`biz/internal/realtime/callRelay.go:205-222` |
| 项目文档 | [09 篇](./09-音视频模块边界与协作全景.md)、[10 篇](./10-服务器转发能力上限与优化.md)、[11 篇](./11-端口复用与连接数上限-四元组与UDP-Mux.md)、[12 篇](./12-编解码与性能参数-现状量化及优化空间.md)、[04 规模化](./04-规模化-容量模型故障域与可观测性.md)、[音视频通话-NAT 穿透与自建 TURN 方案](../音视频通话-NAT穿透与自建TURN方案.md) |

> 证据分级沿用 [00 总览](./00-总览-调研结论与演进路线.md)：A = 标准/官方源码，B = 仓库事实，C = 估算。所有容量数字上线前需压测复核。
