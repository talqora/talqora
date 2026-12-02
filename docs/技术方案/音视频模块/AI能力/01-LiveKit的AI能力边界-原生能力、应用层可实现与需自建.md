# 01 · LiveKit 的 AI 能力边界：原生能力、应用层可实现与需自建

> 本章版本：LiveKit 官方文档（2026-12 查阅）、官方博客《推出 LiveKit 推理服务》（2025-10-01）、项目固定版本 `livekit/livekit-server:v1.13.11` / `livekit-client ^2.25.0`，以及本仓库代码与 `docker/` 配置。
> 本章目标：读完能回答 ① LiveKit **到底提供了哪些 AI 能力**（哪些是 server 内置、哪些是独立 SDK 进程、哪些是付费 Cloud 专属）；② 作为应用层，拿这些能力**能拼出哪些功能**；③ 哪些功能 LiveKit **不提供甚至架构上做不到**，必须我们自己实现或换方案。
> 本章定位：`音视频模块/AI能力` 第 1 篇。机制科普见 [技术细节/LiveKit/07 Agents 与 AI 实时参与者](../../技术细节/LiveKit/07-Agents与AI实时参与者.md)，本项目会议落地见 [08 本项目落地映射](../../技术细节/LiveKit/08-本项目落地映射与踩坑.md)，模块边界见 [架构/09 篇](../架构/09-音视频模块边界与协作全景.md)，通用术语见 [架构/00.1 术语速查表](../架构/00.1-术语速查表-从零读懂本系列.md)。
> 证据分级沿用全系列：**A** = 官方文档 / 源码 / 标准，**B** = 本仓库代码与配置事实，**C** = 估算或推断。

**大白话开场**：把 LiveKit 想成「一间会议室 + 一条电话线」，不要把它想成「一个大脑」。它提供的是让 AI **坐进房间的席位、耳朵、嘴巴和通行证**：AI 可以像普通参会者一样订阅别人的麦克风、发布自己的声音、收发文字；房间、权限、弱网传输、断线重连都替你做好了。但**模型、知识库、记忆、业务规则、字幕 UI、会议纪要、内容审核、账单，一个都不在里面**——这些要么自己接第三方，要么自己写。所以「LiveKit 的 AI 能力」这个说法本身就容易误导：准确说法是 **LiveKit 提供了一套「让 AI 进房间」的实时基础设施 + 一个开源的语音 AI 编排框架**，智能本身来自外部模型。

---

## 0. 先列全：本文覆盖的环节

| # | 环节 | 性质 | 展开位置 |
|---|---|---|---|
| ① | 术语白话表（第一次读必看） | 基础 | §1 |
| ② | 三层能力模型：谁提供什么 | 框架 | §2 |
| ③ | LiveKit 原生 AI 能力清单，按「谁跑、自托管有没有」分 | 主线 | §3 |
| ④ | 自托管 vs Cloud 官方对照 | 主线 | §3.2 |
| ⑤ | 应用层可实现的 10 类功能场景矩阵 | 主线 | §4 |
| ⑥ | 一条最小链路的原子步骤（会议实时字幕） | 实操 | §4.2 |
| ⑦ | 官方不提供、需自建或外接的能力缺口账 | 主线 | §5.1 |
| ⑧ | 架构上做不到、必须换方案的结构性边界 | 异常 + 边界 | §5.2 |
| ⑨ | 本项目现状、落地路线与第一个实验 | 实操 | §6 |
| ⑩ | 决策速查、自检、来源 | 收尾 | §7–§9 |

**未展开声明**：各模型 provider 的延迟与价格、轮次检测算法内部、MCP 工具实现细节、LiveKit Cloud 计费细则、Agent SDK 的逐行代码。本文只回答「能力边界」，不写接入教程；具体 API 以官方文档为准。

---

## 1. 读前术语速查：本篇出现的所有黑话

> 你上次提的问题就是「术语不解释看不懂」，所以这一节放在最前面。全系列通用词（peer、allocation、ICE、STUN、TURN、SDP 等）见 [架构/00.1](../架构/00.1-术语速查表-从零读懂本系列.md)，本节只补 AI 与房间侧的词。**遇到不认识的词随时回来查。**

### 1.1 房间与传输

| 词 | 大白话 | 在本项目里 |
|---|---|---|
| **Room**（房间） | 一次实时会话的容器 | LiveKit 会议房间，业务侧用 `conf:room:*` Redis 键管名单 |
| **Participant**（参与者） | 房间里的一员，**可以是人、浏览器、电话，也可以是程序** | 会议里的真人；AI 若要进来，也是一名 participant |
| **Track**（轨道） | 一条音频流或视频流 | 麦克风轨、摄像头轨；AI 订阅音轨、发布合成音轨 |
| **SFU** | 只转发媒体包、不解码不混流的服务器 | `livekit-server` 容器；**它听不懂内容** |
| **信令 / 媒体** | 「商量怎么连」的文本 /「真正的音视频包」 | 信令走 `wss /livekit/rtc`，媒体走 `UDP 7882` |
| **JWT**（令牌） | 一张写明「你能进哪个房间、能发什么」的签名门票 | `biz/internal/service/livekit.go` 自签 HS256，15 分钟有效 |
| **Webhook** | 房间事件发生后，LiveKit 主动回调业务接口 | 本项目**尚未实现**接收与对账 |
| **P2P** | 两个浏览器直连，媒体不经过服务器 | 本项目 **1v1 通话**走这条，媒体不进 LiveKit |
| **E2EE** | 端到端加密，连 SFU 都看不到明文 | 官方支持，但与服务端 AI 冲突，见 §5.2 |

