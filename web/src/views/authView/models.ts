// authView 的简历数据。
//
// 这里**只放结构化双语数据**(姓名 / 工作 / 项目 / 技能),它们本质就是"双语
// 内容"而非"翻译目标",故保持 `{ zh, en }` 形状,由 useLang() 选语言读取。
//
// 纯 UI 文案(按钮、标题、校验提示等)统一在 src/locales/{zh,en}.ts,由
// react-i18next 的 useTranslation('translation', { keyPrefix: 'auth' }) 读取。
//
// 内容对齐最新简历(简历_涂将_v5.docx,2026-11 版)。
import type { AppLang } from '@/i18n';

export interface I18nText { zh: string; en: string }
export type I18nBullets = { zh: string[]; en: string[] };

export const PROFILE = {
  name:   { zh: '涂将', en: 'Tu Jiang' },
  pinyin: 'TU JIANG',
  age:    { zh: '21 岁', en: '21 y/o' },
  school: { zh: '东华理工大学 · 28 届本科', en: 'East China Univ. of Tech · Class of 2028' },
  intent: { zh: '全栈开发 / 后端开发', en: 'Full-stack / Back-end' },
  slogan: { zh: 'Hi!', en: 'Hi!' },
  latest: { zh: '全栈工程师 · 2026.07 — 2026.11', en: 'Full-stack Engineer · 2026.07 — 2026.11' },
  phone:  '+86 185 7919 4952',
  email:  '3235159187@qq.com',
  github: 'fdahk',
  juejin: 'fdahk',
} as const;

export interface WorkItem {
  role:       I18nText;
  company:    I18nText;
  period:     string;
  location:   I18nText;
  highlights: I18nBullets;
  stack:      string[];
}

