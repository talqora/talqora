# 15 · 路线 C：多人会议 LiveKit SFU 的原子流程与连接数瓶颈

> 本章版本：以仓库代码为准（`biz/internal/realtime/conferenceRelay.go`、`biz/internal/service/conference.go`、`biz/internal/service/livekit.go`、`web/src/hooks/useConference.ts`、`web/src/utils/conferenceMedia.ts`），服务端 `livekit/livekit-server:v1.13.11`、客户端 `livekit-client@2.25.0`。
> 本章目标：读完能回答 ① 一次群聊会议从发起到房间销毁，逐步发生了什么；② 这条路线服务器要维护多少连接、轨道、流与带宽，具体上限是多少；③ 按什么顺序优化，代价是什么。
> 本章定位：三条音视频路线系列的第 3 篇。1v1 直连见 [13 篇](./13-路线A-1v1-P2P直连-原子流程与连接数瓶颈.md)，打洞失败的中继见 [14 篇](./14-路线B-coturn中继-原子流程与连接数瓶颈.md)，编解码参数见 [12 篇](./12-编解码与性能参数-现状量化及优化空间.md)，容量总公式见 [10 篇](./10-服务器转发能力上限与优化.md)。
>
> 读前提示：不确定 `SFU`、`participant`、`PeerConnection`、`轨道`、`JWT` 指什么？先看 [00.1 术语速查表](./00.1-术语速查表-从零读懂本系列.md)，遇到不认识的词随时回查。

多人会议与前两条路线最大的区别是：**业务后端只发一张门票，客户端拿票自己去连 SFU，SDP/ICE/媒体都不经过 gateway 与 biz**。每个参与者最多与 SFU 建两条 PeerConnection（一条收、一条发），媒体包全部打进 `UDP 7882` 这一个复用端口；服务器按每个订阅者的带宽与画质偏好转发合适的一层。于是「连接数」在这条路线里不再等于端口数，而是 **WSS 信令连接数 × 2 条 PeerConnection + 轨道/订阅流数**，瓶颈转移到出向带宽、轨道上限与单节点容量。

---

## 0. 先列全：这条路线覆盖的环节

| # | 环节 | 主线 / 分支 / 异常 | 展开位置 |
|---|---|---|---|
| ① | 发起会议：群成员、互斥、单群单会议 | 主线 + 异常 | §4.1 |
| ② | 加入会议：容量裁决、Lua 原子、epoch | 主线 + 异常 | §4.2 |
| ③ | 签发 15 分钟 JWT 并下发 url/token | 主线 | §4.3 |
| ④ | 建 LiveKit 信令 WS、校验令牌、查房间路由 | 主线 + 异常 | §4.4 |
| ⑤ | 两条 PeerConnection、offer/answer/trickle | 主线 + 异常 | §4.5 |
| ⑥ | 发布轨道、订阅选层、dynacast | 主线 + 分支 | §4.6 |
| ⑦ | 令牌刷新、断线重连、离开与房间销毁 | 主线 + 异常 | §4.7 |
| ⑧ | 缓存与两个真相源 | 缓存 | §5 |
| ⑨ | 连接数瓶颈与优化 | 分析 | §6、§7 |

**未展开声明**：LiveKit 转发器源码实现、RTP 头改写细节、Protobuf 消息字段全集；协议级说明见 [技术细节/LiveKit/02 篇](../../技术细节/LiveKit/02-核心业务逻辑-入会到离会.md)。

---

## 1. 参与角色与职责

| 角色 | 干什么 | 不干什么 |
|---|---|---|
| 浏览器 | `conf:*` 事件、`Room.connect`、发布/订阅、UI 渲染 | 不签发令牌 |
| gateway + biz | 群成员/容量/互斥裁决、Redis 房间状态、事件扇出、签 JWT | 不接触 SDP、ICE、RTP |
| Redis | `conf:room` / `conf:conv` / `conf:user`，Lua 原子、epoch | 不存媒体 |
| LiveKit 信令（`7880`） | 验 JWT、Room/Participant、JoinResponse、offer/answer、订阅指令、令牌刷新 | 不认识群成员与主持人 |
| LiveKit 媒体（`7882/udp`、`7881/tcp`） | ICE/DTLS/SRTP、按订阅选层转发、活跃说话者、连接质量 | 不解码不混流 |