### 1.2 AI 管线

| 词 | 大白话 |
|---|---|
| **Agent**（智能体） | 一段跑在服务器上的程序，以 participant 身份进房间，能听、能说、能发文字 |
| **STT / ASR** | 语音转文字，把用户说的话变成文本 |
| **LLM** | 大语言模型，负责理解和生成回复 |
| **TTS** | 文字转语音，把回复念出来 |
| **VAD** | 判断「现在有没有人在说话」 |
| **turn detection**（轮次检测） | 判断「这句话说完了没有」，决定该不该轮到 AI 回答 |
| **barge-in / 打断** | 用户中途插话，要立刻停掉 AI 上一句的播放并清空缓冲 |
| **RealtimeModel** | 端到端的实时语音/多模态模型，一条模型直接「听→答」，不必串 STT-LLM-TTS |
| **function calling / tool** | 模型说「我要调一个函数」，例如查订单、改会议状态；LiveKit 可把工具调用转发给前端 |
| **MCP** | 一种让模型自动发现并调用外部工具的通用协议 |
| **RPC / text stream / byte stream** | 房间内：调用对方的方法并等回应 / 发一串文本 / 发二进制；字幕与「流式 LLM 输出」走这些通道 |
| **RAG** | 先去知识库检索资料，再让模型基于资料回答；**不是模型自带能力** |
| **embedding / 向量库** | 把文本变成数字向量存起来，用于相似度检索；本项目外部 `agent-server` 用 Milvus |
| **speaker diarization** | 说话人分离：「这句话是谁说的」，会议纪要要用到 |
| **幻觉** | 模型编造不存在的事实，需要靠检索、引用与评测约束 |

### 1.3 工程与产品

| 词 | 大白话 |
|---|---|
| **worker / agent server** | 常驻进程，等着被派活；收到任务后开一个 job 子进程进房间 |
| **dispatch**（派发） | 「这个房间需要哪个 Agent」的决定，默认每个新房间触发一次 |
| **job** | 一次 Agent 运行实例，真正进房间的那个进程 |
| **AgentSession** | Agents 框架的编排器：收集输入、管管线、调 LLM、发输出、发事件 |
| **Agent Builder** | 浏览器里不写代码搭一个语音 Agent，**Cloud 专属** |
| **Inference**（LiveKit 推理服务） | 官方统一模型网关：一把 LiveKit 密钥调用多家 STT/LLM/TTS，**Cloud 专属** |
| **Egress / Ingress / SIP** | 把房间录下来或推出去 / 把外部流引进来 / 接电话网络；都是**独立部署的服务**，不在 server 里 |
| **Egress 录制** | 把房间内容导出成 MP4/HLS 或推 RTMP；服务端 AI 之外最常见的「离线处理」入口 |
| **SLA** | 服务可用性承诺；自托管没有，Cloud 给 99.99% |

---

## 2. 三层能力模型：先把「谁提供什么」切开

```mermaid
flowchart TD
    subgraph L3["L3 应用层 我们自己写"]
        U1["字幕 UI 与纪要页面"]
        U2["知识库 记忆 业务规则"]
        U3["审核 计费 存储 权限"]
    end
    subgraph L2["L2 AI 框架与旁路服务 独立进程"]
        A1["Agents SDK 与 worker"]
        A2["STT LLM TTS 模型"]
        A3["Egress Ingress SIP"]
    end
    subgraph L1["L1 房间与传输 livekit-server 内置"]
        R1["Room Participant Track"]
        R2["WebRTC 与弱网适应"]
        R3["JWT 权限 与 dispatch"]
        R4["文本流 字节流 RPC"]
    end
    L3 --> L2 --> L1
    A1 -.->|"以 participant 身份加入"| R1
    A2 -.->|"HTTP 或 WS 调用"| A1
    U2 -.->|"工具调用 或 检索"| A1
```

