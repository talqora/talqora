# 09 · 实时音视频：LiveKit 集群与 TURN 多节点

> 结论：**媒体面已经是“业务不碰媒体包”的正确架构，但物理上仍是单 SFU + 单 TURN + 单公网 IP。**
> 一场会议的全部媒体流压在一个 LiveKit 进程、一张网卡、一个 UDP 端口上；P2P 失败时的中继也只有一个 coturn 节点、一段 relay 端口。
> 改造方向：**SFU 按房间分节点（Redis 协调）→ TURN 多节点多 IP（客户端拿一组候选）→ 按地域就近接入 → 节点故障可 drain。**

---

## 1. 现状事实

| 事实 | 证据 |
|---|---|
| LiveKit 单容器，镜像固定 `v1.13.11` | `docker/docker-compose.prod.yml:186-209` |
| `--bind 0.0.0.0`、`--udp-port 7882`、`--node-ip ${LIVEKIT_EXTERNAL_IP}` | `docker/docker-compose.prod.yml:195-205` |
| 只映射 `7881/tcp`（ICE-TCP）与 `7882/udp`（媒体） | `docker/docker-compose.prod.yml:206-208` |
| 信令 7880 不对外，由 nginx `/livekit/` 反代并终结 TLS | `docker/nginx/conf.d/default.conf:85-103` |
| LiveKit key 与 biz 的 `LIVEKIT_API_KEY/SECRET` 必须一致 | `docker/docker-compose.prod.yml:192-194` |
| biz 签发 15min 入场 JWT；控制面管房间/参与者/权限 | `biz/internal/service/livekit.go:18,50-72`、`conference.go:24-39` |
| 会议人数上限：视频 16 / 语音 30 | `biz/internal/service/conference.go:24-39` |
| coturn `network_mode: host`，复用 nginx 证书 | `docker/docker-compose.prod.yml:219-234` |
| STUN/TURN 3478，TURNS 5349，relay 49160-50159（1000 个端口） | `docker/coturn/turnserver.conf:8-25` |
| `use-auth-secret` + `realm=tujiang.tech`，短期 HMAC 凭据 | `turnserver.conf:15-19` |
| 配额 `user-quota=100`、`total-quota=500` | `turnserver.conf:51-56` |
| 禁止中继到回环/云元数据/本机 VPC/docker 网段 | `turnserver.conf:33-49` |
| 1v1 走 P2P，失败升级 TURN relay-only；会议走 SFU | `README.md` §6 |

### 1.1 当前媒体拓扑

```mermaid
flowchart TD
    U1["用户 A"] -->|"信令 WSS /livekit/"| N["nginx 单入口"]
    N --> L["LiveKit 单节点<br/>UDP 7882"]
    U2["用户 B"] -->|"信令 WSS"| N
    U2 -->|"媒体 UDP 7882"| L
    U1 -->|"媒体 UDP 7882"| L
    U1 -.->|"1v1 P2P 失败"| T["coturn 单节点<br/>relay 49160-50159"]
    U2 -.-> T
```

单节点的三个硬上限：
1. **单进程 CPU/内存**：所有房间的转发、拥塞控制、 simulcast 解析都在一个进程。
2. **单公网 IP + 单 UDP 端口**：带宽受网卡/云厂商单 IP 带宽上限约束。
3. **单点故障**：节点挂 = 所有进行中的会议中断；没有 drain 机制。

---

## 2. 瓶颈与风险

| # | 问题 | 影响 | 说明 |
|---|---|---|---|
| M1 | 单 SFU | 会议容量受单机 CPU/带宽 | 一场会议不能跨 SFU（除非级联），只能按房间分节点 |
| M2 | 单公网 IP/端口 | 带宽上限、端口被限速 | 云厂商按实例带宽计费/限速 |
| M3 | 单 TURN | P2P 失败率高时中继打满 | relay 端口 1000 个，`total-quota=500` |
| M4 | 无节点 drain | 发布/缩容中断会议 | 没有“停止接新房间、等存量结束” |
| M5 | 无地域就近 | 远端用户 RTT 高 | 单地域部署 |
| M6 | 信令单入口 | nginx 故障导致无法入会 | 与 01 同源 |
| M7 | 监控缺失 | 无法按节点看丢包/带宽/房间数 | 只有容器存活探针 |

> 关键理解：**SFU 的扩展单位是“房间”，不是“参与者”。** 一个房间的所有参与者必须连到同一台 SFU（否则要级联/混流）；所以扩容靠“更多房间分散到更多节点”，而不是“一场大会自动分摊到多台”。

---

## 3. 目标架构

