# Talqora · 技术与架构

实时 IM、WebRTC 音视频与 AI 助手的一体化系统。项目边界：`talqora` 承载业务层、连接层、客户端、部署编排与监控；`agent-server` 承载 RAG 知识库与 H5 小游戏生成。两者通过共享容器网络与同源反向代理协作。

## 1. 系统全景

```mermaid
flowchart TD
    subgraph CL["客户端"]
        WEB["Web · React 19 / Vite<br/>IM · 通话 · AI · 管理"]
        IOS["iOS · Swift 6<br/>OpenAPI 生成类型"]
    end
    subgraph ED["边缘层"]
        VITE["Vite dev proxy<br/>HTTPS + WS 转发"]
        NG["nginx<br/>TLS 终结 · SPA · 同源反代"]
    end
    subgraph SV["服务层"]
        GW["gateway :8090<br/>WS 接入 · JWT 验签 · presence"]
        BIZ["biz :3007 / :3008<br/>gin REST + gRPC edge · 无状态"]
        RAG["rag-http / rag-worker :3101"]
        GAME["game-http / game-worker :3102"]
    end
    subgraph DA["数据与中间件"]
        PG[("PostgreSQL 16<br/>哈希分区 · 读写分离")]
        RD[("Redis 7<br/>seq / 幂等 / 限流 / presence")]
        OBJ[("S3 兼容对象存储<br/>LocalStack / COS")]
        MQ[("Pulsar / Milvus<br/>AI 服务侧")]
    end
    subgraph ME["媒体面"]
        LK["LiveKit SFU · 多人会议"]
        TURN["coturn · STUN / TURN"]
    end
    subgraph OB["观测"]
        PROM["Prometheus"]
        GRAF["Grafana"]
    end

    WEB --> VITE
    WEB --> NG
    IOS --> NG
    VITE --> GW
    VITE --> BIZ
    NG -->|"/api /oauth /user /group /call"| BIZ
    NG -->|"/ws"| GW
    NG -->|"/agent/"| RAG
    NG -->|"/game/"| GAME
    NG -->|"/livekit/"| LK
    NG -->|"/monitor/"| GRAF
    GW -->|"gRPC 双向流上行"| BIZ
    BIZ -->|"gRPC 下行流定向投递"| GW
    BIZ --> PG
    BIZ --> RD
    BIZ --> OBJ
    GW --> RD
    BIZ -->|"房间控制 + 入场 JWT"| LK
    BIZ -->|"短期 TURN 凭据"| TURN
    WEB -->|"会议媒体 UDP/TCP"| LK
    WEB -->|"P2P 媒体,失败转中继"| TURN
    RAG --> MQ
    GAME --> MQ
    RAG -->|"计费 check / report"| BIZ
    GAME -->|"计费 check / report"| BIZ
    BIZ -->|"outbox 轮询: POST /api/internal/agent/message-events"| RAG
    RAG -.->|"回查消息正文: GET /api/internal/agent/messages"| BIZ
    WEB -->|"Agent 面板直连 (Bearer agent token)"| RAG
    PROM -.->|"抓 /metrics"| BIZ
    PROM -.->|"抓 /metrics"| GW
    PROM -.->|"抓 /metrics"| RAG
    PROM -.->|"抓 /metrics"| GAME
    GRAF --> PROM
```

| 层 | 组件 | 职责 | 关键约束 |
|---|---|---|---|
| 客户端 | Web / iOS | 会话、通话、AI、管理视图；REST 类型与事件类型由契约生成 | 同源访问，凭证放在 HttpOnly cookie 或 Bearer |
| 边缘 | Vite dev proxy / nginx | TLS 终结、SPA 托管、按路径分发 | HTTP 直连 biz，WS 只走 gateway；SSE 反代关闭缓冲 |
| 服务 | biz / gateway | REST 与实时处理；长连接接入与上下行路由 | 业务状态全部外置，biz 任意副本可处理任意用户 |
| 媒体 | LiveKit / coturn | 多人会议转发；1v1 的 NAT 穿透与中继 | 业务只控制房间与令牌，不接触媒体包 |
| AI | rag / game 双角色 | 文档问答与 H5 生成，进度以 SSE 回传 | 只验签不签发，用量由 biz 裁决 |
| 数据 | PG / Redis / S3 / Pulsar / Milvus | 持久化、热点状态、对象存储、AI 任务与向量 | 各服务按 schema、topic、前缀隔离 |

设计不变量：**HTTP 与长连接故障面分离**（REST 不经网关）；**状态全外置**（seq、幂等、限流、presence、通话态在 Redis/PG）；**身份集中签发**（biz 签发，网关与 AI 服务只验签）；**容器名即跨仓接口**（`oc-shared` 网络上的固定容器名）；**跨仓数据不跨库直写**（biz 业务库与 rag 的 `rag` schema 各写各的，消息正文归 biz、记忆与摘要归 rag，对齐一律走 HTTP 内部端点：biz → rag 推事件，rag → biz 回查消息、群资料与 bot 群列表，详见 §9）。

## 2. 技术选型

```mermaid
flowchart LR
    subgraph FE["客户端"]
        F1["React 19 · Redux Toolkit 2.8 · antd 5<br/>Vite 7 · TypeScript 5.8"]
        F2["livekit-client 2.25 · WebRTC"]
        F3["Swift 6 · swift-openapi-generator"]
    end
    subgraph BE["业务与连接"]
        B1["Go 1.26.5 · gin 1.10<br/>pgx 5 · go-redis 9 · gRPC 1.83"]
        B2["Go 1.25 · gorilla/websocket<br/>jwt/v5 · Prometheus"]
    end
    subgraph DT["数据"]
        D1["PostgreSQL 16 · golang-migrate"]
        D2["Redis 7 AOF"]
        D3["S3 · minio-go + aws-sdk-go-v2"]
    end
    subgraph MD["媒体"]
        M1["LiveKit v1.13.11 · Go/Pion"]
        M2["coturn 4.6"]
    end
    subgraph AI["AI 后端"]
        A1["Python 3.12 · FastAPI · SSE"]
        A2["SQLAlchemy 2 · Pulsar · Milvus"]
        A3["OpenAI 兼容 LLM"]
    end

    F1 --> B1
    F1 --> B2
    F2 --> M1
    F3 --> B1
    B2 -->|"gRPC 双向流"| B1
    B1 --> D1
    B1 --> D2
    B1 --> D3
    B1 -->|"控制面"| M1
    B1 --> M2
    A1 -.->|"JWKS 验签 / 计费回调"| B1
    A1 --> A2
    A1 --> A3
```