| 层 | 谁跑 | 提供什么 | 不提供什么 |
|---|---|---|---|
| **L1 房间与传输** | `livekit-server`（Go/Pion，本项目唯一在跑的 LiveKit 容器） | 房间模型、participant、track、JWT、订阅选层、弱网适应、重连、data/RPC、agent dispatch 触发 | **不解码媒体、不跑模型、不理解业务身份** |
| **L2 AI 框架与旁路服务** | 独立 Python/Node 进程、Egress/SIP 容器、外部模型 API | Agents SDK 的管线编排、轮次检测、打断、插件适配；录制与外部流；电话接入 | **模型本身、知识数据、账号密钥与账单** |
| **L3 应用与产品** | 我们的 `web` / `biz` / 外部 `agent-server` | 字幕、纪要、翻译、问答、审核、权限、计费、UI、存储、评测 | 传输与实时性（复用 L1） |

> **★ 关键理解点**：`livekit-server` 里**没有一个叫「AI」的模块**。所谓「LiveKit 的 AI 能力」，是「L1 把 AI 当成普通参会者」+「L2 有一套开源框架帮你编排」+「L3 你自己接模型写业务」三件事叠出来的。混淆这三层，就会误以为「部署了 LiveKit 就有 AI 字幕和纪要」。

---

## 3. LiveKit 原生提供了哪些 AI 能力

### 3.1 能力账：按「谁跑 / 自托管有没有」分类

以下均为官方事实（A）。「自托管」一列对照本项目形态（单容器 `v1.13.11`，无 Cloud）。

| 能力 | 属于哪层 | 自托管 | Cloud | 说明 |
|---|---|---|---|---|
| **AI 作为 participant 进房间** | L1 + Agents SDK | ✅ | ✅ | 任何 Python/Node 程序都能成为房间里的完整实时参与者；SFU 不需要为 AI 改一行转发逻辑 |
| **agent dispatch / job / agent server** | L1 + SDK | ✅ | ✅ | 默认每个新房间派发一次；server 负责生命周期、负载均衡、优雅关闭、K8s 兼容 |
| **令牌里指定 Agent**（`RoomAgentDispatch`） | L1 | ✅ | ✅ | 房间首次创建时按 `agentName` 显式派发，与本项目同一套 JWT 契约 |
| **AgentSession 编排器** | SDK | ✅ | ✅ | 收集输入、管管线、调 LLM、发输出、发 `conversation_item_added` 等事件 |
| **STT → LLM → TTS 流式管线** | SDK | ✅ | ✅ | 官方明确列为框架解决的核心挑战 |
| **VAD / 轮次检测 / 打断处理** | SDK | ✅ | ✅ | 含自研轮次检测模型、多语言模型、降噪、预生成降延迟等选项 |
| **RealtimeModel 与多模态** | SDK | ✅ | ✅ | 语音、文本、视觉；视频输入默认关闭，开启后按说话时约 1 fps 采样 |
| **tool use / MCP / 前端 RPC 工具** | SDK + L1 | ✅ | ✅ | 工具可转发到前端执行；文本流可承载「流式 LLM 响应」，RPC 承载「AI Agents 的工具调用」 |
| **多 Agent 交接 / workflows / tasks** | SDK | ✅ | ✅ | 复杂流程拆成多个 Agent，官方有餐厅多 Agent 示例 |
| **官方插件生态** | SDK | ✅ | ✅ | 20+ STT 提供商、LLM/TTS/虚拟形象插件；**但需自己注册账号、保管密钥、承担计费** |
| **会话事件、transcript、trace、音频录制** | SDK | ✅ | ✅ | 本地可用 `session.history` 与事件收集；Cloud 另有整合时间线的 Agent insights |
| **单元测试 / Agent Console 调试** | SDK/CLI | ✅ | ✅ | pytest / Vitest 写轮次断言，CLI console 模式连本地 Agent |
| **Egress 录制 / Ingress 外部流 / SIP 电话** | 旁路独立服务 | ✅ 需另部署 | ✅ 已包含 | 自托管官方文档明确「必须单独部署 Egress」；SIP 也是独立服务 |
| **Agent Simulations（自动评测）** | Cloud | ❌ | ✅ | LLM 扮演用户、judge 打分，在 Cloud 并行跑 |
| **Agent Builder（无代码搭 Agent）** | Cloud | ❌ | ✅ | 官方对照表明确「自托管：不支持」 |
| **LiveKit Inference（统一模型网关）** | Cloud | ❌ | ✅ | 官方对照表写「内置推理：自托管不支持，Cloud 包含」 |
| **托管扩缩容 / 仪表板 / SLA** | Cloud | ❌ | ✅ | 自托管为「自定义/外部」遥测、单宿主 SFU、无可用性保证 |

> 术语提醒：**Inference** 是 2025-10-01 发布的模型网关，用一把 LiveKit API key 调多家 STT/LLM/TTS，省去逐家注册与配额管理，按各 provider 按需价计费；**插件**则是 SDK 里的适配器，仍要你自己的 provider 账号和 API key。两者不是一回事（A，官方博客与 STT 模型页）。

### 3.2 自托管 vs Cloud 的官方对照（节选，A）

