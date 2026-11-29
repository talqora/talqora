# 音视频模块 · SFU 选型决策：为什么是 LiveKit

> **决策状态**：已采纳并落地（2026-11-29）
>
> **决策**：群聊/会议类多人实时音视频的媒体面采用 **自托管 LiveKit（SFU）**；业务侧只保留控制面（房间、参与者、邀请、权限、令牌签发），不接触 SDP/ICE/媒体包。
>
> **适用范围**：3 人以上的多人会议、群聊音视频。1v1 通话继续 P2P + TURN（见 [NAT 穿透与自建 TURN 方案](../音视频通话-NAT穿透与自建TURN方案.md)），直播分发继续 CDN（见 [架构/03](../架构/03-标杆剖析-直播产品的协议栈与分发架构.md)）。
>
> 证据分级沿用 [架构/00](../架构/00-总览-调研结论与演进路线.md)：**A**=官方文档/标准/官方博客，**B**=可核验源码/第三方拆解，**C**=估算/厂商口径。

---

## 0. 一页结论

**为什么是 LiveKit：**

1. **与现有技术栈同构**：LiveKit 服务端是 Go + Pion（纯 Go WebRTC 栈），和 biz/gateway 同语言，排障与部署不引入 Node/C++ 侧车（A）。
2. **它已经是"产品"，不是"积木"**：房间/参与者/订阅/令牌/TURN/多节点/录制/Webhook/SDK 全部开箱可用，我们只需要写"业务房间 ⇄ 媒体房间"的映射与令牌（A）。
3. **Web 端能力强**：simulcast + SVC、`adaptiveStream` / `dynacast`、按订阅选层、活跃说话者、连接质量事件，浏览器直接可用（A）。
4. **可自托管、数据主权**：Apache-2.0，媒体与信令都在自己机房；不把会议录音/画面交给第三方（A）。
5. **规模化路径清晰**：单节点起步，多节点用 Redis 做房间路由（当前一个房间落一个节点），未来可分区/级联，不需要重写业务控制面（A）。
6. **可验证**：本地 Docker 一条命令起 SFU，Playwright 多上下文能真实跑通"发起→邀请→三人画面→静音→离开→结束"，这是选型时最硬的门槛（B，我们自己实测）。

**为什么不是别人：** mediasoup 是库不是服务（要自己搭房间/鉴权/TURN/录制，且没有 Go 绑定）；Janus/Jitsi 是 C/Java 重栈、控制面陌生；SRS 是直播服务器不是会议 SFU；云 RTC 数据与成本不可控。详见 §3。

**代价（明确接受）：** SFU 出向带宽随订阅增长；单房间受单节点容量约束；录制要额外部署 Egress；令牌需要短期刷新机制。见 §6 风险登记。

---

## 1. 需求与约束

| 维度 | 现状/约束 | 对选型的影响 |
|---|---|---|
| 业务控制面 | 已有 biz（Go）+ gateway（WS）+ Redis/PG；1v1 通话状态机已稳定 | SFU 必须能"被业务系统驱动"，而不是自带一套用户/房间体系 |
| 客户端 | Web 为主（React），后续 iOS；浏览器只能走标准 WebRTC | 必须支持标准 WebRTC + 浏览器 SDK；私有协议方案直接出局 |
| 部署 | 单台 4C15G 轻量服务器起步，Docker Compose；国内网络 | 必须能单机跑、docker 化、镜像可拉取；全球专网方案不现实 |
| 团队 | Go 为主，无专职 C++/Node 媒体团队 | 不能选"需要自研/深度改造媒体内核"的方案 |
| 规模目标 | 单房间视频 16 人 / 语音 30 人；单区域多房间 | 单节点 SFU 足够；要留多节点/分区演进路径 |
| 合规/数据 | 会议媒体与录制应留在自己机房 | 云 RTC 只作为兜底备选，不作为主方案 |
| 交付节奏 | 需要快速上线并可端到端验证 | 选"完整产品"而非"媒体库"；本地可起、可自动化测试 |