| 领域 | 选型 | 选型理由 |
|---|---|---|
| 业务层 | Go 1.26.5 + gin 1.10 + gRPC 1.83 | REST 与实时帧共用一套业务代码；gRPC 双向流提供有序、可背压的上行/下行通道；单二进制便于部署 |
| 数据访问 | pgx/v5 5.11 + golang-migrate 4.20 | 连接池可拆写池/只读池；迁移 embed 进二进制，启动即对齐 schema 版本 |
| 热点状态 | go-redis/v9 + Redis 7 AOF | 发号、幂等、限流、presence 的亚毫秒读写；Lua 把多次往返合成一次原子调用 |
| 连接层 | gorilla/websocket + 独立 gateway | 长连接保持、心跳、慢消费者逐出与 HTTP 请求生命周期解耦；网关只验签不签发 |
| 持久化 | PostgreSQL 16 | 唯一约束做幂等兜底、哈希分区做写分散与读裁剪、只读池分担纯读查询 |
| 对象存储 | S3 兼容协议（minio-go + aws-sdk-go-v2） | 常规上传与分片会话共用一套业务语义，端点可在本地与云端之间替换 |
| 多人音视频 | LiveKit SFU（Go/Pion） | 房间、参与者、订阅、令牌、分层订阅由产品级服务提供；业务只保留控制面，媒体面可独立扩容 |
| NAT 穿透 | coturn | P2P 失败时提供 TURN over TCP/TLS，覆盖对称 NAT 与受限网络 |
| 契约 | OpenAPI 3 + Buf/proto3 | REST 实体与事件流各自单一来源，生成物进 Web / iOS / Go 三端，JSON 线格式统一 |
| Web | React 19 + Redux Toolkit + antd 5 + Vite 7 | 组件化状态管理、成熟 UI 体系与快速构建；`livekit-client` 直接复用 SFU 能力；下拉类控件统一走自研 `globalComponents/select`（替代原生 `<select>` / AntD `Select`） |
| AI 后端 | Python 3.12 + FastAPI + SSE | 长耗时任务以 202 + 事件流表达，HTTP 进程保持无状态，worker 可独立扩缩 |
| 观测 | Prometheus + Grafana | 统一指标模型，一套面板覆盖两仓服务，抓取目标按容器名固定 |

## 3. 核心功能地图

```mermaid
flowchart TD
    CORE["系统能力"]
    subgraph IM["消息与会话"]
        I1["单聊 / 群聊文本 · @我 · 已读回执"]
        I2["增量同步 / 多端位点 / 前后台切换补发"]
        I3["游标分页 · 会话消息"]
    end
    subgraph REL["关系与组织"]
        R1["好友申请 / 备注 / 搜索 · 列表分页与虚拟化"]
        R2["建群 / 群资料 / 加人 / 群内昵称"]
    end
    subgraph RTC["音视频"]
        C1["1v1 通话 · 刷新重连 · 未接来电"]
        C2["多人会议 · LiveKit SFU"]
    end
    subgraph FILE["文件与治理"]
        U1["图片 · 秒传 / 分片 / 断点续传"]
        U2["邀请码注册 · 管理员面板 · 每日 token 限额"]
    end
    subgraph AIF["AI 能力"]
        G1["用户自建 Agent · 面板 CRUD / 知识库"]
        G2["群内结构化 @ 应答 · 持久化记忆"]
        G3["H5 小游戏生成 · 试玩 · 分享"]
    end
    subgraph OBSF["工程能力"]
        X1["指标与面板 · 压测 harness"]
        X2["契约生成 · 分层架构守卫"]
    end
    I2 --> CORE
    R1 --> CORE
    C1 --> CORE
    U1 --> CORE
    G1 --> CORE
    G2 --> CORE
    G3 --> CORE
    X1 --> CORE
```

| 功能域 | 能力 | 实现要点 |
|---|---|---|
| 消息与会话 | 单聊/群聊、已读、@我、增量补拉、多端一致 | 会话内单调 seq + 客户端幂等键 + 设备同步位点；下行按 presence 定向投递；落库同语句写 outbox 事件 |
| 关系与组织 | 好友全生命周期、群组与群内昵称 | 关系数据落在 PG，列表分页与虚拟化降低大列表开销 |
| 音视频 | 1v1 通话、刷新重连、未接来电、多人会议 | 控制面统一在 biz，媒体面按场景选择 P2P/TURN 或 SFU |
| 文件 | 图片、秒传、分片、断点续传 | 内容哈希去重 + S3 分片会话；对象存储与元数据分离 |
| 治理 | 邀请码、管理员面板、每日限额 | 独立管理员登录态；AI 用量经内部端点按用户日聚合 |
| AI | 用户自建 Agent、群内 @ 应答、持久化记忆总览、H5 生成与分享 | 面板与记忆页直连 agent-server API（Bearer RS256 agent token）；群内应答走 `group_mention` 事件 + agent-server 异步应答；完整群消息经 `message_outbox` 事件流入摘要/记忆流水线；前端下拉统一用 `src/globalComponents/select` |
| 工程能力 | 指标、面板、压测、契约与分层守卫 | `/metrics` 统一暴露；生成物不可手改；api/service/repo 分层由守卫校验 |

## 4. 模块结构与代码位置

按仓库目录与关键文件给出落点（与代码一致，跨仓契约模块标注所属仓库）：