```mermaid
flowchart TD
    subgraph EDGE["边缘"]
        DNS["GeoDNS / GSLB"] --> LB["L4 LB（WS + UDP 健康检查）"]
    end
    subgraph R1["区域 A"]
        L1["LiveKit-A1"]
        L2["LiveKit-A2"]
        T1["coturn-A1<br/>IP-A1"]
        T2["coturn-A2<br/>IP-A2"]
    end
    subgraph R2["区域 B"]
        L3["LiveKit-B1"]
        T3["coturn-B1<br/>IP-B1"]
    end
    subgraph COORD["协调"]
        RD[("Redis<br/>房间归属 / 节点注册")]
        BIZ["biz 控制面<br/>签 15min JWT"]
    end
    U["用户"] --> DNS
    DNS --> LB
    LB --> L1
    LB --> L2
    LB --> L3
    L1 --> RD
    L2 --> RD
    L3 --> RD
    BIZ -->|"创建房间 / 选区域"| L1
    U -->|"媒体 UDP"| L1
    U -.->|"P2P 失败"| T1
    U -.-> T2
    U -.-> T3
```

### 3.1 LiveKit 多节点

| 项 | 做法 |
|---|---|
| 节点协调 | 配置 Redis 后端（LiveKit 官方多节点模式），由 LiveKit 维护房间归属与节点路由 |
| 入口 | LB 需支持 WebSocket 长连接、足够 idle timeout、按区域分流；按官方多节点模式由 LiveKit 路由到房间归属节点。若所选版本不支持跨节点转发，则 LB 需按 `room` 做一致性哈希 |
| 媒体地址 | 每个节点独立 `--node-ip`（公网 IP）；客户端拿到的是节点地址，媒体不经过 LB |
| 端口 | 每节点固定 `7882/udp` + `7881/tcp`；云安全组按节点放行 |
| 扩容 | 加节点 → 注册到 Redis → 新房间按负载/区域分配；存量房间不迁移 |
| 缩容/发布 | 先标记 drain（不再接新房间）→ 等存量房间结束或超时 → 退出 |
| 区域 | 每区域一组节点；biz 创建房间时按参与者地域选区域；跨区域会议选“参与者最多”的区域 |
| 容量 | 按“并发房间数 × 每房间参与者 × 码率”估算带宽；按“转发流数”估算 CPU；留 30% 余量 |

> LiveKit 的多节点是“控制面协调 + 媒体面单节点承载”，不是“一个房间跨多节点转发”。**一场超过单节点容量的大会，仍然需要限制人数或引入级联/混流方案**；当前产品上限 16 视频/30 语音，单节点足够，先做“多房间分散”。

### 3.2 TURN 多节点

| 项 | 做法 |
|---|---|
| 节点 | ≥2 个 coturn，分布在不同可用区/地域；每个节点独立公网 IP |
| 客户端候选 | `/api/turn-credentials` 返回**一组** TURN URL（`turn:ip1:3478`、`turn:ip2:3478`、`turns:...:5349`），让 ICE 自己选 |
| 凭据 | 同一 `static-auth-secret` 轮换；短期 HMAC（username=过期时间:uid） |
| 端口 | 每节点 relay 段独立（如 A: 49160-50159，B: 50160-51159）；安全组同步 |
| 负载 | 按 DNS 轮询/权重分配；客户端优先 UDP，失败退 TCP/TLS |
| 健康 | 每节点 `turnutils_uclient` 或自建探针；分配失败率、带宽、allocation 数 |
| 安全 | 每节点保留 `denied-peer-ip`（回环/元数据/VPC/docker 网段）；`no-multicast-peers`；配额按节点调 |
| 扩容 | 加节点 + 加 DNS 记录；客户端无需改协议 |

**TURN 方案对比**：

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| 自建 coturn 多节点 | 成本低、可控 | 带宽成本、运维、DDoS 风险 | **当前推荐** |
| 云厂商 TURN 服务 | 免运维、全球节点 | 按流量计费、供应商锁定 | 用户分布广时评估 |
| LiveKit 内置 TURN | 与 SFU 同栈 | 只覆盖 LiveKit 场景，1v1 P2P 仍需外部 | 可选补充 |
| 只靠 STUN | 零成本 | 对称 NAT 打不通 | 不可行 |

### 3.3 1v1 与会议的媒体路径

| 场景 | 信令 | 媒体 | 失败升级 |
|---|---|---|---|
| 1v1 | WS `call:*` + Redis 状态机 | P2P（STUN） | TURN relay-only（多节点候选） |
| 多人会议 | WS `conference:*` + LiveKit JWT | SFU 转发（UDP 优先，TCP 兜底） | LiveKit 内建 ICE/TURN（如启用） |
| 会议跨区域 | LB 路由到房间节点 | 媒体直连该节点 | 区域选错则 RTT 高；创建时选区域 |

### 3.4 故障与 drain