export const WORKS: WorkItem[] = [
  {
    role:     { zh: '全栈工程师(云渲染)', en: 'Full-stack Engineer (Cloud Rendering)' },
    company:  { zh: '腾讯科技(深圳)有限公司 · IEG 技术公线', en: 'Tencent (Shenzhen) · IEG Tech Group' },
    period:   '2026.07 — 2026.11',
    location: { zh: '深圳', en: 'Shenzhen' },
    highlights: {
      zh: [
        '任务调度公平性:限定用户优先级上限并预留调度窗口,提交时动态提升持有优先帧任务的优先级;task 后处理基于 SMB 文件锁的无锁分解,消除优先帧完成检测的并发死锁,实现「任意作业优先帧恒先于任意作业序列帧」',
        '负责 agent 全部开发:结合业务架构与处理经验设计 agent 系统——规则引擎、Deadline / worker 双源数据获取、基于蓝鲸 Job 平台的 toolUse、RAG 数据飞轮、分析模型设计、部署拓扑与提示词工程',
        'UNC 资源支持:梳理「美术机采集 → 资产清单 → COS 存储 → 调度机同步 → itfs 挂载 → DCC 处理」流水线,迭代三条技术路线后确立最小改动方案;itfs 自挂载设计消除用户资产冲突',
        '客户端日志查看器性能优化:行级虚拟化 ListBox → 自绘 Canvas 虚拟化(布局仅「行数×行高」、绘制只产出视口、按行缓存 + 窗口化淘汰、拖选/全选/复制 O(1));万行日志滚动,平均 FPS 20.4→36.1(+77%)、最低 4.0→7.5(+87.5%)、掉帧率 71.6%→32.6%、GC 减少约 6 倍',
        '渲染缩略图:由资源 COS key 哈希派生 thumb.jpg,数据库零改动,仅新增 thumb 接口即完成需求',
        'DCC 插件开发(Maya / Houdini):节点树解析、依赖树解析、TOP 处理、Deadline 渲染作业编排;Houdini 复用解算/缓存中间节点,减少重复渲染',
      ],
      en: [
        'Scheduling fairness: capped user priority with reserved windows, dynamically boosting jobs holding priority frames at submit; SMB file-lock based lock-free decomposition in task post-processing eliminated concurrency deadlocks, guaranteeing "any job\'s priority frames always beat any job\'s sequence frames"',
        'Sole owner of the agent system: designed from business architecture and ops experience — rule engine, dual-source data (Deadline/worker), toolUse on the BlueKing Job platform, RAG data flywheel, analysis model, deployment topology and prompt engineering',
        'UNC resource support: paved the "artist collection → asset manifest → COS → scheduler sync → itfs mount → DCC processing" pipeline, iterated three technical routes and settled on the minimal-diff one; itfs self-mount design eliminated user asset conflicts',
        'Client log-viewer performance: row-level virtualized ListBox → self-drawn Canvas virtualization (layout driven by rows×height, draws only the viewport, per-line caching + windowed eviction, O(1) drag/select/copy); 10K-line scrolling: avg FPS 20.4→36.1 (+77%), min 4.0→7.5 (+87.5%), dropped-frame rate 71.6%→32.6%, GC ~6× less',
        'Render thumbnails: derived thumb.jpg from the asset COS key hash — zero DB changes, one new thumb endpoint',
        'DCC plugin development (Maya / Houdini): node-tree parsing, dependency-tree parsing, TOP processing, Deadline job orchestration; Houdini reuses solve/cache intermediates to cut redundant rendering',
      ],
    },
    stack: ['C# / WPF', 'Python', 'React', 'Maya / Houdini', 'Deadline', 'MySQL', 'Redis', 'Docker'],
  },
  {
    role:     { zh: '全栈工程师', en: 'Full-stack Engineer' },
    company:  { zh: '北京智源人工智能研究院', en: 'Beijing Academy of AI (BAAI)' },
    period:   '2025.09 — 2026.07',
    location: { zh: '北京', en: 'Beijing' },
    highlights: {
      zh: [
        '移动端(Android / iOS)+ 前端 + 后端全栈:蓝牙管理器、硬件实时定位、可观测性体系、鉴权与账号体系、推送通知、AI 相机、COS 客户端及其他常规业务模块',
        '硬件↔服务端实时定位与电子围栏:裸 TCP 与 MQTTS 双通信链路、基站 / WiFi / 蓝牙多源定位融合、WGS84↔GCJ02 双地图协议坐标变换、平面坐标围栏判定、谷歌/腾讯地图开发',
        '账号与鉴权体系:AuthIdentity 身份模型(可绑定邮箱 / Google / Apple / Facebook / X 等第三方账号)、AT / RT 双 token 权限',
        '对象存储客户端:自研 COS 分片上传器(自适应并发 / 指数退避 / 断点续传),按资源类型与大小做图片/视频压缩并调整超时与分片策略',
        '硬件↔APP BLE 通信:自研二进制协议、串行命令队列、iOS 平台差异化发送优化(丢包)、任务去重、退避重试、连接状态机',
        'SRE 可靠性工程:Prometheus + Grafana 移动端/Web/服务端埋点可视化,飞书异常监控告警,压测脚本维护;独立负责一个 React 网站立项—开发—部署—维护全流程',
      ],
      en: [
        'Full-stack across mobile (Android/iOS), web and backend: BLE manager, hardware realtime locating, observability, auth & accounts, push, AI camera, COS client and other business modules',
        'Device↔backend realtime locating & geofencing: raw TCP + MQTTS dual link, base-station/WiFi/BLE multi-source fusion, WGS84↔GCJ02 coordinate transform, planar geofence checks, Google/Tencent Maps',
        'Auth & account system: AuthIdentity identity model (bindable to email / Google / Apple / Facebook / X), access & refresh token permissions',
        'Object-storage client: self-built COS chunked uploader (adaptive concurrency / exponential backoff / resumable); image & video compression by type and size with tuned timeout & chunking policies',
        'Device↔app BLE: custom binary protocol, serial command queue, iOS-specific send optimization (packet loss), task dedupe, backoff retry, connection state machine',
        'SRE: Prometheus + Grafana dashboards across mobile/web/server, Feishu alerting, load-test script maintenance; sole ownership of a React site from inception to deploy to maintenance',
      ],
    },
    stack: ['Flutter', 'React', 'Node / Express', 'Python / FastAPI', 'TCP / MQTT', 'Redis', 'Prometheus', 'Grafana', 'k6'],
  },
];