| 项 | 自托管（本项目） | LiveKit Cloud |
|---|---|---|
| 实时媒体（音频、视频、数据） | 完全支持 | 完全支持 |
| Egress / Ingress | 完全支持（**要单独部署**） | 完全支持（已包含） |
| SIP 与电话 | 完全支持（**要单独部署**） | 完全支持，含托管电话号码 |
| Agents 框架 | 完全支持（**自己跑 worker**） | 完全支持，含托管 Agent |
| Agent Builder | **不支持** | 包含 |
| 内置推理（Inference） | **不支持** | 包含 |
| 分析与遥测 | 自定义/外部 | Cloud 仪表板 + Agent insights |
| 房间连接模型 | 每个房间一个服务器 | 每个用户连最近边缘 |
| 每房间最大用户数 | 约 3000 | 无限制 |
| 正常运行时间保证 | 无 | 99.99% |

**结论**：本项目是自托管，所以「AI 能力」的可选项 = Agents SDK + 自己部署的 worker + 自己的模型账号 + 自己部署的 Egress/SIP；**Builder、Inference、托管扩缩容、评测与洞察面板都用不了**，要自己找替代。

### 3.3 三条容易被误读的边界

1. **「官方支持某模型」≠「官方提供该模型」**。插件只是适配层，官方 STT 页明确写：「这些插件需要您自行向提供商进行身份验证……您有责任设置自己的帐户并管理自己的计费和凭据」。
2. **「框架内置轮次检测」≠「不需要模型」**。VAD/轮次检测模型是框架附带的小模型，但真正回答问题的 LLM、转写与合成仍来自外部。
3. **「Cloud 能力」≠「开源 server 能力」**。Builder、Inference、Simulations 是商业服务；自托管看得到文档、用不上服务。

> **★ 关键理解点**：官方给的是**「传输 + 编排 + 生态适配」**，不是「智能」。智能的全部成本（模型账号、token 费用、GPU、数据、评测）仍在我们这边。

---

## 4. 作为应用层，能基于 LiveKit 实现哪些功能

「基于」的含义：复用 L1 的房间、轨道、令牌、data/RPC、弱网传输，复用 L2 的管线编排；**功能本身由我们自己组装**。

### 4.1 场景矩阵

| # | 功能 | 复用 LiveKit 的什么 | 自己要写 / 接什么 | 主要难点 | 本项目适配度 |
|---|---|---|---|---|---|
| 1 | **房间内语音助手 / AI 客服** | participant、订阅音轨、发布音轨、dispatch | Agent 逻辑、提示词、LLM、TTS/STT 账号、业务工具 | 轮次与打断体验、首包延迟 | ✅ 会议分支可做 |
| 2 | **实时字幕** | Agent 订阅每人音轨；文本流 / 数据通道下发 | STT、字幕 UI、说话人标注、时间戳对齐 | 多人混音与说话人分离、延迟 | ✅ 最值得先做 |
| 3 | **会议纪要 / 待办提取** | `session.history`、transcript 事件、Egress 录制 | LLM 摘要、结构化抽取、落库、权限与展示 | 幻觉、责任归属、谁可见 | ✅ 可离线做 |
| 4 | **实时翻译 / 同传** | 管线里插入翻译节点，发布译文音轨或字幕 | 翻译模型、术语表、双语 UI | 延迟叠加、语种识别 | ⚠️ 成本较高 |
| 5 | **AI 面试官 / 陪练 / 问答机器人** | 同一房间、data/RPC、工具调用 | 题库与评分、流程状态机、报告 | 评分可信度、防作弊 | ✅ 场景清晰 |
| 6 | **电话机器人（呼入/呼出）** | SIP 服务 + Agent + dispatch | 独立部署 SIP、号码、IVR、DTMF、话术 | 电话网互通、合规录音 | ⚠️ 需新建旁路服务 |
| 7 | **数字人 / 虚拟形象** | Agent 发布视频轨 | avatar 插件、形象渲染、唇形同步 | 算力、视频轨带宽 | ❌ 暂不建议 |
| 8 | **视觉理解（看屏幕共享/摄像头）** | 视频轨订阅 + 帧采样 | 视觉模型、采样策略、隐私提示 | 帧率与成本、敏感信息 | ⚠️ 合规优先 |
| 9 | **质检 / 合规 / 情绪分析** | transcript、Egress 录音、Webhook | 规则引擎或模型、告警、审计留痕 | 准确率、误报、数据合规 | ✅ 可离线做 |
| 10 | **会中知识问答（接现有 RAG）** | AI participant + RPC/工具调用 | 把外部 `agent-server` 的检索接口包成 tool | 跨仓鉴权、延迟、上下文隔离 | ✅ 复用已有资产 |
| 11 | **AI 旁听 / 助教（只听不说）** | 只订阅、不发布 | 触发规则、摘要推送 | 不打扰、不占发言人名额 | ✅ 成本低 |

官方自己列出的用例也落在这些范围：多模态助手、远程医疗、呼叫中心、实时翻译、NPC、机器人，以及餐厅多 Agent、公司目录、管道翻译器等 recipes（A）。