| 仓库 | 模块 / 目录 | 职责与关键文件 |
|---|---|---|
| `talqora` | `biz/internal/service` | 业务用例：`message.go`（落库/发号/幂等 + outbox 同事务写入）、`outbox.go`（`StartMessageOutboxPusher`、`ProcessMessageOutboxOnce`、`fetchPendingOutbox`、`dispatchOutboxRows`）、`agent.go`（`DispatchAgentEvents` + 事件队列 + `httpSendAgentEvent`）、`agent_group.go`（`AgentGroupInfo`、`RequireBotGroupAccess`、`AgentBotGroups`）、`chat.go`（`MessagesAfter` 透传）、`agent_account.go`（Agent 身份生命周期） |
| `talqora` | `biz/internal/api` | gin 路由：`agent_routes.go` 挂 `/api/internal/agent` 8 端点（`requireAgentToken` 中间件）；`agent_eval_routes.go` 评测代理 |
| `talqora` | `biz/internal/repo` | 数据访问：`chat.go`（`chatRepo.MessagesAfter` 正向分页 `seq > afterSeq`）、`group.go`（`groupRepo.ListUserGroupIDs`、`groupRepo.Info`、`IsMember`） |
| `talqora` | `biz/migrations` | `0017_message_outbox.up.sql` 建 `message_outbox` + 部分索引 `ix_message_outbox_unpublished` |
| `talqora` | `biz/cmd/biz` | 进程装配：`main.go` 装配 `SetAgentServer`、`StartAgentEventPusher`、`StartMessageOutboxPusher(pusherCtx, 2s)`，随进程优雅退出取消 |
| `talqora` | `web/src/router` | `index.tsx`：`/agent/:agentId/memory` 与 `/agent/:agentId/memory/:feature` 同用 `AgentMemoryPage.tsx` |
| `talqora` | `web/src/views/agentView` | `AgentEditor.tsx`（记忆入口按钮）、`AgentMemoryPage.tsx`（总览 + 6 子页门控）、`SummaryTreePanel.tsx`、`SummariesPanel.tsx`、`GroupMemoriesPanel.tsx`、`FactsPanel.tsx`、`ThreadsPanel.tsx`、`ChunksPanel.tsx`、`agentAuth.ts`（token 缓存/重置）、`api.ts`（请求封装） |
| `talqora` | `web/src/globalComponents/select` | 通用 `Select`（`index.tsx` + `style.module.scss` + `index.test.tsx`） |
| `talqora` | `web/src/hooks` · `views/authView/loginForm` | `useLogout.ts` 与登录表单在登出/换账号时调 `resetAgentToken()` |
| `agent-server` | `apps/rag-server/src/rag_server/modules/bridge` | `router.py` 的 `/internal/agent/message-events`（幂等入库 + 投 Pulsar）、`client.py` 的 `pull_messages_bot` / `list_bot_groups` 调 biz 内部端点 |
| `agent-server` | `apps/rag-server/.../modules/agents` | `router.py` 的 6 只读记忆 API + `summary-trees` / `memories`；`pipeline.py`、`memory_inspect.py`、`summary.py`（`pull_messages_since` 按 `afterSeq` 追平）、`responder.py` |

## 5. 实时消息链路

```mermaid
sequenceDiagram
    autonumber
    participant C as 客户端
    participant G as gateway
    participant B as biz
    participant PG as PostgreSQL
    participant R as Redis

    C->>G: WS message.send(clientMsgId)
    G->>B: gRPC UplinkFrame(userId 哈希分片)
    B->>R: 一次 Lua:限流 + 发号 INCR + 幂等 SETNX
    B->>PG: INSERT messages(哈希分区)
    B-->>G: UplinkAck
    G-->>C: message.ack(RTT 口径)
    B->>R: 读 presence.replica 定位对端网关
    B->>G: DownlinkFrame 定向直发
    Note over B,G: 直发失败或副本未知 → Redis gw:downlink 广播兜底
    G->>C: 帧回投(有界缓冲,满即逐出慢消费者)
    C->>B: 前后台切换 / 重连 → /user/sync 增量补拉
    B-->>C: 按设备位点补发消息与未接来电
```

| 机制 | 实现方案 | 边界 |
|---|---|---|
| 发号 | Redis INCR 快路径；键缺失时用 Lua 装载 PG 初值；定时 checkpoint 写回 | Redis 不可用时降级 DB 行锁，唯一索引防回卷与重号 |
| 幂等 | `clientMsgId` 走 SETNX + 进程内缓存 + DB 唯一约束三层收敛 | 命中去重不重复扇出，客户端 5s 超时重发可收敛 |
| 限流与背压 | 会话热点限流并入同一次 Lua；每连接有界发送缓冲 | 限流 fail-open；缓冲满即逐出慢消费者，保护网关内存 |
| 下行 | 主通道按 `presence.replica` 经 gRPC 流直发，回退通道为 Redis pub/sub 广播 | 稳态以直发为主，回退通道出现陡增即副本失联信号 |
| 同步 | 设备同步位点 + `/user/sync` 增量补拉 + mailbox 与未接来电 | 前后台切换、断线重连都走同一补发语义 |
| 多副本 | gateway 按 userId 哈希选后端，健康感知自动降级 | 业务状态外置，任意 biz 副本可处理任意用户 |

## 6. 身份与安全

```mermaid
flowchart TD
    subgraph MAIN["主登录态"]
        A["登录 / 邀请码注册"] --> B["HS256 JWT · HttpOnly cookie"]
        B --> C["CSRF 双提交校验"]
        C --> D["REST 前缀 /api /user /group /call"]
        B --> E["refresh 幂等且豁免 CSRF"]
    end
    subgraph FED["跨服务身份"]
        F["POST /oauth/agent-token"] --> G["RS256 agent token<br/>audience=agent-server"]
        G --> H["JWKS 公钥验签<br/>rag-http / game-http"]
        H --> I["联邦身份锚点 (issuer, subject)"]
        G --> G2["localStorage agentServer.token<br/>+ 内存 expiresAtMs / inflight"]
        G2 --> G3["退出 / 换账号 resetAgentToken()<br/>清缓存避免旧账号串页"]
        G3 --> F
    end
    subgraph SHORT["短期与内部凭据"]
        J["TURN 凭据"] --> K["coturn"]
        L["15min LiveKit 入场 JWT"] --> M["LiveKit SFU"]
        N["GATEWAY_INTERNAL_TOKEN"] --> O["gateway ↔ biz 内部端点"]
        P["BILLING_INTERNAL_TOKEN"] --> Q["计费 check / report"]
        T["X-Agent-Token (cfg.Agent.Token)"] --> U["/api/internal/agent/* 8 端点"]
        R["管理员登录态 + requireAdmin"] --> S["邀请码 / 限额 / 用量"]
    end
    B --> F
    D --> J
    D --> L
```