> 关键取舍：**我们要的是"多人会议能力"，不是"SFU 内核"。** 自研/半自研 SFU 的工程量（切层包重写、每接收端拥塞控制、ICE/DTLS/SRTP）与团队规模不匹配，且不会形成产品差异化。

---

## 2. 候选与评估

### 2.1 候选清单

| 候选 | 形态 | 技术栈 | 许可 | 备注 |
|---|---|---|---|---|
| **LiveKit** | 独立 SFU 服务 + SDK | Go + Pion | Apache-2.0 | 房间/令牌/TURN/多节点/Egress/Webhook 完整 |
| mediasoup | **库**（Node 模块 / Rust crate） | JS 控制层 + C++ worker | ISC | 需要自己写信令、房间、鉴权、TURN、录制 |
| Janus | 插件化 SFU 网关 | C | GPLv3 | 插件生态老，运维/排障门槛高 |
| Jitsi（JVB + Jicofo + Prosody） | 完整会议栈 | Java + XMPP | Apache-2.0 | 组件多、控制面是 XMPP，嵌入现有 biz 成本高 |
| SRS | 直播/转推服务器 | C++ | MIT（部分） | 强在 RTMP/FLV/HLS，房间/分层订阅不是强项 |
| Agora / TRTC 等云 RTC | 托管服务 | 私有协议 + 全球网 | 商业 | 质量上限高，但数据出机房、按分钟计费、SDK 绑定 |

### 2.2 评分（权重按我们的约束设定）

| 维度（权重） | LiveKit | mediasoup | Janus | Jitsi | SRS | 云 RTC |
|---|---|---|---|---|---|---|
| Go 技术栈/控制面契合（20%） | 5 | 2 | 1 | 2 | 3 | 1 |
| Web 端能力：分层/自适应订阅（20%） | 5 | 4 | 3 | 4 | 2 | 5 |
| 自托管与数据主权（15%） | 5 | 5 | 5 | 5 | 5 | 1 |
| 运维复杂度（15%，越高越省心） | 4 | 3 | 2 | 2 | 5 | 5 |
| 功能完整度：TURN/录制/多节点/SDK（15%） | 5 | 2 | 3 | 4 | 2 | 5 |
| 生态与文档（10%） | 5 | 4 | 3 | 4 | 4 | 4 |
| 成本（5%） | 5 | 5 | 5 | 5 | 5 | 2 |
| **加权分** | **4.85** | **3.35** | **2.85** | **3.50** | **3.45** | **3.35** |

> 评分为工程判断（C），不是 benchmark；权重可按团队偏好调整，但结论对权重不敏感：LiveKit 在"Go 栈 + Web 能力 + 功能完整度"三项同时领先。

---

## 3. 为什么是 LiveKit（逐条论证）

### 3.1 架构契合：控制面归我们，媒体面归它

LiveKit 的模型是 `Room → Participant → Track`，与我们的业务模型 `MediaRoom → Participant → Track` 同构（B）。我们只需要：

```text
业务房间 roomId  ──(同名)──▶  LiveKit Room
业务 userId      ──(identity)──▶  LiveKit Participant
业务角色/权限    ──(token 的 video grant)──▶  LiveKit 授权
```

- 谁在房间里以 **biz 的 Redis 状态**为准；LiveKit 只负责"媒体上谁在发、谁在收"。
- 入会必须经过 biz：`conf:join` → 群成员校验/容量裁决 → 签发 15 分钟令牌 → 客户端直连 SFU。
- LiveKit 的 API Secret **只在 biz**，绝不下发客户端；客户端只拿到"绑房间、短时效、可发布/可订阅"的 JWT（A）。

### 3.2 分层与弱网：simulcast + adaptiveStream + dynacast