### 4.2 一条最小链路的原子步骤：会议实时字幕

以「不改动 LiveKit server、只新增一个 worker」为例，拆到能照着执行的粒度：

| 步 | 动作 | 用到什么 | 产出 |
|---|---|---|---|
| 1 | 业务侧创建会议房间，签发用户 JWT | `IssueLiveKitToken`（本项目已有） | 用户入会 |
| 2 | 通过 dispatch 规则给该房间派发字幕 Agent | `RoomAgentDispatch` 或默认新房派发 | 一个 job 启动 |
| 3 | job 以 participant 身份加入房间 | Agents SDK / `rtc_session` | 房间里多一个「隐形参会者」 |
| 4 | 订阅房间内所有人的音频轨 | `RoomIO` / 自定义 participant 选择 | 音频帧流 |
| 5 | 逐人做 STT 流式转写 | STT 插件或自建 STT 节点 | 带时间戳的文本片段 |
| 6 | （可选）做说话人分离与过滤 | 自己实现/第三方 | 「谁说的」 |
| 7 | 用文本流按主题发回前端 | L1 text stream / data packet | 字幕事件 |
| 8 | 前端订阅主题并渲染 | `livekit-client` 现有 Room 连接 | 画面上的字幕 |
| 9 | 会话结束收 `session.history` | SDK 事件 | 完整 transcript |
| 10 | 落库、摘要、权限控制 | 我们自己的 `biz` / `agent-server` | 纪要与回放 |

```mermaid
flowchart LR
    U["参会者麦克风"] --> R["LiveKit 房间"]
    R -->|"订阅音轨"| J["字幕 Agent job"]
    J --> S["STT 流式转写"]
    S -->|"文本流按主题"| R
    R -->|"同一条 Room 连接"| W["前端字幕 UI"]
    J -.->|"会话结束"| H["session.history"]
    H --> B["biz 落库与摘要"]
```

> 注意第 7 步：**字幕文本走的仍是 LiveKit 房间的数据通道**，不需要新建一条 WebSocket；这正是「AI 是 participant」带来的红利（A，官方《数据概览》把「流式 LLM 响应」列为文本流的用例）。

### 4.3 复用本项目已有资产的两条捷径

- **知识问答**：`web/src/views/agentView/` 与 nginx `/agent/` 反代后面是外部 `agent-server`（RAG + Milvus + OpenAI 兼容 LLM），把它包成 Agent 的一个 tool，就能让会议里的人直接问知识库（B）。但两套链路目前**互不调用**，需要新增鉴权与超时控制。
- **计费与审计**：项目已有 `agent-token` RS256 跨服务令牌与 `/api/internal/billing/*` 端点（B），AI 会话若要按量计费可沿用，不必另起炉灶。

---

## 5. 哪些 LiveKit 不支持、必须自己实现或外接

这一节分两类：**能力缺口**（官方没做，我们补）与**结构性边界**（架构决定做不到，只能换方案）。

### 5.1 能力缺口账

| 类别 | LiveKit 不提供什么 | 为什么 | 我们要做什么 | 本项目现状（B） |
|---|---|---|---|---|
| **模型与算力** | 不托管 LLM/STT/TTS 权重、不提供 GPU、自托管无 Inference | 它只做传输与编排 | 自申请 provider 账号密钥，或自建 vLLM/Ollama 等 OpenAI 兼容端点 | 无任何模型密钥环境变量；只有外部 `agent-server` 的 LLM |
| **知识与记忆** | 无知识库、RAG、向量检索、长期记忆与持久化 | 属于业务数据 | 检索服务、会话历史落库、用户画像、上下文裁剪 | `agent-server` 有 RAG/Milvus，但**与音视频零调用** |
| **业务身份与权限** | 不认用户体系、群成员、角色；只验 JWT | 权限归业务 | 谁能开 AI、谁能看字幕/纪要、数据归属、审计 | `biz` 有群成员校验与 Redis 房间状态 |
| **内容安全** | 无内容审核、敏感词、合规留痕、免责提示 | 属产品合规 | 审核链路、脱敏、告知同意、保留策略 | 未实现 |
| **产品化能力** | 无字幕 UI、纪要编辑器、待办抽取、翻译术语表、回放页面 | 属前端与业务 | 全部自研 | 会议 UI 只做宫格与轨道适配 |
| **存储与回放** | 不存录音/转写；Egress 输出到**我们自己的**存储桶 | 官方明确不代管数据 | 对象存储、索引、生命周期、回放权限 | 录制与回放均未实现（[会议/11 篇](../会议/11-录制与屏幕共享-能力边界与演进.md)） |
| **可观测与评测** | 自托管无洞察面板、无 SLA；评测的 Simulations 是 Cloud | 商业服务 | 自建 transcript/trace/metrics 收集、评测集、回归测试 | 仅有基础 Prometheus，无媒体质量 QoE |
| **成本治理** | 不替你控制 token/并发费用 | 账单在 provider | 配额、限流、按会话核算、熔断 | 有 token 计费端点，但未接语音 AI |
| **说话人分离** | 不是内置产品功能 | STT 只给文本 | 自己按音轨/身份归属，或接 diarization 服务 | 未实现 |