| 凭证 | 算法与载体 | 签发方 | 校验方 | 作用域 |
|---|---|---|---|---|
| 会话 token | HS256 + HttpOnly cookie + CSRF 双提交 | biz | biz 中间件 | 全部 REST 接口 |
| refresh token | HttpOnly cookie，幂等接口豁免 CSRF | biz | biz | 会话续期 |
| agent token | RS256，OIDC IdP 签发，JWKS 公钥验签 | biz | rag-http / game-http | AI 服务，按 `(issuer, subject)` 隔离多租户 |
| TURN 凭据 | 短期凭据 | biz `/api/turn-credentials` | coturn | 1v1 媒体中继 |
| LiveKit 入场令牌 | HS256，15min | biz | LiveKit SFU | 多人会议房间 |
| 内部令牌 | 共享密钥 + 请求头 | 部署配置 | gateway / biz / AI worker | 内部端点与计费回调 |
| X-Agent-Token | 共享密钥 + 请求头 | 部署配置 `cfg.Agent.Token` | biz `requireAgentToken` 中间件 | `/api/internal/agent/*` 8 端点（events / provision / profile / revoke / messages / send-message / group-info / groups），仅内网调用 |
| 管理员态 | 独立登录态 + `requireAdmin` | biz | biz | 邀请码、限额、用量 |

> **agent token 在 Web 端的缓存与重置**：`agentAuth.ensureAgentToken()` 换取 RS256 agent token 后写入 `localStorage` 的 `agentServer.token`（`api.getToken/setToken`），失效时刻 `expiresAtMs` 与并发去重 `inflight` 只记在内存；命中未过期缓存（留 30s `EXPIRY_SKEW_MS` 余量）直接返回，否则调 `POST /oauth/agent-token` 重铸。退出登录（`hooks/useLogout` 调 `resetAgentToken()`）与换账号登录（`authView/loginForm` 成功后调 `resetAgentToken()`）都会清空这一缓存，避免 our-chat 会话已换成新账号而 `ensureAgentToken` 仍复用上一个账号的 token、导致 Agent 面板读旧账号数据。

## 7. 音视频

```mermaid
flowchart TD
    START["呼叫发起"] --> MODE{"参与人数"}
    MODE -->|"1v1"| P2P["WS 信令 call:*<br/>callRelay 维护 Redis 状态机"]
    MODE -->|"多人会议"| CONF["WS 信令 + conferenceRelay<br/>控制面:房间 / 参与者 / 权限"]
    P2P --> ICE["ICE 协商 · P2P 媒体直连"]
    ICE -->|"NAT / 对称 NAT 失败"| RELAY["coturn TURN over TCP/TLS<br/>relay-only"]
    CONF --> TOKEN["biz 签发 LiveKit 入场 JWT"]
    TOKEN --> SFU["LiveKit SFU<br/>Room / Participant / Track"]
    SFU --> MEDIA["媒体 UDP 7882 / TCP 7881<br/>分层订阅与自适应码率"]
    P2P --> GRACE["断连进入 12s grace<br/>call:rejoin 复用已有媒体流"]
    GRACE -->|"超时无人 rejoin"| END["结束通话 · 记录未接来电"]
    CONF --> END
    RELAY --> END
    MEDIA --> END
```

```mermaid
stateDiagram-v2
    [*] --> ringing: call:start
    ringing --> connected: call:accept
    ringing --> ended: call:reject
    connected --> reconnecting: 连接中断
    reconnecting --> connected: call:rejoin 且重协商成功
    reconnecting --> ended: grace 超时
    connected --> ended: call:end
    ended --> [*]
```

| 场景 | 控制面 | 媒体面 | 可靠性设计 |
|---|---|---|---|
| 1v1 通话 | WS 信令 + Redis 通话状态机 | 浏览器 P2P，失败升级 TURN | 12s grace 重连窗；重协商复用媒体流，不重新采集；未接来电落库并随补发回传 |
| 多人会议 | biz 管理房间、参与者、邀请、权限与令牌 | LiveKit SFU 转发，UDP 优先、TCP 兜底 | 控制面与媒体面解耦；媒体不经过业务进程；信令由 nginx 终结 TLS 后反代 |
| 网络适配 | `/api/turn-credentials` 与 LiveKit 令牌均为短期 | STUN/TURN(S) 与 ICE 候选选择 | coturn 以 host 网络运行，relay 端口段可放行，覆盖受限网络 |

## 8. 数据与契约

```mermaid
flowchart TD
    subgraph CONTRACT["契约单一源"]
        OAPI["openapi.yaml · REST 实体"] --> TSWEB["Web TS 类型"]
        OAPI --> TSIOS["iOS Swift 类型"]
        PROTO["proto/ · WS 与 gRPC 事件"] --> BUF["buf generate"]
        BUF --> GENWEB["web contracts/gen"]
        BUF --> GENGW["gateway contracts/gen"]
        BUF --> GENBIZ["biz contracts/gen"]
    end
    subgraph PGX["PostgreSQL"]
        PART["messages<br/>HASH(conversation_id) 64 分区"]
        RO["store.RO() 只读池"]
        MIG["迁移 embed 进二进制"]
        UNIQ["唯一约束:会话 + seq"]
        OBOX["message_outbox<br/>同事务写 · 部分索引 ix_message_outbox_unpublished"]
    end
    subgraph REDIS["Redis"]
        SEQ["seq INCR / checkpoint"]
        IDEM["幂等 SETNX"]
        RATE["限流 Lua"]
        PRES["presence.replica"]
        DOWN["gw:downlink 广播"]
    end
    subgraph S3["对象存储"]
        UP["minio-go 常规上传"]
        MP["aws-sdk 分片会话 / 秒传"]
    end
    BIZ2["biz"] --> PART
    BIZ2 --> RO
    BIZ2 --> MIG
    BIZ2 --> UNIQ
    BIZ2 --> OBOX
    BIZ2 --> SEQ
    BIZ2 --> IDEM
    BIZ2 --> RATE
    BIZ2 --> PRES
    GW2["gateway"] --> DOWN
    BIZ2 --> UP
    BIZ2 --> MP
```

