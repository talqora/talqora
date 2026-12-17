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

设计不变量：**HTTP 与长连接故障面分离**（REST 不经网关）；**状态全外置**（seq、幂等、限流、presence、通话态在 Redis/PG）；**身份集中签发**（biz 签发，网关与 AI 服务只验签）；**容器名即跨仓接口**（`oc-shared` 网络上的固定容器名）。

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
| Web | React 19 + Redux Toolkit + antd 5 + Vite 7 | 组件化状态管理、成熟 UI 体系与快速构建；`livekit-client` 直接复用 SFU 能力 |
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
        G1["RAG 知识库 · 统一对话入口"]
        G2["H5 小游戏生成 · 试玩 · 分享"]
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
    X1 --> CORE
```

| 功能域 | 能力 | 实现要点 |
|---|---|---|
| 消息与会话 | 单聊/群聊、已读、@我、增量补拉、多端一致 | 会话内单调 seq + 客户端幂等键 + 设备同步位点；下行按 presence 定向投递 |
| 关系与组织 | 好友全生命周期、群组与群内昵称 | 关系数据落在 PG，列表分页与虚拟化降低大列表开销 |
| 音视频 | 1v1 通话、刷新重连、未接来电、多人会议 | 控制面统一在 biz，媒体面按场景选择 P2P/TURN 或 SFU |
| 文件 | 图片、秒传、分片、断点续传 | 内容哈希去重 + S3 分片会话；对象存储与元数据分离 |
| 治理 | 邀请码、管理员面板、每日限额 | 独立管理员登录态；AI 用量经内部端点按用户日聚合 |
| AI | 知识库问答、H5 生成与分享 | 前端同源反代到两个 AI 服务，SSE 承载进度，产物按属主校验 |
| 工程能力 | 指标、面板、压测、契约与分层守卫 | `/metrics` 统一暴露；生成物不可手改；api/service/repo 分层由守卫校验 |

## 4. 实时消息链路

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

## 5. 身份与安全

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
    end
    subgraph SHORT["短期与内部凭据"]
        J["TURN 凭据"] --> K["coturn"]
        L["15min LiveKit 入场 JWT"] --> M["LiveKit SFU"]
        N["GATEWAY_INTERNAL_TOKEN"] --> O["gateway ↔ biz 内部端点"]
        P["BILLING_INTERNAL_TOKEN"] --> Q["计费 check / report"]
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
| 管理员态 | 独立登录态 + `requireAdmin` | biz | biz | 邀请码、限额、用量 |

## 6. 音视频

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

## 7. 数据与契约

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
| 读路径 | 写池与只读池分离，纯读查询走 `store.RO()` | 未配置只读地址时回退写池，写后读仍走写池 |
| 迁移 | golang-migrate embed 进二进制，启动自动 apply | schema 版本与二进制同生命周期 |
| Redis 键 | seq / 幂等 / 限流 / presence / 下行回退各司其职 | AOF everysec；DB 唯一约束与行锁作为降级兜底 |
| 对象存储 | 常规上传 + 分片会话，元数据在 PG | S3 兼容端点可替换，业务代码不变 |
| 契约 | REST 实体在 OpenAPI，WS/gRPC 事件在 proto | 二者零重叠，生成物统一由 buf 产出且不可手改 |

## 8. AI 能力集成与治理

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
| RAG 知识库 / 用户自建 Agent | `agentView`（我的 Agent 面板） | 面板 CRUD + 知识库（文本/文档 RAG）；邀请进群后仅结构化 @ 触发群内应答，不做主动行为 | 属主校验；知识按 `agent_id` 隔离；biz 侧 bot 身份 + `group_members` 群成员鉴权；LLM 计费归 Agent 所有者 |
| H5 小游戏 | `gameView` 生成与试玩 | 入队生成、SSE 进度、iframe 试玩 | 产物按属主校验；分享令牌免登录但限流、可撤销 |
| 用量治理 | 管理员面板 | 按用户日聚合 token 成本 | 每日限额以 0 表示不限额，超限返回 402 |
| Agent 评测 | 管理员面板 `/admin/evals` | 内置 30 例质量基准 + 真实 Agent 回归；规则/检索/LLM 裁判量化指标、分类表现、历史运行与逐题证据 | 管理员会话鉴权；biz 带 `X-Agent-Token` 代理 agent-server；评测不占用户额度；无新增必填 Secret（详见 agent-server `docs/技术方案/19-Agent效果评测平台实施记录与验收.md`） |
| 反代 | 同源 `/agent/` `/game/` | nginx 剥前缀、`proxy_buffering off`、长读超时 | 指标端点不对公网暴露，监控直连容器 |

> 上图是历史「统一对话 + game SSE」链路示意；当前用户自建 Agent 已改为面板直连 agent-server API（知识同步摄取）+ biz 群 @ 事件 webhook（`group_mention`，经 Pulsar 异步应答），不再走 `create_run` + SSE。详细架构、BFF `agent_accounts` 身份映射、群邀请权限与关键决策见 agent-server 仓库 `apps/rag-server/docs/架构/05-用户自建Agent与群聊交互架构设计.md`，实现与验收见 `技术方案/18-用户自建Agent实施记录与验收.md`。

## 9. 部署形态与可观测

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

## 10. 可靠性与降级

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
