# 03 · SFU 媒体转发：分层订阅与自适应

> **一句话结论：SFU 的本质不是"转发包"，而是"对每个接收端单独做选择"——发送端一次编码多层，SFU 按每个订阅者的带宽/可见性选层，弱网用户降层而不拖累别人。**
>
> 证据级别：WebRTC/LiveKit 源码与文档（A）；本项目配置与实测（B）；容量数字（C）。

---

## 1. 难点：三方拓扑的数学

设人数 `N`、单路码率 `b`：

| 拓扑 | 客户端上行 | 服务端 CPU | 延迟增量 | 适用 |
|---|---|---|---|---|
| Mesh（全互联） | `(N-1) × b` | 0 | 最低 | 1v1 / 2–3 人 |
| MCU（混流） | `b` | `2N` 路编解码 + 混流 | 50–200ms | 录制/SIP 互通/弱端 |
| **SFU（选择性转发）** | `b` | 仅转发/选层 | ~1–5ms | **多人会议（我们的选择）** |

16 人 360p（0.4 Mbps）：

- Mesh：每人上行 6 Mbps（不可行）
- SFU：每人上行 0.4 Mbps；SFU 出向 `N × 订阅数 × b`（可控但需算账）

> 结论：SFU 把"客户端上行爆炸"转移成"服务器出向成本"，这是多人会议唯一可规模化的交换。

---

## 2. 原理：从"一份码流"到"每人一份选择"

### 2.1 发布 / 订阅

```text
发布端 ──(1 路上行, 多层编码)──▶ SFU ──(每个订阅者一条下行)──▶ 接收端
```

- 发布端只负责采集/编码/上行；
- SFU 不解码、不混流，只做 RTP 头处理、层选择、转发；
- 每个接收端独立维护带宽估计与订阅集合。

### 2.2 simulcast：一次编码，多层发送

- 发送端同时编码多个分辨率（桌面：360p + 720p + 1080p；移动：180p + 360p + 720p），每层独立 SSRC；
- SFU 按接收端可用带宽选择一层转发；
- 优点：兼容性最好（VP8/H.264 都支持）；
- 代价：发送端多编码一路，CPU/上行增加；层切换有短暂画面跳变。

### 2.3 SVC：一个码流，可裁剪

- 一个码流包含基础层 + 增强层，SFU 按需丢弃增强层；
- 上行更省、切换更细；
- 代价：编码复杂度高、旧设备/浏览器兼容性差（需要 VP9/AV1）。
- 我们当前**未启用 SVC**，选择 simulcast 以兼容 Web 端。

### 2.4 自适应订阅：adaptiveStream + dynacast

LiveKit 的两个关键能力（A）：

| 能力 | 行为 | 收益 |
|---|---|---|
| `adaptiveStream` | 根据 `<video>` 元素的可见性/尺寸自动订阅合适层 | 小窗/后台标签页不浪费下行与解码 |
| `dynacast` | 没人订阅的层，SFU 通知发布端暂停该层 | 省发布端 CPU/上行 |

我们的配置（`web/src/utils/conferenceMedia.ts`，2026-11-29）：

```text
Room({ adaptiveStream: false, dynacast: true })
桌面: capture 1080p / 30fps, simulcast [360p, 720p, 1080p]
移动: capture 720p / 24fps,  simulcast [180p, 360p, 720p]
订阅: ConferenceStage 按人数/端类型 setVideoQuality(high/medium/low)
```

> `adaptiveStream` 需要 `track.attach(videoElement)` 才能观测元素尺寸；当前 UI 用 `srcObject` 渲染 MediaStream，因此关闭它，改由 `setVideoQuality` 显式选层。详见 [12-画质提升](./12-画质提升-采集编码与分层订阅.md) §6.4。

### 2.5 拥塞控制与抗丢包（简述）

- 带宽估计：GCC / TWCC（LiveKit 内置，发送端按估计调整码率）；
- 抗丢包：NACK（选择性重传）+ FEC（前向纠错）+ jitter buffer；
- 音频优先：拥塞时先降视频/冻结画面，保音频连续（会议的第一原则：听不清比看不清更糟）。
- 详见 [04-弱网与 QoE](./04-弱网与QoE-拥塞控制与降级.md)。

---

## 3. 转发链路

```mermaid
flowchart LR
    subgraph PUB["发布端"]
        CAM["摄像头<br/>桌面 1080p / 移动 720p"]
        ENC["编码器<br/>simulcast: 360p/720p/1080p<br/>或 180p/360p/720p"]
        CAM --> ENC
    end

    subgraph SFU["LiveKit SFU"]
        RTP["RTP 收包<br/>按 SSRC 分层"]
        SEL["每订阅者独立选层<br/>带宽估计 + 可见性"]
        FWD["转发（不解码）"]
        RTP --> SEL --> FWD
    end

    subgraph SUB["接收端"]
        PC["PeerConnection"]
        DEC["解码当前层"]
        V["<video> 渲染"]
        PC --> DEC --> V
    end

    ENC -->|"UDP 7882 / TCP 7881"| RTP
    FWD -->|"每个订阅者一条流"| PC
    DEC -.->|"getStats/质量事件"| SEL
    V -.->|"可见性/尺寸(adaptiveStream)"| SEL

    classDef pub fill:#e8f0fe,stroke:#4285f4,color:#111
    classDef sfu fill:#e6f4ea,stroke:#34a853,color:#111
    classDef sub fill:#fef7e0,stroke:#f9ab00,color:#111
    class CAM,ENC pub
    class RTP,SEL,FWD sfu
    class PC,DEC,V sub
```