- 发布端默认 simulcast（2026-11-29 起：桌面 360p/720p/1080p，移动 180p/360p/720p）（A）。
- 订阅端 `adaptiveStream` 按元素可见性与尺寸自动选层；`dynacast` 让 SFU 暂停没人看的高层（A）。
- 这正是文档 [02 篇](../架构/02-标杆剖析-会议与通话产品的架构选择.md) 总结的"按接收端选层"：弱网用户降层，不拖累全房间。
- 对比自研 Mesh：上行从 `(N-1)×码率` 降为 `1×码率`；对比 MCU：服务端不解码，CPU 成本低一个量级。

### 3.3 运维与规模化：单机起步，Redis 多节点演进

- 单节点：一个容器 + 两个端口（7881/TCP、7882/UDP），适合当前 4C15G 单机（A）。
- 多节点：LiveKit 用 Redis 做节点注册与房间路由，**一个房间落在一个节点**；扩容时加节点、房间重新分配（A）。
- 对业务侧透明：`roomId` 不变，客户端重新拿令牌连新节点即可。这与我们"控制面统一、媒体面可插拔"的目标架构一致（见 [06 篇](../架构/06-目标架构-统一控制面与可插拔媒体面.md)）。

### 3.4 配套能力省掉三套自研

| 能力 | LiveKit 提供 | 若自研/用库 |
|---|---|---|
| TURN | 内置 TURN/TLS，与信令共享鉴权（A） | 另起 coturn + 凭据体系（我们 1v1 已有，但会议要独立容量） |
| 录制 | Egress：房间合成 / 轨道录制 / 推流（A） | 自建渲染/合流服务（MCU/Jibri 模式） |
| 多端 SDK | Web / iOS / Android / Flutter / RN（A） | 每个端自己封装信令与重连 |
| Webhook | 房间/参与者事件回调（A） | 自己从媒体层往上打点 |

> 注意：Egress/Ingress 是**独立部署的附加服务**，不是 SFU 进程内置；当前未启用，但路径明确。

### 3.5 工程可验证性（我们的硬指标）

本地 `docker compose up livekit` 即可跑；Playwright 三个独立上下文真实走通全流程，断言包括"远端视频帧 `videoWidth > 0`"（B，本次实测 21/21 通过）。这排除了"文档看起来能用、实际连不上"的风险。

---

## 4. 为什么不选其他

### 4.1 mediasoup

- **形态是库**：Worker/Router/Transport/Producer/Consumer 都要自己拼；房间、鉴权、TURN、录制、重连全是自研（B）。
- **没有 Go 绑定**：要么引入 Node 侧车（多语言运维），要么用 Rust crate（团队成本）。
- **适合谁**：想完全掌控媒体层、有 C++/Node 排障能力、且把"自定义媒体行为"当竞争力的团队。
- **对我们**：媒体层不是差异化，快速稳定上线才是；选它等于把 LiveKit 已解决的问题重做一遍。

### 4.2 Janus

- C 实现、插件模型，能力全但**运维与排障门槛高**；插件间的会话/房间语义不统一（B）。
- GPLv3 对后续分发/合规有额外约束（A）。
- 对我们：没有收益，只有学习成本。

### 4.3 Jitsi

- 完整会议栈（JVB + Jicofo + Prosody/XMPP + Jibri），**控制面是 XMPP**（A）。
- 我们要把"群/角色/邀请"接进去，等于在 XMPP 与 biz 之间再做一层同步；状态双写、故障域更大。
- JVB 本身很强，但整套栈的重量与我们的"轻控制面"目标不符。

### 4.4 SRS

- 强项是直播：RTMP/WHIP 推流、FLV/HLS 分发、DVR；**多发布者/多订阅者的房间与分层选路不是它的主战场**（B）。
- 我们直播规划仍用 SRS（见 [架构/03](../架构/03-标杆剖析-直播产品的协议栈与分发架构.md)），但不用它做会议 SFU。
- 结论：**SRS 做直播，LiveKit 做会议，coturn 做 1v1 兜底**，职责清晰。

### 4.5 Agora / TRTC 等云 RTC