export interface ProjectItem {
  name:    I18nText;
  tagline: I18nText;
  detail:  I18nText;
  highlights?: I18nBullets;
  role:    I18nText;
  stack:   string[];
  year:    string;
}

export const PROJECTS: ProjectItem[] = [
  {
    name:    { zh: 'our-chat · 实时 IM + 知识库 AI 助手', en: 'our-chat · Realtime IM + KB AI Assistant' },
    tagline: { zh: '仿微信实时 IM + 知识库 AI 助手:Go 长连接网关、单机多副本无状态业务层、React 前端,单机支持 1 万连接', en: 'A WeChat-style realtime IM + personal-knowledge assistant: Go long-connection gateway, multi-replica stateless business tier, React front-end — 10K connections on a single box' },
    detail: {
      zh: '全栈系统:Go 长连接网关 + 无状态业务层 + React Web + iOS 端;消息链路、自建 OAuth2.1/OIDC IdP、ReAct Agent、RAG 摄入、压测体系全部自研,架构演进由实测压测数据驱动。',
      en: 'A full-stack system: Go long-connection gateway + stateless business tier + React web + iOS. The messaging path, self-built OAuth2.1/OIDC IdP, ReAct agent, RAG pipeline and load-testing harness are all built from scratch; the architecture evolved under measured load-test data.',
    },
    highlights: {
      zh: [
        'IM 系统设计(Go 全栈实时层):客户端 WS→gateway(原生 WebSocket + JWT 验签)→gRPC 双向流(每副本 4 流、userId 哈希分片、in-flight 背压、同帧去重)→业务层→ack 原路返回;seq 发号/幂等/限流/通话态/presence 外置 Redis/PG,副本任意水平扩缩容;下行按 presence 定向直发(>99.99%),pub/sub 兜底不丢帧;WebRTC 通话:WS 信令 + Redis 状态机 + 12s grace 重连 + Lua 原子忙线裁决 + TURN 兜底',
        '系统优化:Redis INCR 发号(启动装载 + 60s checkpoint + 失联降级 DB + 防回卷)、四级进程内缓存、幂等键 SET NX、messages 哈希 64 分区、读写分离、群扇出 Pipeline 批量 PUBLISH、keepalive 修复(5min→20s)、双副本 + health + failover、热点限流(fail-open)、json.Valid 替代全量解析;实测 3000 msg/s:错误率 79.9%→0%、p99 2086ms→61ms、群扇出 span p99 111ms→1ms',
        '账号与鉴权(自建 OAuth2.1/OIDC IdP):授权码 + PKCE S256、Discovery、JWKS 分发(RS256)、AT/RT/ID Token 签发、refresh token 轮换 + 重用检测;跨服务鉴权:前端会话铸 agent-server 范围 token,agent-server 用 JWKS 验签,两端解耦独立扩缩容,联邦身份按 (iss, sub) 映射',
        'Agent 微服务 RAG:双进程同代码库(rag-http FastAPI + SSE / rag-worker Pulsar 消费)+ agent-core 共享库,Docker Compose 全栈(自建 Pulsar/Milvus,对象存储接腾讯 COS);自建 ReAct 循环 + 四工具 function calling,工具异常包成 observation 自纠、MAX_ITERATIONS 防失控、参数 JSON 兜底;事件溯源:先落库再广播,断线按事件序列号经 SSE 回放;摄入 pdf/docx/html→递归切分→批量 embedding→PG + Milvus 双写,重试幂等 + 多租户过滤',
        '工程治理:Protobuf 单一契约源,buf 生成 TS/Go/Python 多端类型,发布 @talqora/agent-contracts,CI 校验生成物零漂移;大文件上传 MD5 秒传 + S3 multipart + 断点续传(只补缺片);nginx 同源反代 + Docker + GitHub Actions CI/CD;前端路由懒加载、草稿态下沉隔离重渲染、会话列表记忆化、RUM(web-vitals + 实时消息 RTT 打点)',
      ],
      en: [
        'IM design (all-Go realtime tier): client WS → gateway (raw WebSocket + JWT) → gRPC bidi streams (4 streams/replica, userId-hash sharding, in-flight backpressure, same-frame dedupe) → business tier → ack back along the same path; seq/idempotency/rate-limit/call/presence externalized to Redis/PG for horizontal scaling; downlink routed directly by presence (>99.99%), pub/sub fallback with zero frame loss; WebRTC calls: WS signaling + Redis state machine + 12s grace reconnect + Lua atomic busy arbitration + TURN fallback',
        'System optimization: Redis INCR sequencing (boot load + 60s checkpoint + DB fallback + anti-regression), 4-tier in-process caches, SET NX idempotency keys, 64-way hash-partitioned messages, read/write split, pipelined group fan-out PUBLISH, keepalive fix (5min→20s), dual replicas + health + failover, hot-path rate limiting (fail-open), json.Valid instead of full parse; measured at 3000 msg/s: error rate 79.9%→0%, p99 2086ms→61ms, group fan-out span p99 111ms→1ms',
        'Auth (self-built OAuth2.1/OIDC IdP): auth code + PKCE S256, Discovery, JWKS (RS256), AT/RT/ID token issuance, refresh-token rotation + reuse detection; cross-service auth: session mints an agent-server-scoped token verified via JWKS — decoupled, independently scalable; federated identities keyed by (iss, sub)',
        'Agent microservice RAG: two processes sharing one codebase (rag-http FastAPI + SSE / rag-worker Pulsar consumer) + agent-core shared lib, full stack on Docker Compose (self-hosted Pulsar/Milvus, Tencent COS storage); from-scratch ReAct loop + 4-tool function calling, tool errors wrapped as observations for self-correction, MAX_ITERATIONS guard, lenient JSON parsing; event sourcing: persist-then-broadcast, replay over SSE by sequence number after disconnects; ingestion pdf/docx/html → recursive chunking → batched embedding → PG + Milvus dual write, idempotent retries + multi-tenant filtering',
        'Engineering governance: Protobuf single contract source, buf-generating TS/Go/Python types, publishing @talqora/agent-contracts with CI drift checks; large-file upload: MD5 instant dedupe + S3 multipart + resumable (send only the gaps); same-origin nginx reverse proxy + Docker + GitHub Actions CI/CD; front-end: lazy routes, draft-state push-down, memoized conversation list, RUM (web-vitals + realtime message RTT)',
      ],
    },
    role:  { zh: '独立开发', en: 'Solo' },
    stack: ['Go', 'TypeScript', 'React', 'Redux Toolkit', 'gRPC / Protobuf', 'Python / FastAPI', 'PostgreSQL', 'Redis', 'Pulsar', 'Milvus', 'Docker', 'Nginx'],
    year:  '2025 — 2026',
  },
];

export interface SkillGroup { title: I18nText; items: string[] }

export const SKILLS: SkillGroup[] = [
  {
    title: { zh: '用户端', en: 'Client' },
    items: ['Vue', 'React', 'Flutter (iOS / Android)', 'Uniapp', 'TypeScript'],
  },
  {
    title: { zh: '服务端', en: 'Server' },
    items: ['Go (Gin)', 'Node (Express)', 'Python (FastAPI / Flask)'],
  },
  {
    title: { zh: '工程技术', en: 'Tooling' },
    items: ['Git', 'Docker', 'Nginx', 'Linux', 'Shell'],
  },
  {
    title: { zh: 'DB 与数据中间件', en: 'Data & Middleware' },
    items: ['MySQL', 'PostgreSQL', 'Redis', 'Neo4j', 'Pulsar', 'Kafka'],
  },
];

// 给定当前语言,从 `{ zh, en }` 双语数据里挑出对应版本。
export function pick<T>(lang: AppLang, k: { zh: T; en: T }): T {
  return lang === 'zh' ? k.zh : k.en;
}