---

## 2. 全景流程图（主流程 / 分支 / 异常 / 缓存）

```mermaid
flowchart TD
    START["用户点击发起或加入会议"] --> EVT["业务 WS 发 conf start 或 join"]
    EVT --> GW["gateway 注入 userId 与 deviceId"]
    GW --> CHECK{"群成员 互斥 容量通过?"}
    CHECK -->|"否"| ERR1["conf error 或 exists 转加入"]
    CHECK -->|"是"| LUA["Redis Lua 原子建房或加入"]
    LUA --> TOKEN["biz 签发 15 分钟 HS256 JWT"]
    TOKEN --> DOWN["conf joined 下发 url 与 token"]
    DOWN --> CONNECT["SDK Room connect 建 wss 信令"]
    CONNECT --> VERIFY{"LiveKit 验签通过?"}
    VERIFY -->|"否 401"| REJECT["拒绝并提示重新入会"]
    VERIFY -->|"是"| ROUTE["查 Redis 房间路由缓存"]
    ROUTE --> JOINRESP["JoinResponse 含房间与其他参与者"]
    JOINRESP --> SUBPC["建订阅 PeerConnection"]
    SUBPC --> ICE["offer answer 与 trickle ICE"]
    ICE --> MEDIAOK{"ICE 与 UDP 连通?"}
    MEDIAOK -->|"否"| BLACK["加入成功但黑屏"]
    MEDIAOK -->|"是"| PUB["AddTrackRequest 与发布 PC"]
    PUB --> SEL["SFU 按订阅者选层转发"]
    SEL --> QOE{"弱网或不可见?"}
    QOE -->|"弱网"| LOWER["降到低码率层"]
    QOE -->|"不可见"| PAUSE["暂停轨道下行"]
    QOE -->|"正常"| FWD["继续当前层"]
    LOWER --> SEL
    PAUSE --> SEL
    FWD --> LIFE{"断线或离开?"}
    LIFE -->|"断线"| RECON["带刷新令牌重连"]
    RECON --> VERIFY
    LIFE -->|"离开"| CLEAN["清理轨道并广播 peer left"]
    CLEAN --> EMPTY{"房间已空且超时?"}
    EMPTY -->|"是"| DESTROY["销毁 Room"]
    DESTROY --> HOOK["Webhook 或超时回收对账"]
    SEL -.->|"无人订阅的层"| DYN["dynacast 暂停发布层"]
    TOKEN -.->|"连接存活期间"| REFRESH["信令推送 refreshToken"]
```

图中缓存/状态通道：Redis 房间路由（多节点时）、SFU 选层决策、令牌滚动刷新；异常分支覆盖 401、容量拒绝、ICE 失败黑屏、断线重连、Webhook 丢失。

---

## 3. 时序图：从 conf 到媒体

```mermaid
sequenceDiagram
    autonumber
    participant U as 浏览器
    participant G as gateway WS
    participant B as biz 与 Redis
    participant S as LiveKit 信令
    participant M as LiveKit 媒体 SFU
    participant P as 其他参会者
    U->>G: conf start 或 join
    G->>B: 上行帧与身份
    B->>B: 群成员 互斥 容量校验
    B->>B: Lua 原子写房间并 epoch 加一
    B->>B: 签发 HS256 15 分钟 JWT
    B-->>U: conf joined 带 livekitUrl 与 token
    U->>S: wss /livekit/rtc 带 token
    S-->>U: JoinResponse 与订阅 offer
    U-->>S: answer 与 trickle ICE
    U->>S: AddTrackRequest 声明发布轨道
    U->>M: 发布 PC 送 simulcast 多层
    M-->>P: 按层转发给其他订阅者
    M-->>U: 转发其他参与者的轨道
    Note over U,M: SDP ICE 与媒体都不经 gateway 与 biz
    S-->>U: 会话中推送 refreshToken
    U->>G: conf leave 或 end
    B-->>P: 广播 peer left 或 ended
```