- 质量与覆盖上限最高，但：数据出机房、按分钟计费、SDK/协议绑定、无法自控故障域（C）。
- 适合"先买能力、后自建"或"海外覆盖"场景；我们是自托管优先、成本敏感、需要数据主权。
- 保留为**兜底选项**：若某区域自建质量长期不达标，可在该区域接云 RTC，控制面不变（媒体适配器模式）。

### 4.6 自研 SFU

- Signal 重写 SFU 也只支撑 40 人，且需要专门媒体团队（A）。
- 切层包重写（SSRC/seq/timestamp/VP8 PictureID）、每接收端独立拥塞控制，是数年工程量。
- 明确不做（与 [00 篇](../架构/00-总览-调研结论与演进路线.md) 的"红线"一致）。

---

## 5. 目标架构与调用链

### 5.1 组件与数据流

```mermaid
flowchart TD
    subgraph CLIENT["客户端（Web / iOS）"]
        UI["会议 UI<br/>宫格 / 控制条 / 邀请"]
        LK["LiveKit SDK<br/>发布 / 订阅 / 自适应选层"]
    end

    subgraph CTRL["控制面（biz）"]
        AUTH["群成员 / 角色鉴权"]
        ROOM["会议房间状态机<br/>Redis + Lua"]
        TOKEN["LiveKit 令牌签发<br/>HS256 / 15min / 绑房间"]
        EVT["conf:* 事件扇出<br/>邀请 / 加入 / 离开 / 结束"]
    end

    subgraph MEDIA["媒体面（LiveKit SFU）"]
        SFU["LiveKit 单节点<br/>ICE / DTLS / SRTP<br/>simulcast 转发"]
        TURN["内置 TURN<br/>TCP/TLS 兜底"]
    end

    subgraph DATA["数据层"]
        RD[("Redis<br/>conf:room / conf:conv / conf:user")]
        PG[("PostgreSQL<br/>（后续）会议记录")]
    end

    UI -->|"conf:start / join / leave / end"| EVT
    EVT --> AUTH --> ROOM
    ROOM --> TOKEN
    ROOM <--> RD
    TOKEN -->|"conf:joined: livekitUrl + token"| UI
    UI --> LK
    LK -->|"wss /livekit/rtc"| SFU
    LK <-->|"UDP 7882（媒体）"| SFU
    LK -.->|"UDP 被封"| TURN
    SFU -.->|"房间/参与者事件（Webhook，后续）"| EVT
    ROOM -.->|"异步落库（后续）"| PG

    classDef ctrl fill:#e8f0fe,stroke:#4285f4,color:#111
    classDef media fill:#e6f4ea,stroke:#34a853,color:#111
    classDef infra fill:#fef7e0,stroke:#f9ab00,color:#111
    class AUTH,ROOM,TOKEN,EVT ctrl
    class SFU,TURN media
    class RD,PG infra
```

### 5.2 入会时序（令牌 → 直连 SFU）

```mermaid
sequenceDiagram
    autonumber
    participant C as 客户端
    participant G as gateway(WS)
    participant B as biz 控制面
    participant R as Redis
    participant L as LiveKit SFU
    participant P as 其他参会者

    C->>G: conf:join(roomId, user)
    G->>B: 上行帧（含验签后的 userId/deviceId）
    B->>B: 群成员校验 + 容量裁决
    B->>R: Lua 原子加入房间（epoch+1）
    B->>B: 签发 LiveKit JWT（roomJoin/room/canPublish/canSubscribe）
    B-->>C: conf:joined(participants + livekitUrl + token)
    B-->>P: conf:peer-joined(participants)
    C->>L: wss /rtc（token）
    C->>L: publish(audio, 360p simulcast)
    L-->>P: 订阅通知（按可见性/lastN）
    P->>L: subscribe（自适应选层）
    L-->>P: 媒体流（VP8/Opus）
    Note over C,L: 媒体不经过 biz；biz 只处理控制信令
    C->>G: conf:leave / conf:end
    G->>B: 清理 Redis + 扇出 peer-left/ended
```

