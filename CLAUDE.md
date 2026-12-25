# our-chat — AI 工作入口

> 全局行为约束见 `~/.claude/CLAUDE.md`。本文件只给：定位 + 服务地图 + 跨服务约束 + Git 规范 + 文档规范 + 各服务入口。
> 跨服务设计/方案与 Agent 架构文档在 **agent-server 仓库** `apps/rag-server/docs/`（索引 `apps/rag-server/docs/README.md`）；当前用户自建 Agent 见 `架构/05-用户自建Agent与群聊交互架构设计.md` 与 `技术方案/18-用户自建Agent实施记录与验收.md`。

## 这是什么
实时 IM + WebRTC 音视频通话。**本项目横跨两个仓库，同属一个项目**：
- `talqora`（本仓）：多语言 monorepo（`biz/`+`gateway/`+`web/`+`mobile-swift/`），分支 `dev`。
- `agent-server`（**独立仓库**）：Python RAG 微服务（`apps/rag-server` + `packages/agent-core`）。

> **两仓属同一项目**：契约统一、分支合并、分支纪律等项目级操作两仓必须同步，勿只动一边、勿遗忘 agent-server。

## 服务地图
| 服务 | 栈 | 说明 |
|---|---|---|
| `biz/` | Go(gin + gRPC edge) + pgx + go-redis | 业务/信令/OAuth IdP/发号，模块化单体、多副本无状态（唯一业务层实现） |
| `gateway/` | Go 1.25 + gorilla/websocket + gRPC + JWT + Prometheus | 长连接网关（见 `gateway/CLAUDE.md`） |
| `web/` | React + Redux Toolkit + antd + 原生 WebSocket + i18next | Web 端（见 `web/CLAUDE.md`） |
| `mobile-swift/` | iOS Swift | 移动端 |
| `agent-server` | Python + FastAPI + SQLAlchemy + Milvus + Pulsar | Agent/RAG 微服务（**独立仓库**，非本仓目录） |

> Node + Socket.io 版业务层（原 `server/`）已于 2026-09 下线并删除。看到任何以它为前提的文档/分支/脚本，一律视为过期。

## 跨服务约束
- **鉴权走 JWKS**：our-chat 自身是 IdP（签发 JWT），下游（agent-server 等）用 JWKS 公钥验签。改鉴权先读 `跨服务鉴权方案/方案D-非对称密钥JWKS.md`。
- **重构分阶段推进**；2026-12 用户自建 Agent 为 clean-slate 改造，旧单助手/群助手/主动引擎相关代码、表、UI 已删除（见 agent-server docs 05/18）；长连接统一走 Go `gateway/`。
- 实时层：客户端经 `gateway/` 原生 WebSocket 接入，上行经 gRPC 双向流到 `biz`，下行经 gRPC 流定向投递、失败回退 Redis pub/sub。
- 消息可靠性/时序见 `docs/架构/消息同步架构分析-为什么不用消息队列-三段式同步与队列边界.md`。

## 代码注释（强制）
- 改代码必须同步维护注释，完整规则见 `docs/prompts/代码注释Prompt.md`（两仓通用；agent-server 侧镜像为 `apps/rag-server/docs/guides/代码注释规范.md`）。
- **核心业务链路**：按业务流程执行顺序用 `前缀-序号`（如 `IM-01`）编号，每块写【执行流程】说明先做什么 → 再做什么 → 为什么；入口文件顶部放索引（序号 → 文件:函数 → 一句话）；有真实隐患写【潜在问题/优化方向】。序号只给核心链路。
- **非核心链路**：非核心函数、代码块、逻辑块（分支/循环/重试降级/事务/数据转换等）也必须写注释——函数头写职责与关键约束，长函数的关键块上方写"这段做什么 + 为什么/边界"，不直观的定义写清含义与取值范围；不占序号，不逐行注释。
- **更新既有代码禁止覆盖旧注释**：先读现有注释（必要时 `git log`/`git blame` 查历史原因），新旧合并——保留仍成立的事实、决策理由与踩坑记录，只修过期部分；行为/契约/执行顺序/并发/性能等实质变更，在注释块追加 `【变更记录】YYYY-MM-DD 改了什么 → 为什么`，不得静默删除历史。

## Git 规范
- **分支合并一律 `git merge --no-ff`**，保留显式 merge commit（集成点拓扑）；**不要 fast-forward 压平**成线性历史，**不要 rebase 改写**已共享提交。
- 特性开发走专用分支（如 IDL→`feat/idl-contracts`、iOS→`ios`），不直接动 `main`/`master`；合并后专用分支可保留。
- 项目级合并（如 IDL）**两仓同步处理**：our-chat 与 agent-server 都要合，别只合一边。
- 不主动 push，除非显式要求。

## 文档规范
技术/设计/方案文档（尤其交付评审的）默认按"深"写，硬性三条：
- **术语详解**：出现的专业名词/缩写给全称 + 通俗解释（必要时配术语表），读者不必另开搜索。
- **原理讲透**：不止"做什么"，要讲"怎么做 / 为什么"——机制如何运作、底层原理、设计动机。
- **方案对比**：列候选方案的 tradeoff（表格优先：维度 × 方案），并说明为何选当前方案。
- 深度给在技术原理与权衡上；不写"大厂比我们强"之类无关营销修饰。