---

## 4. 原子步骤（输入 → 动作 → 输出）

### 4.1 阶段 A：发起会议（控制面）

| # | 输入 | 动作 | 输出 | 证据 |
|---|---|---|---|---|
| 1 | `conversationId=group_8801`、`mediaType=video` | `wsClient.send('conf:start')` | 上行帧 | `useConference.ts:346` |
| 2 | 上行帧 | gateway 注入 `userId/deviceId`；`handleUplink.go` 按 `conf:` 前缀分派 | 带身份的帧 | `handleUplink.go:41-49` |
| 3 | `conf:start` | 校验 `group_` 前缀、`mediaType` 合法、`IsConversationMember` | `conf:error` 或继续 | `conferenceRelay.go:230-253` |
| 4 | 用户 | `GetUserCall` 查 1v1 忙线、`UserInActiveConference` 查会议互斥 | `call:error` / 继续 | `conferenceRelay.go:254-260`、`conference.go:128-137` |
| 5 | 会话 | `CreateConference`：`SETNX conf:conv:<conv>` 保证单群单会议；`TxPipeline` 写 `conf:room` + `conf:user` | 新房或 `conf:exists` | `conference.go:161-192`、`conferenceRelay.go:264-274` |
| 6 | 新房 | `persistConferenceRecord` 落一条群消息；`broadcastConfRoomState` 广播「会议进行中」胶囊（**不主动振铃**） | 群内可见 | `conferenceRelay.go:280-283` |

### 4.2 阶段 B：加入会议

| # | 输入 | 动作 | 输出 | 证据 |
|---|---|---|---|---|
| 7 | `roomId` | `conf:join` → 回读房间，`status == active` 校验 | `conf:error` 或继续 | `conferenceRelay.go:287-303` |
| 8 | 用户 | 群成员校验；若已在**其它**活跃会议则拒绝（同房间重复 join 幂等） | 通过或拒绝 | `conferenceRelay.go:304-316` |
| 9 | 参与者 | `JoinConference` 跑 `confJoinLua`：容量校验（视频 16 / 语音 30）、追加或更新参与者、`epoch+1` | 房间快照或 `full` | `conference.go:194-246`、`conferenceRelay.go:319-328` |
| 10 | 快照 | `pushToParticipants` 广播 `conf:peer-joined`；`broadcastConfRoomState` 刷新胶囊 | 成员列表更新 | `conferenceRelay.go:333-340` |

### 4.3 阶段 C：令牌与下发

| # | 输入 | 动作 | 输出 | 证据 |
|---|---|---|---|---|
| 11 | `userId`、`roomId` | `IssueLiveKitToken`：HS256，`iss=APIKey`、`sub=userId`、`nbf=now-10s`、`exp=now+15min` | JWT | `livekit.go:18,50-72` |
| 12 | JWT | `video` grants 显式写 `roomJoin/room/canPublish/canSubscribe/canPublishData` | 最小授权 | `livekit.go:63-69` |
| 13 | 快照 + 令牌 | `confPayloadWithMedia` 加 `livekitUrl`（`wss://<host>/livekit`）与 `token` | `conf:joined` / `conf:started` | `conferenceRelay.go:89-99,276,329-341` |
| 14 | `url/token` | 前端 `enterRoom` 校验二者存在，缺失则补发 `conf:leave` 并结束态 | 进入连接或报错 | `useConference.ts:141-172` |

### 4.4 阶段 D：LiveKit 信令