| 数据面 | 组织方式 | 关键约束 |
|---|---|---|
| 消息表 | `HASH(conversation_id)` 64 分区，等值查询自动裁剪 | 写入分散、读裁剪；无消费方索引不保留 |
| outbox 表 | `message_outbox`（`biz/migrations/0017_message_outbox`）：`id / event_id / conversation_id / seq / server_msg_id / op / version / occurred_at / published_at`，部分索引 `ix_message_outbox_unpublished (id) WHERE published_at IS NULL` | 与 `messages` 落库同一条 CTE / 同一事务写 `op='created'`（`insertMessageSQL`、`persistWithTx`），唯一键 `(conversation_id, server_msg_id, op, version)` 收敛重复；`published_at IS NULL` 即待投递，投递成功才批量回写；事件体不带正文，只带定位信息 |
| 读路径 | 写池与只读池分离，纯读查询走 `store.RO()` | 未配置只读地址时回退写池，写后读仍走写池 |
| 迁移 | golang-migrate embed 进二进制，启动自动 apply | schema 版本与二进制同生命周期 |
| Redis 键 | seq / 幂等 / 限流 / presence / 下行回退各司其职 | AOF everysec；DB 唯一约束与行锁作为降级兜底 |
| 对象存储 | 常规上传 + 分片会话，元数据在 PG | S3 兼容端点可替换，业务代码不变 |
| 契约 | REST 实体在 OpenAPI，WS/gRPC 事件在 proto | 二者零重叠，生成物统一由 buf 产出且不可手改 |
| 跨仓消息事件契约 | biz → agent-server `POST /api/internal/agent/message-events`：JSON `eventId / conversationId / groupId / seq / serverMsgId / op / version / occurredAt`，`X-Agent-Token` 鉴权；rag 以 `event_id` 唯一写 `rag.message_events`（`status=pending`），仅新建时发 Pulsar 作业 | `op` 仅 `created/updated/deleted`（当前 biz 只写 `created`）；`conversationId ≤ 100`、`seq ≥ 0`、`serverMsgId > 0`；重复投递幂等返回 `created=false`、不重投；写库与发 Pulsar 非原子，靠 pending 补扫兜底 |

## 9. AI 能力集成与治理

```mermaid
sequenceDiagram
    autonumber
    participant W as Web
    participant N as nginx
    participant B as biz(IdP / 计费)
    participant A as rag-http / game-http
    participant Q as Pulsar + worker
    participant L as LLM

    W->>B: 已登录会话换 agent 范围 token
    B-->>W: RS256 agent token
    W->>N: /agent/ 或 /game/(Bearer + SSE)
    N->>A: 剥前缀转发,关闭缓冲
    A->>A: JWKS 公钥验签
    A->>B: billing check(每日额度)
    B-->>A: 允许 / 402 超限
    A->>Q: create_run + 入队
    A-->>W: 202 + SSE 事件流
    Q->>L: 解析 / 生成 / 修复
    Q-->>A: 事件落库 + Redis 广播
    A-->>W: 增量 token / 进度 / 终态
    A->>B: billing report(用量)
    W->>A: 试玩 / 公开分享(免登录 + IP 限流)
```

| 能力 | 前端入口 | 后端执行 | 治理点 |
|---|---|---|---|
| 用户自建 Agent | `agentView`（我的 Agent 面板，`/agent`） | 面板 CRUD + 知识库（文本/文档 RAG）；邀请进群后仅结构化 @ 触发群内应答，不做主动行为 | 属主校验；知识按 `agent_id` 隔离；biz 侧 bot 身份 + `group_members` 群成员鉴权；LLM 计费归 Agent 所有者 |
| Agent 持久化记忆 | 面板编辑器记忆入口 → `/agent/:agentId/memory` 总览 → 6 子页 | 只读 6 API + `summary-trees` / `memories`，详见 §9.3 | 仅 Agent 所有者（`_require_owned_agent`）；`agent-memory` 页面先 `ensureAgentToken()` 再 `getAgent(id)` 确认归属 |
| H5 小游戏 | `gameView` 生成与试玩 | 入队生成、SSE 进度、iframe 试玩 | 产物按属主校验；分享令牌免登录但限流、可撤销 |
| 用量治理 | 管理员面板 | 按用户日聚合 token 成本 | 每日限额以 0 表示不限额，超限返回 402 |
| Agent 评测 | 管理员面板 `/admin/evals` | 内置 30 例质量基准 + 真实 Agent 回归；规则/检索/LLM 裁判量化指标、分类表现、历史运行与逐题证据 | 管理员会话鉴权；biz 带 `X-Agent-Token` 代理 agent-server；评测不占用户额度；无新增必填 Secret（详见 agent-server `docs/技术方案/19-Agent效果评测平台实施记录与验收.md`） |
| 反代 | 同源 `/agent/` `/game/` | nginx 剥前缀、`proxy_buffering off`、长读超时 | 指标端点不对公网暴露，监控直连容器 |

> 上图为历史「统一对话 + game SSE」链路示意，**当前用户自建 Agent 已改为面板直连 agent-server API（`VITE_AGENT_API_BASE`，Bearer RS256 agent token；知识同步摄取）+ biz 群 @ 事件 webhook（`group_mention`，经 Pulsar 异步应答）**，不再走 `create_run` + SSE。详细架构、BFF `agent_accounts` 身份映射、群邀请权限与关键决策见 agent-server 仓库 `apps/rag-server/docs/架构/05-用户自建Agent与群聊交互架构设计.md`，实现与验收见 `技术方案/18-用户自建Agent实施记录与验收.md`。

