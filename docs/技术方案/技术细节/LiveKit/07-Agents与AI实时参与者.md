# 07 · Agents 与 AI 实时参与者

> 本章版本：LiveKit 官方《Agents 简介》、服务端仓库 README（`AgentServer` / `AgentSession` 示例，当前版）。
> 本章目标：读完能回答 ① 「AI 也是 participant」这句话具体改变什么；② 一个语音 Agent 从注册到说话经过哪些环节；③ 为什么 SFU 天然适合承载实时 AI，而这套设计又有什么边界。

传统 SFU 的心智模型是「把人连起来」。LiveKit 近年的关键变化是：**AI 模型、机器人、电话用户、浏览器用户，全都是同一个房间里的 Participant**。于是语音助手不需要另建一套 WebSocket 音频协议，只要像一个安静的参会者那样订阅用户的麦克风轨道、发布自己的合成音轨即可；WebRTC 的抖动缓冲、弱网适应、选层、重连、权限令牌统统复用。这是它与其他老牌 SFU 在**产品路线**上最大的差异，也是理解 LiveKit 现在为什么把自己叫「实时 AI 基础设施」的钥匙。

---

## 1. 动机：语音 AI 不用 WebRTC 会坏在哪

反事实：用普通 HTTP 或 WebSocket 把用户语音一段段发给模型。

| 痛点 | 具体表现 |
|---|---|
| 移动网络抖动 | 音频断续、端到端延迟忽高忽低，模型收不到连贯语音 |
| 打断（barge-in） | 用户中途插话时，服务端还在播放上一句 TTS，需要自己实现取消与清空缓冲 |
| 轮次判定 | 不知道用户是说完了还是停顿，抢话或迟迟不答 |
| 多端一致 | Web / iOS / 电话各写一套采集、播放、重连 |
| 权限与状态 | 谁在房间里、谁能听到 AI、要不要录制，得另建一套状态 |

LiveKit 的答案是把这些问题分层：WebRTC 负责「用户 ↔ Agent」这段不稳定链路上的实时传输，Agent 与模型 / 业务后端之间用普通 HTTP 与 WebSocket（来源：官方《Agents 简介》，A）。框架再补上状态编排、轮次检测、打断处理这类「每家都要重做一遍」的部分。

> 术语提醒：`STT` 是语音转文字，`LLM` 是大语言模型，`TTS` 是文字转语音；`VAD`（Voice Activity Detection）判断「有没有人在说话」，`AGC` 是自动增益（把忽大忽小的音量拉平）；轮次检测判断「这句话说完了没有」；`barge-in` 指用户中途插话打断 AI 输出。

---

## 2. 机制流程：一句话从用户嘴里到用户耳朵里

```mermaid
flowchart TD
    USER["用户说话"] --> RTC["WebRTC 上行音频轨道"]
    RTC --> JOB["Agent job 作为 participant 订阅"]
    JOB --> VAD["VAD 与轮次检测"]
    VAD --> WAIT{"用户说完了吗?"}
    WAIT -->|"停顿 未结束"| VAD
    WAIT -->|"检测到插话"| CANCEL["取消上一轮生成与播放"]
    CANCEL --> VAD
    WAIT -->|"一轮结束"| STT["STT 流式转写"]
    STT --> LLM["LLM 推理与工具调用"]
    LLM --> TTS["TTS 流式合成"]
    TTS --> PUB["发布合成音轨到房间"]
    PUB --> PLAY["用户端播放"]
    PLAY --> USER
    LLM -.->|"工具调用"| TOOL["业务 API 或前端"]
    JOB -.->|"发布视频或数据"| MODAL["多模态输出"]
```

| 环节 | 输入 | 动作 | 输出 |
|---|---|---|---|
| 音频进入 | 用户麦克风 RTP | Agent 订阅轨道、解码成帧，可做降噪 / AGC | 音频帧流 |
| 轮次检测 | 音频帧 + VAD + 判停模型 | 判断「一句话说完」或「用户插话」 | `end_of_turn` 或打断信号 |
| STT | 一轮语音 | 流式转写，可带关键术语表提升专名准确率 | 文本 |
| LLM | 文本 + 上下文 + 工具定义 | 流式生成，可并行发起工具调用 | token 流 / function call |
| TTS | token 流 | 流式合成语音，边生成边播 | 音频帧 |
| 发布 | 音频帧 | 通过 `AudioSource.capture_frame` 发布为 Agent 的麦克风轨道 | 房间里其他参与者收到 |
| 打断 | 用户又开始说话 | 取消生成、停止播放、清空待播缓冲 | 新一轮开始 |

官方《Agents 简介》明确把 STT-LLM-TTS 流式管线、可靠的轮次检测、处理中断、LLM 编排列为框架解决的核心挑战（A）；仓库 README 的示例里 `AgentSession` 组合 `stt`、`llm`、`tts`、`turn_handling`、`stt_context_options`（keyterms）并以 `session.start(room=..., agent=...)` 加入房间（A）。框架同时支持**实时多模态模型**路径（不必走级联），以及工具调用、多 Agent 交接、语音/视频/文本混合输入输出（A）。

> **未展开声明**：轮次检测模型的具体算法、VAD 阈值、打断取消的逐帧策略、各 provider 插件的延迟差异，本文只做机制层说明；实现细节以 `livekit/agents` 源码与官方 build 文档为准。