| # | 输入 | 动作 | 输出 | 证据 |
|---|---|---|---|---|
| 15 | `url/token` | `engine.connect()` → `new Room({adaptiveStream:false, dynacast:true, simulcast...})` → `room.connect(url, token)` | `wss /livekit/rtc` | `conferenceMedia.ts:98-132` |
| 16 | token | 服务端验签、`nbf/exp`、`video.roomJoin` 与 `video.room`；`LIVEKIT_KEYS` 与 biz 同密钥 | 通过或 401 | `livekit.go:32-34`、`compose:194` |
| 17 | 房间 | 单节点本地建房；多节点查 Redis 房间名册，信令节点作 bridge 代理消息 | 托管节点 | 官方《分布式多区域》，A |
| 18 | 房间信息 | `JoinResponse`：房间信息、自己的参与者数据、其他参与者 | SDK 初始化 Room 状态 | 官方《客户端协议》，A |

### 4.5 阶段 E：两条 PeerConnection 与媒体

| # | 输入 | 动作 | 输出 | 证据 |
|---|---|---|---|---|
| 19 | — | 服务端发起**订阅者 PC** 并发 offer（`autoSubscribe=true` 时含已有轨道 + 2 个数据通道） | SDP offer | 官方《客户端协议》，A |
| 20 | offer | 客户端与服务端 trickle 交换 ICE 候选，回 answer，ICE 连通 | 订阅通道就绪 | 同上 |
| 21 | 本地麦克风/摄像头 | `setMicrophoneEnabled(true)`、`setCameraEnabled(true, {resolution})`；SDK 发 `AddTrackRequest` | TrackPublication | `conferenceMedia.ts:134-137` |
| 22 | 轨道 | 客户端创建**发布者 PC** 并发 offer，服务端 answer 后开始收流；其他人被订阅到新轨道 | 上行媒体开始 | 官方《客户端协议》，A |
| 23 | 多层流 | 桌面 1080p30 + 360/720/1080 三层；移动 720p24 + 180/360/720；Safari 两档 | simulcast 多层 | `conferenceMedia.ts:43-62,110-114` |
| 24 | 每个订阅者 | SFU 估计下行带宽，按 `setVideoQuality(high/medium/low)` 选层转发；`dynacast` 暂停无人订阅的层 | 每人一份下行 | `conferenceStage.tsx:153-192`、`conferenceMedia.ts:158-174` |
| 25 | 远端轨道 | `TrackSubscribed` → 聚合 `MediaStream` → UI；活跃说话者与连接质量事件透传 | 画面与弱网角标 | `conferenceMedia.ts:118-130,198-223` |

### 4.6 阶段 F：会话中与结束

| # | 输入 | 动作 | 输出 | 证据 |
|---|---|---|---|---|
| 26 | 连接存活 | 服务端经信令滚动推送 `refreshToken`；SDK 内部更新，业务无感 | 令牌不过期 | [会议/01 篇](../会议/01-入会令牌-15分钟限制与续期.md)，B |
| 27 | 非主动断开 | `RoomEvent.Disconnected` → 前端整体结束会议并提示（当前无自动 rejoin） | 结束态 | `useConference.ts:64-71`、`conferenceMedia.ts:262-265` |
| 28 | WS 设备掉线 | `HandleConferenceDisconnect` **直接按设备摘除参与者**（多人在场不设 grace） | `conf:peer-left` | `callRelay.go:232-233`、`conferenceRelay.go:480-504` |
| 29 | `conf:leave` / `conf:end` | `confLeaveLua` 移除参与者，空房间回收 3 个 Redis 键；广播 `peer-left` / `ended` | 业务房间结束 | `conference.go:248-311`、`conferenceRelay.go:344-400` |
| 30 | 最后一人离开 | LiveKit 侧 empty timeout 到期或 `room.close()` 销毁 Room，发 `room_finished`（**当前 Webhook 未接**） | 媒体房间销毁 | 官方《Webhook 与事件》，A；[会议/02 篇](../会议/02-房间状态一致性-控制面与SFU对账.md)，B |

---

## 5. 状态与缓存（两个真相源）