### 5.2 结构性边界：不是「还没做」，是设计上做不到

| # | 边界 | 后果 | 可选的解法 |
|---|---|---|---|
| 1 | **SFU 只转发、不解码**（[技术细节/03 篇](../../技术细节/LiveKit/03-媒体转发-simulcast与自适应选层.md)） | 不能让服务器「看懂画面」「烧字幕进视频」「合成一张带字幕的画面」 | ① AI 作为 participant 订阅流；② Egress 录下来离线处理；③ 另上 MCU/合成服务 |
| 2 | **1v1 是 P2P，媒体根本不进 SFU**（[架构/13 篇](../架构/13-路线A-1v1-P2P直连-原子流程与连接数瓶颈.md)） | **AI 无法旁听或参与 1v1 通话**，这是本项目最大的落地障碍 | ① 把 1v1 迁进 LiveKit 房间（放弃 P2P 零成本）；② 只在端侧做 AI（浏览器本地 STT）；③ 明确 AI 功能只支持多人会议 |
| 3 | **E2EE 与服务端 AI 天然冲突**（官方《加密概述》，A） | 启用 E2EE 后媒体与数据通道对 SFU 全是密文，Agent 听不懂；密钥由应用自己生成分发，LiveKit 不存储不传输 | ① 放弃 E2EE；② 把房间密钥安全下发给 Agent；③ 改为端侧 AI。**信令与 API 本身不是 E2EE**（TLS 加密但服务器可读） |
| 4 | **Agent 也是 participant** | 占房间名额、占订阅/发布带宽、受令牌有效期约束；本项目容量视频 16 / 语音 30 | 容量公式里加 1；只读 Agent 只订阅不发布；令牌续期要先补 |
| 5 | **单房间落在单节点**（自托管「每房间一个服务器」） | AI 不能天然跨房间、跨节点聚合；房间规模约 3000 上限 | 业务层聚合，或上 Cloud 的全局网状 SFU |
| 6 | **WebRTC 只解决传输抖动** | 模型推理、TTS 首包延迟仍由 provider 决定，框架不给延迟保证 | 选型压测、预生成、就近部署模型 |
| 7 | **旁路服务默认不存在** | Egress/Ingress/SIP 不会因为装了 LiveKit 就自动可用 | 单独部署容器 + Redis + 存储桶 + 端口与配置 |
| 8 | **Webhook 不是状态同步** | 房间/参与者事件不会自动写进业务 Redis，两个真相源会漂移 | 幂等消费 Webhook + 超时回收（[会议/02 篇](../会议/02-房间状态一致性-控制面与SFU对账.md)） |

> **★ 关键理解点（反向）**：第 2、3 条决定了「AI 能落在哪条产品线上」。本项目 1v1 走 P2P、会议走 SFU，所以 **AI 能力天然只能落在会议分支**；想给 1v1 加 AI，代价是改媒体拓扑，不是加一个 worker 就完事。

### 5.3 反事实：如果误以为「LiveKit 自带 AI」会怎样

1. 按「部署完就有字幕」排期 → 上线发现没有 worker、没有 STT 账号、没有字幕 UI。
2. 以为 Cloud 文档里的 `stt="assemblyai/universal-streaming:en"` 能直接跑 → 自托管没有 Inference，这行会去连 Cloud 网关，必须改用自己的 provider 密钥。
3. 以为 Agent 能读 1v1 通话 → 媒体在 P2P 链路上，Agent 连订阅对象都没有。
4. 开了 E2EE 再上会议纪要 → 服务端只拿到密文。

---

## 6. 回到本项目：现状、路线与第一个实验

### 6.1 现状事实（B，全部来自仓库）

| 项 | 事实 | 位置 |
|---|---|---|
| LiveKit 版本 | prod `v1.13.11`，客户端 `livekit-client ^2.25.0` | `docker/docker-compose.prod.yml:180-203`、`web/package.json` |
| 控制面 | 业务 WS `conf:*` → biz 校验成员/容量 → 签发 15 分钟 HS256 JWT → `conf:joined` 下发 `livekitUrl + token` | `biz/internal/service/livekit.go:48-71`、`biz/internal/realtime/conferenceRelay.go:89-99` |
| 媒体面 | 浏览器 `wss /livekit/rtc` 连信令，`UDP 7882` 直连媒体，不经 nginx/biz | `docker/nginx/conf.d/default.conf:85-103` |
| 容量 | 视频 16 / 语音 30，按产品目标收敛 | `biz/internal/service/conference.go:34-38` |
| 1v1 | P2P 优先、失败转 coturn，媒体不进 LiveKit | `web/src/utils/webrtc.ts`、`web/src/hooks/useCall.ts` |
| **AI 落地** | **零实现**：无 agent worker、无 `livekit-agents` 依赖、无 STT/TTS/LLM SDK、无模型密钥环境变量、无字幕/转写/纪要代码 | 全仓库检索 |
| **旁路服务** | Egress / Ingress / SIP / Webhook 接收端**均未部署** | `docker/`、`biz/` |
| 已有的 AI | 独立的 RAG 助手接入层（`agentView`、`/agent/` 反代、`agent-token`、billing），服务本体在外部 `agent-server` 仓库，与音视频无调用关系 | `web/src/views/agentView/`、`biz/internal/oauth/handlers.go:734-766` |