---

## 3. 进程模型：worker、dispatch 与 job

```mermaid
sequenceDiagram
    autonumber
    participant W as Agent worker 进程
    participant L as LiveKit Server
    participant J as Job 子进程
    participant R as Room
    participant U as 用户与模型服务
    W->>L: 启动时注册 agent server
    W->>W: 等待 dispatch 请求
    L->>W: 新房间的 dispatch 请求
    W->>J: 启动 job 子进程
    J->>R: job 作为 participant 加入房间
    R-->>J: 订阅用户音频轨道
    J->>U: STT 与 LLM 与 TTS 调用
    U-->>J: 生成结果
    J->>R: 发布合成音轨
    R-->>U: 用户端播放
```

官方《Agents 简介》给的顺序（A）：

1. Agent 代码启动后先向 LiveKit Server 注册，作为 **agent server 进程**运行（自托管与 Cloud 都可以）。
2. 它等待 **dispatch 请求**；默认情况下，项目里每个新创建的房间都会触发一次 dispatch。
3. 收到请求后启动一个 **job 子进程**，由这个 job 加入房间成为实际参会者。
4. Agent server 负责生命周期、调度、扩缩容、负载均衡与优雅关闭；框架带 Kubernetes 兼容性与可观测（transcripts / traces）。

还有一条更显式的路径：令牌里可带 `RoomConfiguration` 与 `RoomAgentDispatch`（`agentName`、metadata、可选 deployment），在**房间首次创建时**指定要派发哪个 Agent；房间已存在时该配置被忽略（来源：官方《令牌与 grants》，A）。这就把「AI 参与」并入了 [04 篇](./04-认证权限与状态一致性.md) 讲的同一套令牌契约。

---

## 4. 为什么这是设计差异，而不只是新功能

| 维度 | 传统 SFU 思路 | LiveKit 的 room-native 思路 |
|---|---|---|
| AI 的身份 | 外部服务，挂在房间之外 | 与浏览器、电话一样的 participant |
| 传输 | 另建音频 WebSocket / 私有协议 | 复用 WebRTC、选层、弱网适应、重连 |
| 权限 | 自己实现 | 同一套 JWT grants 与订阅权限 |
| 录制 / 电话 / 数据 | 各自打通 | Egress、SIP、data tracks 直接可用 |
| 扩展 | 自己写调度 | agent server + dispatch + job + 负载均衡 |

**★ 关键理解点（核心机制）**：Agent 并不需要 SFU 为它改一行转发逻辑。SFU 只看到「又来了一个参与者，订阅了一条音轨、发布了一条音轨」。LiveKit 做的事情是把上层框架、房间模型、令牌、部署与观测补齐，让「模型进房间」这件事变得和普通用户入会一样简单。

**反向理解与边界**：

- Agent 也是 participant，所以同样受单房间单节点容量、令牌有效期、订阅关系约束；它不会绕开 SFU 的限制。
- E2EE 房间里 SFU 看不到明文，Agent 必须拿到房间密钥才能解密用户音频、加密自己的输出（官方提供 E2EE with Agents 指南入口，具体行为待复核）。
- WebRTC 解决的是传输层抖动，**模型推理延迟、TTS 首包延迟仍由模型与 provider 决定**；框架提供的是状态编排，不是延迟保证（推论，待复核）。
- 与电话网络互通由独立 SIP 服务承担，不是 SFU 内置（来源：服务端仓库 README 的 OSS 组件表，A）。

---

## 5. 与流水线框架的定位差异

官方 field guide《LiveKit Agents 与 Pipecat 有什么区别?》的结论（**厂商视角，待复核**，A/C）：Pipecat 提供的是构建模块，更底层、更像「纯 Python 代码」，静态流水线让你可以任意连接 provider，但需要自己负责状态管理、组件编排与边缘情况；LiveKit 采取事件驱动方式，把会话编排、状态管理、插话处理这些「无差异的繁重工作」收进框架。

| 维度 | LiveKit Agents | Pipecat 类流水线框架 |
|---|---|---|
| 抽象中心 | 房间 / participant / session | pipeline / processor |
| 传输层 | 内置 WebRTC + 电话 + 前端生态 | 传输由应用接入 |
| 生命周期 | 内置 dispatch、job、扩缩容、优雅关闭 | 应用自行管理 |
| 灵活度 | 顺着 room 抽象走 | 每个组件可替换，控制最细 |

一句话：**前者是「房间原生的完整实时栈」，后者是「可任意拼装的流水线积木」**。选型时若已用 LiveKit 做会议/通话，前者省掉一整套传输与状态；若只是要在服务端串几个模型、不需要房间语义，后者的轻量更合适。

---

## 读完自检

1. 语音 Agent 加入房间后，SFU 视角看到的是什么？为什么不需要为 AI 改转发逻辑？
2. 用户中途插话时，管线里哪些环节必须被取消或清空？
3. E2EE 房间里让 Agent 听懂用户，额外多出哪一件事？

**上一篇**：[06 技术选型与同类产品设计差异](./06-技术选型与同类产品设计差异.md) ｜ **下一篇**：[08 本项目落地映射与踩坑](./08-本项目落地映射与踩坑.md)