| 状态 / 缓存 | 位置 | 生命周期 | 陈旧后果 |
|---|---|---|---|
| `conf:room:<roomId>` / `conf:conv` / `conf:user` | Redis | 4h，Lua `epoch+1` | 幽灵成员、无法结束会议 |
| LiveKit Room / Participant / Track | SFU 内存 | 随连接建立销毁 | 与 Redis 名单分叉 |
| JWT | 客户端 SDK | 15min，连接存活时滚动刷新 | 长断网重连被拒 |
| TrackPublication | SDK 本地 | 轨道发布/取消 | UI 显示有人但没画面 |
| `remoteVideoPubs` / `qualityPrefs` | `ConferenceEngine` | 聚焦/选层期间 | 退订后无法恢复 |
| 房间路由名册 | Redis（多节点） | 节点周期上报 | 客户端被导到错误节点 |
| Webhook 对账 | 当前未接 | — | 靠 leave 帧、断连清理、TTL 收敛 |

> ★ 关键理解点：控制面（Redis 名单）与媒体面（LiveKit Room）是**两个真相源**；`conf:joined` 只代表「业务允许你进」，不代表「媒体已连通」。Webhook `participant_joined` 才是媒体连接建立后的信号，但项目当前没接（[会议/02 篇](../会议/02-房间状态一致性-控制面与SFU对账.md)）。

---

## 6. 连接数瓶颈分析（图后的文字分析）

### 6.1 每个与会者要建多少连接

| 连接 | 数量 | 说明 |
|---|---|---|
| 业务 WebSocket `/ws` | 每设备 1 条（**共享**，与房间无关） | 传 `conf:*` 事件 |
| LiveKit 信令 WSS | 每人 1 条 → `wss /livekit/rtc` | 传 Protobuf `SignalRequest/Response` |
| PeerConnection | 每人**最多 2 条**：subscriber 常开、publisher 按需建 | 官方《客户端协议》，A |
| DTLS 会话 | 每 PC 1 次握手 | 生成 SRTP 密钥 |
| UDP 端口 | 所有人的媒体**复用 1 个 `7882`**（ufrag mux），`7881/tcp` 兜底 | 端口数不是会话上限（[11 篇](./11-端口复用与连接数上限-四元组与UDP-Mux.md)） |
| 发布轨道 | 每人 2 条（音频 + 视频；视频含 2–3 个 simulcast 层） | — |
| 订阅轨道 | 每人 `2×s` 条（s = 订阅人数） | 当前 16 人仍全量订阅 |

N 人房间的合计：

```text
WSS 连接数      = N
PeerConnection  = 2N
SFU 入向流      = N（每人 1 份发布，多层 simulcast 计 1 路逻辑流）
SFU 出向流      = N × s
track 数量级    ≈ N × (2 + 2s)      （发布 2 条 + 订阅 2s 条，口径待复核）
服务器出向带宽  = N × s × b
```

### 6.2 当前配置下的具体上限

| 约束 | 数值 | 来源 / 级别 |
|---|---|---|
| 业务容量 | 视频 16 / 语音 30 人 | `conference.go:37-38`，B |
| 单房间 | 自托管必须落在**单个节点** | 官方《LiveKit SFU》，A |
| 16 人连接数 | 16 条 WSS + 最多 32 条 PC | 公式，B |
| 16 人出向（全订阅 360p） | `16×15×0.45 ≈ 108 Mbps/房间` | [12 篇](./12-编解码与性能参数-现状量化及优化空间.md) §2.3，C |
| 16 人出向（s=6、0.4 Mbps） | `16×6×0.4 = 38.4 Mbps/房间` | [SFU 选型决策](../会议/SFU选型决策-为什么是LiveKit.md) §6.2，C |
| 16 人出向（lastN=4 估算） | ≈14.9 Mbps/房间 | [12 篇](./12-编解码与性能参数-现状量化及优化空间.md) §3，C |
| 轨道上限 | 官方注释「每 CPU 400 条 in & out，最多 8000」；4 vCPU ≈1600（口径待复核） | `config-sample.yaml`，A/C |
| 节点带宽上限 | 默认 `1 GB/s`（略低于 10 Gbps） | 同上，A |
| 节点选择器 | 默认 `any` + `random`，`sysload_limit=0.9`（项目无配置文件） | `config.go` `DefaultConfig`，A |
| Redis 房间名册 | 每个房间 3 个键，TTL 4h | `conference.go:26,70-74`，B |