一句话：**本项目的 AI 与音视频目前是两条平行线，LiveKit 侧一个 AI 进程都没有。**

### 6.2 分阶段路线（建议）

```mermaid
flowchart TD
    S["现状 会议可用 无 AI"] --> P0["P0 补基础闭环"]
    P0 --> P01["Webhook 对账 与 令牌续期"]
    P0 --> P02["明确 AI 只支持会议分支"]
    P01 --> P1["P1 低风险 AI 实验"]
    P02 --> P1
    P1 --> P11["实时字幕 只订阅 不发布"]
    P1 --> P12["离线纪要 用 transcript"]
    P11 --> P2["P2 双向语音 Agent"]
    P12 --> P2
    P2 --> P21["dispatch 与打断体验"]
    P2 --> P22["接 agent-server 的 RAG 工具"]
    P21 --> P3["P3 电话 数字人 多模态"]
    P22 --> P3
```

| 阶段 | 动作 | 前置依赖 | 成本 | 风险 |
|---|---|---|---|---|
| **P0** | 补 Webhook 幂等对账、JWT 续期（`conf:token`）、明确 AI 不覆盖 1v1 P2P | 无 | 低 | 不做会让后续所有 AI 状态与业务名单漂移 |
| **P1** | 新增一个「只订阅不发布」的字幕 Agent，文本流下发字幕；会话结束用 transcript 做离线纪要 | 自有 STT 账号或本地模型、worker 容器、字幕 UI | 中低 | 只订阅，不改变会议拓扑，回滚简单 |
| **P2** | 双向语音 Agent：dispatch + STT-LLM-TTS + 工具调用，接现有 `agent-server` 的 RAG | P0/P1、模型延迟压测、容量重算（+1 participant） | 中高 | 打断体验、token 费用、15 分钟令牌 |
| **P3** | SIP 电话机器人、数字人视频轨、视觉理解、Egress 录制回放 | 独立旁路服务、GPU、合规评审 | 高 | 成本与合规，暂不建议 |

### 6.3 P1 的第一个实验：会议实时字幕，最小清单

| 项 | 具体动作 | 验收 |
|---|---|---|
| worker | 新增独立容器跑 Agents SDK（Python 或 Node），连接现有 LiveKit server | 会议中多出一个隐藏 participant |
| 模型 | 自备 STT 账号与密钥；**不要**照抄 Cloud 的 `inference` 描述符 | 转写有 `interim/final` 文本 |
| 派发 | 按房间名显式 dispatch，或默认新房派发后按 metadata 过滤 | 只对会议房间生效，不影响 1v1 |
| 传输 | 文本流按主题 `subtitle` 发回前端 | 前端在同一条 Room 连接上收到 |
| 前端 | 订阅主题、渲染字幕条、标注发言人 | 端到端延迟与断线重连可接受 |
| 收尾 | 会话结束取 `session.history` 落库；补一条「AI 参与者」离开的事件清理 | 业务 Redis 名单无幽灵成员 |
| 约束 | 容量重算（+1）、令牌有效期、不启用 E2EE、不在 1v1 出现 | 回归用例覆盖 |

> 这一实验的价值在于：**只加一个 worker，不动 `livekit-server`、不动会议拓扑、不动 1v1**，就能验证「AI 作为 participant」这一整套抽象是否适合本项目。

### 6.4 现在不建议做的

- 给 1v1 加 AI 旁听（要改 P2P 拓扑，成本远大于收益）。
- 上数字人 / 视觉理解（算力与合规都未准备）。
- 直接用 Cloud 的 Builder / Inference / Simulations（本项目自托管，用不了）。
- 全面启用 E2EE 后再做服务端字幕（边界 3 冲突）。

---

## 7. 决策速查：想要一个功能，该找谁

| 想要 | 官方给吗 | 该怎么做 |
|---|---|---|
| 让 AI 进房间、听、说、发文字 | 给（L1 房间模型 + Agents SDK） | 写 worker，复用房间与令牌 |
| 让 AI 判断「说完了没」、被打断能停 | 给（VAD/轮次检测/打断） | 用 `AgentSession` 默认能力，按场景调参 |
| 用某家模型 | 给适配（插件），不给模型与账单 | 自申请密钥或自建兼容端点 |
| 一把密钥调多家模型、无代码搭 Agent | 只给 Cloud | 自托管改用插件；或评估迁 Cloud |
| 实时字幕、纪要、翻译、质检 | **不给产品** | 用 transcript + 文本流 + 自己的 LLM/UI/存储 |
| 让 SFU 把字幕烧进画面 | **做不到** | Egress 录制后离线合成，或前端渲染 |
| 让 AI 参与 1v1 通话 | **做不到**（媒体不过 SFU） | 改拓扑或改端侧方案 |
| 录音存储、回放、权限、计费、审核 | **不给** | 业务侧全自建 |