### 5.3 与业务状态的关系

| 状态 | 权威来源 | 说明 |
|---|---|---|
| 谁在会议里 | biz Redis `conf:room` | 断连/离开由 biz 清理并广播 |
| 谁在发/收媒体 | LiveKit Room | 媒体层权威；后续用 Webhook 回写业务层对账 |
| 静音/关摄像头 | biz 参与者状态 + LiveKit Track Muted | UI 以 biz 广播为准，媒体以 LiveKit 为准 |
| 主持人/权限 | biz `hostId` + token grants | 结束会议只允许主持人 |

---

## 6. 容量、成本与扩展

### 6.1 控制面容量（当前）

| 项 | 值 | 依据 |
|---|---|---|
| 单房间视频 | 16 人 | 产品上限（4×4 宫格）；控制面硬限制 |
| 单房间语音 | 30 人 | 产品上限 |
| 令牌 TTL | 15 分钟 | 短期最小权限 |
| 房间 TTL | 4 小时 | Redis 兜底回收 |

### 6.2 媒体带宽（估算，C）

设每人发布/订阅档位码率 `b`（1080p ≈ 3.0 Mbps、720p ≈ 1.7 Mbps、360p ≈ 0.45 Mbps），房间人数 `N`，平均订阅 `s` 路：

| 位置 | 公式 | 16 人、s=6 的例子 |
|---|---|---|
| 单客户端上行 | `b_up` | 0.4 Mbps |
| 单客户端下行 | `s × b_up` | 2.4 Mbps |
| SFU 出向 | `N × s × b_up` | ≈ 38 Mbps |
| SFU 入向 | `N × b_up` | ≈ 6.4 Mbps |

- 当前 4C15G 单机、内网带宽充足时，单节点可承载多个 16 人房间；**先按 3–5 个并发 16 人房间做压测基线**，再谈扩容（C，需实测）。
- 与 Mesh 对比：Mesh 下 16 人每人上行 6 Mbps（不可行）；SFU 把上行固定在 0.4 Mbps，把成本转移到服务器出向。

### 6.3 扩容路径

1. **纵向**：加 CPU/带宽，单节点多房间（当前阶段足够）。
2. **横向**：多 LiveKit 节点 + Redis 路由（一个房间一个节点）；biz 记录 `roomId → node` 便于排障。
3. **分区**：按区域/租户分集群；跨区大房间再评估级联。
4. **大房间**：超过 16 人视频时，改为"舞台 + 观众"模式（少量发布者 + CDN 分发），而不是硬扩 SFU。

---

## 7. 生产部署要点

| 项 | 做法 | 原因 |
|---|---|---|
| 镜像 | 固定 `livekit/livekit-server:v1.13.11` | 避免 `latest` 漂移 |
| 信令 | nginx `location /livekit/` → `livekit:7880/` | 浏览器 https 只能连 wss；7880 不对外 |
| 媒体 | 暴露 `TCP:7881` + `UDP:7882` | UDP 主通道，TCP 兜底 |
| ICE | `--node-ip ${LIVEKIT_EXTERNAL_IP}` | 否则候选是容器内网 IP，外网连不上 |
| 密钥 | `LIVEKIT_KEYS` 与 biz 的 `LIVEKIT_API_KEY/SECRET` 一致 | 签发/校验必须同一对 |
| 令牌 | biz 签发，15 分钟，绑 `room` | 最小权限；Secret 不下发 |
| 观测 | 容器日志 + 后续 Prometheus/Webhook | 目前靠日志与 QoE 上报 |

> 端口/密钥/轮换步骤的运维清单见 `secret.md` 第四节。

---

## 8. 风险登记与缓解