```mermaid
sequenceDiagram
    participant O as 编排
    participant L as LiveKit 节点
    participant R as Redis
    participant C as 客户端
    O->>L: SIGTERM / drain 标记
    L->>R: 标记 draining（不再分配新房间）
    L->>C: 存量房间继续服务
    C->>L: 媒体流持续
    O->>L: 等待房间结束或超时
    L->>C: 超时后关闭，客户端收到断开
    C->>O: 重连到新节点/重建房间
    L->>R: 注销节点
```

- **不要**在 drain 时立刻杀掉媒体进程；LiveKit 需要时间让客户端重连/结束。
- 客户端要能处理“会议节点切换”：收到断开后重新调用 `/conference/join` 拿新节点 JWT。
- 节点崩溃（非优雅）：客户端媒体中断，重连后由 biz 重新分配房间；房间状态丢失，需重新加入。

### 3.5 安全

| 风险 | 控制 |
|---|---|
| 未授权入会 | biz 签 15min JWT，带 room/identity/grant；LiveKit 校验 |
| TURN 被滥用 | 短期 HMAC；`user-quota`/`total-quota`；`denied-peer-ip` 防 SSRF |
| 密钥泄露 | `LIVEKIT_API_SECRET`/`TURN_SECRET` 进密钥管理；定期轮换 |
| 信令劫持 | nginx TLS + WSS；HSTS |
| 媒体窃听 | WebRTC DTLS-SRTP 默认加密；不落地明文 |
| DDoS | 云高防/LB；UDP 端口限速；TURN 配额 |

---

## 4. 容量模型

```
单 SFU 可承载房间数 ≈ min(
  CPU 核数 ÷ 每房间转发成本,
  带宽 ÷ (参与者数 × 平均码率),
  内存 ÷ 每房间状态
)
```

| 参数 | 建议 |
|---|---|
| 视频码率 | 500kbps–1.5Mbps（simulcast 分层） |
| 音频码率 | 32–64kbps |
| 单节点带宽 | 按云实例带宽的 60% 规划 |
| 单节点房间数 | 压测确定，留 30% 余量 |
| TURN relay | 每个 allocation 按 1–2Mbps 估算；端口数与带宽同时约束 |

> 不要把“16 人视频会议”直接乘以“100 场”做容量规划；每场会议的实际码率、订阅关系（是否全员订阅）、simulcast 层数都会影响。**用真实客户端压测**，不要用公式代替。

---

## 5. 实施步骤与验收

| 步 | 动作 | 前置 | 验收 |
|---|---|---|---|
| 1 | 加节点健康/房间数/带宽指标 | 12 | 每节点可观测 |
| 2 | LiveKit 接 Redis，多节点注册 | 06 | 新房间可分配到不同节点 |
| 3 | LB 支持 WS + 区域分流 | 01 | 信令可落到任意节点 |
| 4 | 节点 drain 流程 | 2 | 发布不中断存量会议 |
| 5 | coturn 多节点 + 多 TURN URL | 01 | 单节点故障，P2P 失败用户仍可中继 |
| 6 | 区域选择（biz 创建房间时） | 2/3 | 跨区域会议 RTT 下降 |
| 7 | 监控告警：丢包/ jitter / 分配失败 | 1 | 5 分钟内发现异常 |

### 5.1 验收口径

- 单节点故障：存量会议中断可感知，但新会议 1 分钟内恢复；无数据错乱。
- drain 发布：存量会议不中断；新会议落到其它节点。
- TURN：单节点故障，客户端在 5s 内切换到另一 TURN 候选。
- 容量：单节点达到规划房间数的 70% 时告警；80% 时停止分配新房间。

---

## 6. 证据索引

| 事实 | 位置 |
|---|---|
| LiveKit 单容器与端口 | `docker/docker-compose.prod.yml:186-209` |
| node-ip / udp-port | `docker/docker-compose.prod.yml:195-205` |
| nginx 反代 LiveKit | `docker/nginx/conf.d/default.conf:85-103` |
| 15min JWT | `biz/internal/service/livekit.go:18,50-72` |
| 会议人数上限 | `biz/internal/service/conference.go:24-39` |
| coturn host 网络与证书 | `docker/docker-compose.prod.yml:219-234` |
| relay 端口段 | `docker/coturn/turnserver.conf:21-25` |
| 短期 HMAC 与 realm | `turnserver.conf:15-19` |
| TURN 配额 | `turnserver.conf:51-56` |
| 安全禁止段 | `turnserver.conf:33-49` |

> 未验证项：LiveKit 多节点在所选版本的具体配置项（Redis 地址/密码/DB）需按官方文档确认；本文只给架构与流程，不假设具体 flag 名称。单节点容量数字需用真实客户端压测，本文不给未实测的硬指标。