---

## 8. ★ 关键理解点与自检

- **核心机制**：AI 是 participant，SFU 只看到「又来了一个参会者」，不需要为 AI 改转发逻辑；官方提供的是传输 + 编排 + 生态适配，智能来自外部模型。
- **反向理解**：自托管能用 Agents SDK 与 Egress/SIP，但用不了 Inference、Builder、Simulations 与洞察面板；官方「支持某模型」不等于「提供某模型与账单」。
- **边界与失效条件**：SFU 不解码、1v1 是 P2P、E2EE 与服务端 AI 冲突、Agent 占 participant 名额、旁路服务默认不存在、Webhook 不对账。
- **对比性理解**：本项目已有的 RAG 助手（`agent-server`）是**文本链路的独立 AI 系统**，与会议媒体链路平行；两者要打通，靠的是「把检索接口包成 Agent 的 tool」，而不是把 AI 塞进 `biz` 或 gateway。

**自检**：① `livekit-server` 里有没有 AI 模块？那「LiveKit 的 AI 能力」具体由哪三层构成？② 自托管时照抄官方示例的 `stt="assemblyai/..."` 为什么跑不通？③ 为什么本项目 1v1 加不了 AI 旁听？④ 实时字幕为什么不用新建一条 WebSocket？⑤ 启用 E2EE 后做会议纪要，有哪三条出路？⑥ 说出 P1 实验「只加一个 worker」的四个前置条件。

**通关标准**：能对着一张空白架构图，把「官方给的 / 我们拼的 / 我们自建的 / 架构上做不到的」四类框画出来，并解释本项目第一个 AI 功能为什么应该落在会议分支。

---

## 9. 参考与引用

| 类别 | 来源 |
|---|---|
| LiveKit 官方（A） | [Agents 简介](https://docs.livekit.io/agents/)（用例、框架特性、连接模型、dispatch）、[AgentSession](https://docs.livekit.net.cn/agents/logic/sessions/)（编排、事件、RoomIO、工具与选项）、[STT 模型页](https://docs.livekit.net.cn/agents/models/stt/)（Inference 与插件差异、凭据责任）、[自托管概述](https://docs.livekit.net.cn/transport/self-hosting/)（自托管 vs Cloud 对照表）、[数据概览](https://docs.livekit.net.cn/transport/data)（文本流/RPC 与 AI 场景）、[加密概述](https://docs.livekit.net.cn/transport/encryption/)（E2EE 覆盖与非覆盖范围）、[Agent Builder](https://docs.livekit.io/agents/start/builder/)（Cloud 专属与限制）、[Test & Evaluate](https://docs.livekit.io/testing/)（单测/Simulations/洞察）、[Egress 服务](https://docs.livekit.net.cn/transport/self-hosting/egress)（独立部署、Redis、资源建议） |
| LiveKit 官方博客（A） | [推出 LiveKit 推理服务](https://blog.livekit.net.cn/introducing-livekit-inference/)（2025-10-01，统一模型网关、Cloud 额度、按量计费、共址与预置容量） |
| 项目事实（B） | `docker/docker-compose.prod.yml:180-203`、`docker/nginx/conf.d/default.conf:85-103`、`biz/internal/service/livekit.go:48-71`、`biz/internal/service/conference.go:34-38`、`biz/internal/realtime/conferenceRelay.go:89-99`、`web/src/utils/conferenceMedia.ts`、`web/src/utils/webrtc.ts`、`web/src/views/agentView/`、`biz/internal/oauth/handlers.go:734-766` |
| 项目文档 | [技术细节/LiveKit/07 Agents](../../技术细节/LiveKit/07-Agents与AI实时参与者.md)、[08 落地映射](../../技术细节/LiveKit/08-本项目落地映射与踩坑.md)、[会议/02 状态一致性](../会议/02-房间状态一致性-控制面与SFU对账.md)、[会议/11 录制边界](../会议/11-录制与屏幕共享-能力边界与演进.md)、[架构/09 模块边界](../架构/09-音视频模块边界与协作全景.md)、[架构/00.1 术语速查](../架构/00.1-术语速查表-从零读懂本系列.md) |

> 版本提示：官方文档持续更新，§3 的自托管/Cloud 对照与 Inference 归属以查阅时（2026-12）为准；本项目版本号与代码位置以仓库为准。凡标注「需自建」「待实现」的结论均为本次代码检索结果，不代表 LiveKit 官方能力缺失。