### 9.1 biz 消息可靠事件发布（outbox + agent-server 幂等入库 + Pulsar 异步消费）

```mermaid
sequenceDiagram
    autonumber
    participant W as 客户端
    participant B as biz
    participant PG as PostgreSQL
    participant A as agent-server
    participant Q as Pulsar-worker
    W->>B: WS message.send(clientMsgId)
    B->>PG: persistSingleStatement(稳态): 单条 CTE INSERT messages + INSERT message_outbox(op='created')
    Note over B,PG: 同一语句/隐式事务，要么一起成功要么一起不写；outbox 唯一键 (conversation_id, server_msg_id, op, version) 收敛重复
    B->>PG: persistWithTx(首条消息/新成员): 消息 + user_conversations 关系行 + outbox 同事务
    B-->>W: message.ack
    B->>B: 后台 goroutine 每 2s 调 ProcessMessageOutboxOnce（fetchPendingOutbox 取 published_at IS NULL 按 id 升序 max 100）
    B->>A: POST /api/internal/agent/message-events（X-Agent-Token，事件体只带 conversationId/seq/serverMsgId/op/version，无正文）
    A->>A: 按 event_id 幂等写 rag.message_events(status=pending)
    A->>Q: 仅新建时 producer.send(agent_message_event)
    A-->>B: {"success": true, "created": bool}
    B->>PG: 成功行批量 UPDATE message_outbox SET published_at = now()，失败行保留未发布下轮重投
    Q->>A: worker 消费事件，按 (conversationId, seq) 回查 biz 正文
    A->>B: GET /api/internal/agent/messages?conversationId=&afterSeq=&limit=&botUserId=（正向增量 afterSeq 分页）
    B-->>A: data(升序) + hasMore + nextAfterSeq
    Q->>Q: 推进群记忆流水线（chunks → summaries → summary-tree → facts/threads → group-memories）
```

| 环节 | 实现 | 边界 / 不变量 |
|---|---|---|
| 同事务写 outbox | `service/message.go`：稳态 `insertMessageSQL`（一条 CTE 同时 `INSERT messages` + `INSERT message_outbox`）、低频 `persistWithTx`（同事务写消息/关系行/outbox） | 不额外加显式事务（省的是 BEGIN/COMMIT 往返而非 fsync）；outbox 漏写或异常会让整条消息插入失败回滚，等价于二者原子性 |
| 轮询投递 | `service/outbox.go`：`StartMessageOutboxPusher(ctx, 2s)` → `ProcessMessageOutboxOnce` → `fetchPendingOutbox(limit 100)` → `dispatchOutboxRows` → `httpSendMessageEvent` | 仅当 `cfg.Agent.URL` 非空才启动，URL 为空整体关闭；单条发送失败只记 warn 并跳过（不阻塞后续），事件幂等由 `event_id` 保证；`published_at` 批量 `WHERE id = ANY($1::bigint[])` |
| 幂等入库与异步 | agent-server `POST /internal/agent/message-events`：校验 `op ∈ {created,updated,deleted}`、`conversationId ≤ 100`、`seq ≥ 0`、`serverMsgId > 0`，`create_message_event` 以 `event_id` 唯一落库，`created=true` 才 `producer.send` | 重复投递返回 `created=false`、不重投；写库与发 Pulsar 非原子，发失败返回 500 后 biz 重试会因 `event_id` 已存在得到 `created=false` 不重投，靠 `reconcile_once` 扫 `pending` 事件兜底 |
| 正文回查 | 消费端拿到事件后调 biz 内部 `GET /api/internal/agent/messages`（`conversationId/limit/beforeSeq/afterSeq/botUserId`，`limit` 1~200、默认 50；`beforeSeq` 与 `afterSeq` 互斥） | 事件体只是定位信息；`afterSeq` 正向分页返回 `seq > afterSeq` 升序 + `hasMore` + `nextAfterSeq`，供摘要按水位+1 连续追平；无 `afterSeq` 拉最近一页返回 `beforeSeq` |
| 业务库与 rag 不跨库直写 | 消息正文、群成员、bot 群列表归 biz；记忆/摘要/chunks 归 rag 自己的库 | 两侧只通过 HTTP 内部端点（`X-Agent-Token`）交换，rag 不直接读 biz 库；biz 也不直接写 rag 库 |
| 现有缺口（已知） | `fetchPendingOutbox` 无 `FOR UPDATE SKIP LOCKED`/租约，多副本会重复领取同一批；`dispatchOutboxRows` 读发送器锁变量不一致（`agentSenderMu` vs `outboxSenderMu`）；`httpSendMessageEvent` 用 `http.DefaultClient` 未设单请求超时，agent-server 卡住会阻塞整个 outbox 循环（建议 `context.WithTimeout` 5s） | 重复领取由消费端 `event_id` 幂等吸收；永久失败会占住 LIMIT 队头，待补租约/死信 |

### 9.2 群 @ 事件（`group_mention`）与 bot 群入口

| 端点（`/api/internal/agent/*`，`X-Agent-Token`） | 方向 | 用途 |
|---|---|---|
| `POST /events` | agent-server 回调 | 只接受 `group_mention`：`type` 必须为 `group_mention`、`serverMsgId > 0`、`conversationId` 非空、`botUserIds` 非空，缺字段 400；本端点不改数据 |
| `POST /agents/provision` · `POST /agents/:agentId/profile` · `POST /agents/:agentId/revoke` | agent-server → biz | bot 身份生命周期：幂等创建/更新 `agent_accounts` 与 `users(type='bot')`、改资料、注销 |
| `GET /messages?conversationId=&botUserId=…` | agent-server → biz | bot 群成员校验后拉一页群消息；`afterSeq` 正向增量、`beforeSeq` 最近页 |
| `POST /send-message` | agent-server → biz | 以 bot 身份落库并扇出（`clientMsgId` 幂等，`ContentTooLarge` 前置校验） |
| `GET /group-info?groupId=&botUserId=` | agent-server → biz | 群名 + 成员简卡（不含 bot 自己），作 prompt 上下文 |
| `GET /groups?botUserId=` | agent-server → biz | bot 加入的全部群 id（升序）：`groupRepo.ListUserGroupIDs` JOIN `user_groups` 过滤已删群，用于摘要定时补扫发现需追平的群 |