---

## 4. 当前实现的边界

| 项 | 现状 | 边界/风险 |
|---|---|---|
| 分层 | 桌面 3 层（360p/720p/1080p）；移动 3 层（180p/360p/720p） | 最弱层桌面 360p、移动 180p；未做音频-only 降级 |
| 帧率 | 桌面 30fps / 移动 24fps | 运动画面已连续；60fps 对会议收益低 |
| 自适应 | 关闭 adaptiveStream；按人数/端类型 `setVideoQuality` + dynacast | 未按 tile 精确选层；窗口剧烈变化时层不跟随 |
| 订阅策略 | 小会 high、大会 low（见 12 篇） | 未做 lastN/活跃发言者；16 人仍全量订阅 |
| SVC | ❌ | 兼容性优先；未来自有客户端可评估 VP9/AV1 |
| 屏幕共享 | ❌ | 需 `setScreenShareEnabled` + 布局适配 |
| 转发观测 | SFU 日志 | 无 per-room/per-user 的转发指标 |

---

## 5. 优化方向

### 5.1 订阅裁剪（lastN / 活跃发言者）

- 大房间只订阅"活跃前 N + 自己"，其余保持音频/头像；
- 与 UI 联动：宫格只渲染可见 tile，`adaptiveStream` 自动停掉不可见视频；
- 收益：SFU 出向和解码压力线性下降。

### 5.2 音频优先与视频降级

- 弱网时先关摄像头/降到 180p，保音频；
- 提供"语音模式"（仅音频 + 头像），适合 16 人以上或移动网络。

### 5.3 SVC 评估

- 条件：自有客户端占比高、目标设备支持 VP9/AV1；
- 收益：上行更省、切层更平滑；
- 代价：编码复杂度/兼容性，需 A/B 实测。

### 5.4 码率/分辨率策略

| 场景 | 建议 |
|---|---|
| 桌面 1–4 人 | 1080p/30fps，画质优先 |
| 桌面 5–6 人 | 720p/30fps |
| 桌面 7–16 人 | 360p/20–30fps + lastN（后续） |
| 移动 1–4 人 | 720p/24fps |
| 移动 5–8 人 | 360p/24fps |
| 移动 ≥9 人 | 180p/20fps 或音频模式 |

### 5.5 屏幕共享

- 独立 Track Source（ScreenShare），与摄像头分开订阅；
- 布局切换为"共享大屏 + 摄像头小窗"；
- 注意：屏幕共享码率远高于摄像头，需要单独限流。

---

## 6. 验证与观测

| 指标 | 采集方式 | 目标 |
|---|---|---|
| 发布码率/分层 | LiveKit 日志 / 客户端 `getStats` | 360p ≤ 0.5 Mbps |
| 订阅层分布 | SFU 日志（dynacast quality） | 弱网用户自动降层 |
| 端到端延迟 | 打点/对时 | p95 < 300ms（同区域） |
| 卡顿率 | 客户端 freeze 统计 | < 5% |
| SFU 出向 | 容器网卡/监控 | 按房间预算 |

> 当前只有客户端 `ConnectionQualityChanged` 的弱网角标，**没有服务端聚合**；这是 [04 篇](./04-弱网与QoE-拥塞控制与降级.md) 的优化项。

---

## 7. 代码落点

| 文件 | 说明 |
|---|---|
| `web/src/utils/conferenceMedia.ts` | Room 配置、simulcast 层、adaptiveStream/dynacast、订阅回调 |
| `web/src/hooks/useConference.ts` | 会议生命周期与参与者状态 |
| `web/src/globalComponents/conferenceModal/` | 宫格渲染（影响 adaptiveStream 可见性） |
| LiveKit 服务端 | 分层转发、GCC/TWCC、NACK/FEC（黑盒） |

---

## 8. 相关文档

- [00-会议技术难点总览](./00-会议技术难点总览.md)
- [12-画质提升：采集、编码与分层订阅](./12-画质提升-采集编码与分层订阅.md)
- [04-弱网与 QoE](./04-弱网与QoE-拥塞控制与降级.md)
- [07-容量与成本](./07-容量与成本-SFU带宽与多节点.md)
- [SFU 选型决策-为什么是 LiveKit](./SFU选型决策-为什么是LiveKit.md)
- [架构/01-技术底座](../架构/01-技术底座-实时音视频协议栈与核心机制.md)