| # | 风险 | 影响 | 缓解 | 状态 |
|---|---|---|---|---|
| 1 | 单房间单节点 | 大房间受单机 CPU/带宽限制 | 控制面限制 16/30；大房间改舞台+CDN；后续分区/级联 | 已接受 |
| 2 | 令牌 15 分钟过期 | 超长会议掉线 | 后续加"刷新令牌"接口（biz 重签，客户端重连） | 待办 |
| 3 | 无 Webhook 对账 | 媒体层掉线时业务状态滞后 | 后续接 LiveKit Webhook → biz 清理/对账 | 待办 |
| 4 | UDP 7882 未放行 | 会议无媒体/黑屏 | 安全组 + firewalld 双放行；TCP 7881 兜底；上线后做端口探测 | 已文档化 |
| 5 | LiveKit 版本升级 | 行为/协议变化 | 固定 tag；升级前在 dev 跑 e2e；保留回滚镜像 | 已控制 |
| 6 | 录制/屏幕共享 | 当前不支持 | 录制用 Egress（独立部署）；屏幕共享用 LiveKit track source | 后续 |
| 7 | 密钥泄露 | 可伪造任意房间令牌 | 立即轮换（旧+新并存过渡）；令牌短时效；Secret 仅存 biz/GitHub | 已文档化 |
| 8 | SFU 出向成本 | 大房间带宽费用上升 | 16 人上限 + lastN/自适应订阅；成本按房间分钟计 | 监控中 |

---

## 9. 代码落点

| 文件 | 职责 |
|---|---|
| `biz/internal/service/livekit.go` | 令牌签发（claims、TTL、room grant） |
| `biz/internal/service/conference.go` | Redis 房间状态、Lua 原子加入/离开、容量 |
| `biz/internal/realtime/conferenceRelay.go` | `conf:*` 事件、邀请/加入/离开/结束、令牌下发 |
| `web/src/utils/conferenceMedia.ts` | LiveKit SDK 适配：发布/订阅、MediaStream 聚合、说话者/质量事件 |
| `web/src/hooks/useConference.ts` | 控制面信令状态机 + 媒体编排 |
| `web/src/globalComponents/conferenceModal/` | 多人会议 UI（宫格/邀请/成员/控制条） |
| `docker/docker-compose.dev.yml` / `prod.yml` | LiveKit 服务（dev 无 TLS；prod 固定版本 + node-ip） |
| `docker/nginx/conf.d/default.conf` | `/livekit/` wss 反代 |
| `web/e2e/12-group-conference.mjs` | 三用户端到端验证（真实 SFU 媒体帧） |

---

## 10. 决策复审条件

出现以下任一情况时重新评估（而不是默认继续加机器）：

1. 单房间稳定超过 16 路视频 / 30 路语音，且产品不接受"舞台+观众"模式；
2. 需要跨区域低延迟（多 Region 级联/专网）；
3. 需要服务端录制、转推、SIP 互通成为核心能力；
4. 单位会议分钟成本显著高于云 RTC 报价；
5. LiveKit 许可/社区/版本策略发生不利变化。

---

## 11. 参考

| 来源 | 内容 | 级别 |
|---|---|---|
| LiveKit 官方文档（部署/分布式/令牌/Egress/TURN） | 单房间单节点、Redis 多节点、token grant、内置 TURN | A |
| LiveKit 源码（`livekit/livekit`） | SFU 实现、dynacast、ICE/DTLS | A |
| Pion 项目文档 | 纯 Go WebRTC 栈 | A |
| mediasoup 官方设计文档 | 库形态、Worker/Router/Transport、自建成本 | A |
| Jitsi Handbook | JVB/Jicofo/Prosody/XMPP、Octo | A |
| SRS 文档 | 直播/转推能力边界 | A |
| 本目录 [架构/02](../架构/02-标杆剖析-会议与通话产品的架构选择.md)、[架构/06](../架构/06-目标架构-统一控制面与可插拔媒体面.md) | 业界拓扑结论与目标架构 | — |
| 本项目 e2e（`web/e2e/12-group-conference.mjs`） | 三用户真实 SFU 媒体链路 21/21 | B（实测） |