**瓶颈排序**：**出向带宽第一**（100 Mbps 网卡下一个 16 人全订阅 360p 房间就打满）→ **轨道数 / CPU**（每 CPU 400 条）→ **FD / conntrack / softirq** → **单房间单节点**（加节点只增房间数，不增单房间人数）。端口数因 UDP mux 不参与排序。

### 6.3 多房间扩展与另两条路线的对比

多房间时连接数按「房间数 × 每房间 N 人」线性叠加，Redis 名册条目数 = 房间数；`node_selector` 决定新房间落哪个节点。因此扩展单位是**房间**，不是参与者（[10 篇](./10-服务器转发能力上限与优化.md) §5.3）。

| 维度 | [13 P2P](./13-路线A-1v1-P2P直连-原子流程与连接数瓶颈.md) | [14 TURN](./14-路线B-coturn中继-原子流程与连接数瓶颈.md) | 本篇 SFU |
|---|---|---|---|
| 服务器媒体连接 | 0 | `2×C×r` allocation | `N` 入向 + `N×s` 出向流 |
| 每会话端口 | 无 | 1 个 relay 端口 | 无（单端口 mux） |
| 会话语义 | Redis 通话态 | allocation/permission | Room/Participant/Track |
| 扩展单位 | 客户端 | coturn 实例 | 房间 / 节点 |
| 主瓶颈 | P2P 成功率 `r` | 带宽 → 配额 | 出向带宽 → 轨道数 |

---

## 7. 具体优化方案

| 优先级 | 动作 | 量化收益 | 代价 / 选错会怎样 |
|---|---|---|---|
| P0 | 接 Webhook 对账 + 令牌重签通道 | 消除幽灵成员与长断网重连失败；让连接数统计可信 | 需幂等消费 + 超时回收；Webhook 不保证送达 |
| P0 | QoE 上报与 Prometheus（`prometheus.port: 6789`） | 才能测出 `s`、轨道数、出向 Mbps、freeze | 当前只有 `ConnectionQualityChanged` 角标，无服务端聚合 |
| P1 | lastN / 活跃发言者订阅（当前 16 人全量订阅） | 108 Mbps → 约 15 Mbps（约 7 倍）；9 人 108 → 17.6 Mbps | 需维护活跃列表与切换平滑；`ActiveSpeakersChanged` 目前只做 UI 高亮 |
| P1 | 按 tile 精确选层或恢复 `adaptiveStream`（改 `track.attach()`） | 消除按人数近似的过配 | 要改渲染链路（当前 `srcObject`），需去抖 |
| P1 | 音频预设 `music(48k)` → `speech(24k)` | 16 人房间音频出向约 11.5 → 5.8 Mbps（C） | 音乐/共享音频场景音质下降，可按媒体类型切换 |
| P1 | 弱网自动降档 / 语音模式 | 单用户下行从 Mbps 级降到 24–48 kbps | 需 QoE 阈值与 UI 提示 |
| P2 | 多节点 + Redis + `node_selector: sysload/regionaware` + draining | 房间数水平扩展、故障域隔离、滚动更新不掉会 | 单房间仍落单节点；需 Redis 高可用与足够 grace period |
| P2 | `udp_port` 配 ≥ vCPU（如 `7882-7885`）、`batch_io: 128/2ms`、host networking | 多核并行收包、降低系统调用 CPU | 加端口提升性能而非会话数；防火墙需同步放行 |
| P2 | 启用内置 TURN / TURN-TLS 443 | 覆盖企业防火墙只放行 443 的网络 | 又引入一套 relay 端口池与每用户 12 allocation 上限 |
| P2 | 超大房间改「舞台 + 观众 + CDN」 | 突破单房间单节点限制 | 延迟上升到秒级，属于直播产品线 |
| P2 | 业务准入：保持 16/30 硬限，接近水位时拒新房或提示语音模式 | 避免所有房间一起劣化 | 产品体验取舍 |