**事件截断标记**：`group_mention` 事件体携带 `content / truncated / originalLength`。`DispatchAgentEvents` 用 `truncateRunesHeadTail` 保留头 1200 + `\n…（中间截断）…\n` + 尾 800 rune，`Truncated = len(runes) > 2000`、`OriginalLength = len(runes)`。这是「叫醒信号 + 检索 query 兜底」，不是正文权威来源：消费端优先回查 biz DB，且若只能用事件预览（回查失败/被截断）会注入降级提示让模型明确说明不确定。

**不变量**：① 仅群会话 + 发送者非 bot + 结构化 `mentions` 命中存活 `type='bot'` 用户才派发，防止 Agent 互触发死循环；② 入队是内存 channel（容量 4096）非阻塞，满即丢弃并计 `AgentEventsDroppedTotal`；③ 后台 2 worker 推送，单次 5s 超时、最多 3 次指数退避（1s/2s）；④ `DispatchAgentEvents` 永不返回错误，不影响消息主链路。

### 9.3 Web Agent 持久化记忆（6 子页 + 只读 6 API + `summary-trees` / `memories`）

入口：`AgentEditor` 的「持久化记忆」卡片（仅已有 Agent 展示）→ `/agent/:agentId/memory` 总览 → 卡片进入 `/agent/:agentId/memory/:feature`。两路由共用 `AgentMemoryPage.tsx`，进入先 `ensureAgentToken()` 再 `getAgent(agentId)` 确认归属与取名称。总览读 `GET /agents/{id}/memory-overview` 得 `totals` 与群列表，6 张功能卡各带计数（`memory/fact/chunk` 为 `activeCount / totalCount`）。

| 子页 `feature` | 路由 | 可视化形态 | 数据接口 | 关键点 |
|---|---|---|---|---|
| `summary-tree` | `/agent/:agentId/memory/summary-tree` | 树状架构图：父节点在上、子节点横排、连接线、按层配色；默认展开一层；点节点看详情 | `GET /agents/{id}/summary-trees`（取群元数据）/ `?groupId=`（取嵌套树） | 必须选定具体群；详情展示 `content / structured / sourceMsgIds / childIds / model / promptVersion / version / tokenCount / 时间范围` |
| `summaries` | `…/summaries` | 时间线卡片流 + 覆盖区间进度条 + 全文展开 + 分页 | `GET /agents/{id}/conversation-summaries?groupId=&limit=&offset=` | L2 会话滚动摘要 |
| `group-memories` | `…/group-memories` | 便签式卡片网格 + 状态 Tab + 来源标识 + 元数据展开 + 客户端分页 | `GET /agents/{id}/memories?groupId=&status=`（返回数组，无分页信封） | L5 群级长期记忆 |
| `facts` | `…/facts` | 按 `subject` 分泳道 + 事件卡片 + 置信度 + 有效期 + 替代血缘 + 状态筛选 + 分页 | `GET /agents/{id}/facts?groupId=&status=&limit=&offset=` | L4 时序事实 |
| `threads` | `…/threads` | 线程卡片 + 展开按需加载成员消息轨道 + 通用结构化渲染 + 分页 | `GET /agents/{id}/threads?groupId=&limit=&offset=`；详情 `GET /agents/{id}/threads/{threadId}` | 列表只回线程元数据 + `messageCount`，正文需点进详情（不跨服务调 biz） |
| `chunks` | `…/chunks` | `seq` 轨道 + 阅读流卡片 + 全文展开 + 状态筛选 + 分页 | `GET /agents/{id}/message-chunks?groupId=&status=&limit=&offset=` | 原文分块 |

**后端 6 个只读 API + 2 个辅助**：六个只读端点依次为 `summary-trees`、`memory-overview`、`conversation-summaries`、`facts`、`threads`（+ `threads/{thread_id}`）、`message-chunks`；辅助端点为 `memories`（`GET` 读群长期记忆，另有 `POST`/`DELETE` 写）与 `summary-trees` 读接口（同属只读集合）。全部走 `_require_owned_agent`（Agent 不存在 / `status='deleted'` / `owner_user_id` 不匹配统一 404，不泄露是否存在）。另有 `POST /agents/{id}/memories/consolidate`（202）与 `GET /agents/{id}/groups/{groupId}/coverage` 供内部/巡检使用。

**统一门控与三态**：`overview` 未就绪前不发子面板请求（避免 `groupId=null` 的错误口径请求）；子页受控于父级 `groupId` + `refreshKey`，切群经 `onGroupChange` 父级改状态再触发一次加载；`summary-tree` 之外的子页多一个「全部群」选项（`value=''`）。所有 list/集合覆盖 loading / empty / error 三态，`StateBlock kind` 区分 `empty` 与 `error`。

### 9.4 公共下拉组件 `src/globalComponents/select`

原生 `<select>` 与 admin 的 AntD `Select` 已由 `globalComponents/select`（默认导出 `Select`）统一替代，范围与约束：

| 约束 | 说明 |
|---|---|
| 范围 | 业务页面统一使用 `src/globalComponents/select`：`AgentMemoryPage`、`SummaryTreePanel`（群选择器）、`KnowledgeChatPanel`、admin 侧 `adminView/evals.tsx` 的 5 处下拉也已改为该组件；新页面不再引入原生 `<select>` 或 AntD `Select` |
| 组件契约 | `options: { value, label, description?, disabled? }[]`、受控 `value`、`onChange(value)`、`size: 'sm' \| 'md'`、`placeholder`、`label`、`testId`、`emptyText`；`SelectValue = string \| number` |
| 视觉 | 自定义触发器 + `createPortal` 浮层；匹配项目微信/现代风格与暗色主题，色值走 `--surface / --border / --text-* / --hover` 等 CSS 变量 |
| 行为 | 浮层默认下方、空间不足翻转上方；监听 `scroll`(捕获) / `resize` 重定位；`Esc` / 外部点击关闭；`ArrowUp/Down/Home/End/Enter/Space/Tab` 键盘导航；`role=combobox/listbox/option` + `aria-activedescendant`；空列表显示 `emptyText`（默认「暂无数据」） |