**验证顺序**：先接 Webhook + QoE → 在 1/3/5/10 个房间、4/9/16 人、全订阅 vs lastN 的矩阵上跑压测 → 找「CPU 70% / 出向 70% / 卡顿率 5%」中最先到顶的线（[会议/07 篇](../会议/07-容量与成本-SFU带宽与多节点.md):62）→ 再调端口/节点/选层参数。

---

## 8. ★ 关键理解点与自检

- **核心机制**：业务 WS 只发令牌，LiveKit 自有信令与两条 PeerConnection 完成协商，媒体按订阅者选层转发；服务器连接数按 `2N` 条 PC 与 `N×s` 条流计，与端口数无关。
- **反向理解**：`conf:joined` 成功不等于有画面；`wss` 101 不等于 UDP 7882 通；加节点不能扩大单房间人数；`dynacast` 只在某层无人订阅时省上行，不能替代订阅裁剪。
- **边界**：两个真相源无 Webhook 对账、令牌长断网需重签、单房间单节点、官方轨道上限口径待复核、`adaptiveStream` 因渲染方式被关闭。
- **对比性理解**：TURN 按会话占端口，SFU 按会话建 PC 但共用端口；P2P 服务器零媒体连接，SFU 服务器 `N×s` 份出向——三者连接数模型完全不同，优化杠杆也不同。

**自检**：① 一个 16 人房间服务器要维护多少 WSS、PC、流？② 为什么端口数不是这条路线瓶颈？③ 108 Mbps / 38.4 Mbps / 15 Mbps 分别对应什么订阅策略？④ 加节点为什么不能解决 500 人房间？⑤ 两个真相源在什么情况下会分叉、靠什么收敛？

**通关标准**：能复述 30 个原子步骤，能写出 `出向 = N×s×b` 与 `PC = 2N`，并能按收益排序给出优化方案。

---

## 9. 参考与引用

| 类别 | 来源 |
|---|---|
| LiveKit 官方（A） | 《客户端协议》（两条 PeerConnection、JoinResponse、trickle、SignalRequest/Response）、《LiveKit SFU》（不解码转发、单房间单节点）、《分布式多区域》（Redis 名册、signaling bridge、draining）、《Webhook 与事件》（`participant_joined` 在媒体连接后）、`config-sample.yaml` / `config.go`（`limit.num_tracks`、`bytes_per_sec`、`node_selector`、内置 TURN） |
| 仓库事实（B） | `biz/internal/realtime/conferenceRelay.go`、`biz/internal/service/conference.go`、`biz/internal/service/livekit.go`、`web/src/hooks/useConference.ts`、`web/src/utils/conferenceMedia.ts`、`conferenceStage.tsx`、`docker/docker-compose.prod.yml:186-203`、`docker/nginx/conf.d/default.conf:85-103` |
| 项目文档 | [09 篇](./09-音视频模块边界与协作全景.md)、[10 篇](./10-服务器转发能力上限与优化.md)、[11 篇](./11-端口复用与连接数上限-四元组与UDP-Mux.md)、[12 篇](./12-编解码与性能参数-现状量化及优化空间.md)、[技术细节/LiveKit/02 篇](../../技术细节/LiveKit/02-核心业务逻辑-入会到离会.md)、[会议/01 入会令牌](../会议/01-入会令牌-15分钟限制与续期.md)、[会议/02 状态对账](../会议/02-房间状态一致性-控制面与SFU对账.md)、[会议/07 容量与成本](../会议/07-容量与成本-SFU带宽与多节点.md)、[SFU 选型决策](../会议/SFU选型决策-为什么是LiveKit.md) |

> 证据分级沿用 [00 总览](./00-总览-调研结论与演进路线.md)：A = 标准/官方文档，B = 仓库事实，C = 估算。所有带宽与轨道数字上线前需压测复核。