## 10. 部署形态与可观测

```mermaid
flowchart TD
    subgraph DEV["本地形态"]
        D0["宿主机热重载<br/>biz · gateway · web · rag/game 双角色"]
        D1["容器中间件<br/>PG · Redis · LiveKit · LocalStack S3<br/>Pulsar · Milvus · etcd"]
        D0 --> D1
    end
    subgraph PROD["生产形态"]
        N0["nginx :80/:443<br/>唯一 ingress"]
        N1["our-chat 网络<br/>biz · gateway · web · livekit · coturn"]
        N2["oc-shared 跨仓网络<br/>agent-rag-http · agent-game-http"]
        N3["COS / Milvus 对象存储"]
        N4["Grafana /monitor/"]
        N0 --> N1
        N0 --> N2
        N0 --> N4
        N2 --> N3
    end
    subgraph OBS["指标链路"]
        P["Prometheus 按容器名抓 /metrics"]
        G["Grafana 单面板覆盖两仓"]
        P --> G
    end
    N1 -.-> P
    N2 -.-> P
```

| 端口 | 用途 |
|---|---|
| 5173 | Web dev server（HTTPS） |
| 3007 / 3008 | biz REST / gRPC edge |
| 8090 | gateway WS、`/metrics`、`/healthz` |
| 80 / 443 | nginx 公网入口 |
| 5432 / 6379 / 9000 | PostgreSQL / Redis / LocalStack S3（dev） |
| 7880 / 7881 / 7882 | LiveKit 信令 / ICE-TCP / 媒体 UDP |
| 3478 / 5349 | coturn STUN / TURNS，另需 UDP relay 段 |
| 3101 / 3102 | rag-http / game-http |
| 9090 / 3001 | Prometheus / Grafana（dev） |

| 路径前缀 | 上游 | 处理要点 |
|---|---|---|
| `/api` `/oauth` `/user` `/group` `/call` `/.well-known/` | biz | 同源携带 cookie，REST 不经过网关 |
| `/ws` | gateway | Upgrade 转发，长读超时 |
| `/agent/` `/game/` | rag-http / game-http | 剥前缀、关缓冲、惰性 DNS 解析 |
| `/livekit/` | LiveKit | 信令 WS 由 nginx 终结 TLS |
| `/monitor/` | Grafana | 子路径托管，WS 实时刷新 |
| `/api/internal/agent/*` | biz（**仅内网，公网屏蔽**） | `X-Agent-Token` 共享令牌鉴权；不对公网发布，由 agent-server 在内网直连 |

## 11. 可靠性与降级

```mermaid
flowchart TD
    F1["上行帧"] --> C1{"Redis 可用?"}
    C1 -->|"是"| C2["一次 Lua:限流 + 发号 + 幂等"]
    C1 -->|"否"| C3["DB 行锁发号 + 唯一约束兜底"]
    C2 --> C4["分区落库,纯读走只读池"]
    C3 --> C4
    C4 --> D1{"presence.replica 已知?"}
    D1 -->|"是"| D2["gRPC 下行流 direct"]
    D1 -->|"否 / 直发失败"| D3["Redis gw:downlink 广播"]
    D2 --> E1["对端投递"]
    D3 --> E1
    E1 --> E2{"连接缓冲满?"}
    E2 -->|"是"| E3["逐出慢消费者"]
    E2 -->|"否"| E4["正常送达 + ack"]
    G1["biz 副本故障"] --> G2["gateway 按健康列表切换后端"]
    H1["P2P 媒体不通"] --> H2["升级 TURN relay-only"]
    I1["AI 配额超限"] --> I2["402 并拒绝生成"]
    J1["SSE 断线"] --> J2["按事件偏移补发"]
```

| 风险 | 机制 | 效果 |
|---|---|---|
| Redis 抖动 | Lua 快路径可降级到 DB 行锁，唯一索引兜底 | 发号不回卷、幂等不失效 |
| 副本失联 | 下行双通道 + 网关健康感知 + 无状态业务层 | 切换副本即切换一条流，帧不丢 |
| 慢消费者 | 有界发送缓冲 + 逐出 | 单连接不拖垮网关内存 |
| 网络受限 | P2P → TURN，会议信令经 TLS 反代 | 覆盖对称 NAT 与 VPN 场景 |
| AI 过载 | 每日限额、内部令牌、402 语义 | 成本可控且对前端可读 |
| 流式断线 | PG 事件溯源 + 事件偏移补发 | 重连后进度可完整回放 |
| outbox 投递失败 | 单条失败保留 `published_at IS NULL` 下轮重投，事件幂等由 `event_id` 保证；`dispatchOutboxRows` 跳过失败行不阻塞后续 | 至少一次投递、消费端幂等收敛 |
| agent-server 不可达 | `StartMessageOutboxPusher` 每 2s 轮询、`ProcessMessageOutboxOnce` 返回 error 仅记 warn；`cfg.Agent.URL` 为空则整体关闭 | 消息主链路与事件投递解耦，主链路不阻塞 |
| AI 事件队列满 | `enqueueAgentEvent` 非阻塞投递，容量 4096 满即丢弃并计 `AgentEventsDroppedTotal` | 事件只是叫醒信号，丢少量不影响数据完整性 |
| 记忆页鉴权失效 | API 返回 401 时 `refreshAgentToken()` 静默重铸一次（复用 our-chat 会话）并重放，重铸失败才清 token；退出/换账号调 `resetAgentToken()` 清缓存，避免旧账号 token 串页 | 切账号后不读旧账号 Agent 数据 |
