# 04 · 弱网与 QoE：拥塞控制与降级

> **一句话结论：会议体验的上限由网络决定，下限由降级策略决定。** SFU 能做的只是"按接收端选层/重传/纠错"；如果没有 QoE 数据与明确的降级阶梯，弱网问题只能靠用户投诉。
>
> 证据级别：WebRTC/LiveKit 文档与源码（A）；本项目实现（B）；阈值/容量（C，需实测）。

---

## 1. 现象分类（先分清是哪一种"卡"）

| 现象 | 可能原因 | 先看什么 |
|---|---|---|
| 画面冻住但声音正常 | 视频下行丢包/解码卡住 | 接收端 freeze、下行码率 |
| 花屏/马赛克 | 丢包 + 解码器参考帧缺失 | NACK/FEC、丢包率 |
| 声音断续/机器人音 | 音频丢包/抖动缓冲不足 | 音频 RTT/jitter/loss |
| 全员卡 | SFU CPU/出向打满、发布端上行不足 | SFU 指标、发布端码率 |
| 个别人卡 | 该用户下行/设备性能 | 单用户 QoE |
| 延迟越来越大 | 播放器缓冲累积/网络排队 | jitter buffer、pacing |

> 会议的第一原则：**音频优先**。拥塞时先降视频/冻结画面，保音频连续。

---

## 2. 原理：一条媒体流的五个控制点

```mermaid
flowchart LR
    A["采集/编码"] --> B["pacer 平滑发送"]
    B --> C["网络<br/>丢包/抖动/排队"]
    C --> D["SFU 转发<br/>选层 + NACK/FEC"]
    D --> E["接收端<br/>jitter buffer + 解码"]
    E --> F["渲染"]

    B -.->|"GCC/TWCC 带宽估计"| A
    E -.->|"RTCP RR / TWCC 反馈"| B
    D -.->|"订阅层调整"| A
    F -.->|"卡顿/冻结上报"| G["QoE 聚合"]

    classDef ctrl fill:#e8f0fe,stroke:#4285f4,color:#111
    classDef media fill:#e6f4ea,stroke:#34a853,color:#111
    classDef obs fill:#fef7e0,stroke:#f9ab00,color:#111
    class A,B,D ctrl
    class C,E,F media
    class G obs
```

| 控制点 | 机制 | 归属 |
|---|---|---|
| 带宽估计 | GCC / TWCC：根据反馈估计可用带宽，调整编码码率 | 发送端 + SFU |
| 平滑发送 | pacer：按估计带宽均匀发包，避免突发排队 | 发送端 |
| 抗丢包 | NACK（重传）+ FEC（前向纠错）+ PLC（音频丢包隐藏） | 收发端 + SFU |
| 抖动缓冲 | jitter buffer：用延迟换连续 | 接收端 |
| 分层选择 | simulcast/SVC：弱网降层而不是整路断 | SFU |

### 2.1 为什么"降层"比"降码率"好

- 单层流降码率会导致编码质量骤降（糊/花）；
- simulcast 直接切到低分辨率层，画面稳定、可预期；
- SFU 对每个订阅者独立决策，弱网用户不影响他人。

### 2.2 音频为什么优先

- 音频码率低（Opus 约 24–48 kbps），抗丢包手段成熟；
- 人对"声音断续"的容忍度远低于"画面模糊"；
- 拥塞时策略：视频降层/冻结 → 音频保持；必要时只保留音频。

---

## 3. 当前实现与缺口

| 能力 | 现状 | 缺口 |
|---|---|---|
| 拥塞控制 | LiveKit 内置 GCC/TWCC（黑盒） | 无可调参数/无观测 |
| 分层降级 | 桌面 360p/720p/1080p、移动 180p/360p/720p + dynacast | 未做音频-only 降级；未按 `connectionQuality` 自动降档 |
| 弱网提示 | `ConnectionQualityChanged` → `poor/lost` 角标 | 仅本地，无服务端聚合 |
| 质量采集 | 无会议 QoE 上报 | 无法做趋势/归因/告警 |
| 强制中继 | 未接 LiveKit TURN | UDP 被墙时只能靠 TCP 7881 |
| 网络切换 | 依赖 SDK 内部重连 | Wi-Fi→4G 切换未验证 |
| 服务端指标 | 容器日志 | 无 per-room/per-user 面板 |

> 结论：**"能自动恢复"不等于"可运营"**。当前缺少的是数据闭环，不是转发能力。

---

## 4. 降级阶梯（建议落地）

| 等级 | 触发条件（示例，需实测） | 动作 |
|---|---|---|
| L0 正常 | loss < 2%，RTT < 150ms | 按人数档位（小会 1080p/720p，大会 360p） |
| L1 轻降 | loss 2–5% 或 RTT 150–300ms | 降到 180p 层 |
| L2 中降 | loss 5–10% 或持续冻结 | 关闭摄像头（仅音频 + 头像） |
| L3 重降 | loss > 10% 或 ICE 失败 | 切 TCP/TURN；提示"网络不佳" |
| L4 断会 | 媒体断开且重连失败 | 结束态 + 一键重新加入 |

实现位置：

- 客户端根据 LiveKit 的 `connectionQuality` 与本地统计触发 L1/L2；
- biz 通过 QoE 上报判断房间级劣化（多人同时 L2 → 可能是 SFU/网络问题）；
- L3/L4 与 [05 连通性](./05-连通性-NAT防火墙与端口.md)、[06 重连](./06-断线重连-多端与后台恢复.md) 联动。

---

## 5. QoE 数据闭环（优化方向，P1）

### 5.1 采集

| 指标 | 来源 | 粒度 |
|---|---|---|
| RTT / jitter / loss | 客户端 WebRTC stats | 每 5s |
| 上行/下行码率 | 客户端 stats | 每 5s |
| 当前订阅层 | LiveKit track/publication | 变化时 |
| freeze 次数/时长 | 客户端 stats | 每 10s |
| 连接质量 | `ConnectionQualityChanged` | 事件 |
| ICE 候选类型 | 客户端 stats | 入会时 |
| SFU 侧 | LiveKit 日志/指标 | 每房间 |

### 5.2 上报

```text
客户端本地聚合(10–30s 一批)
  → WS conf:quality（或 HTTP 批量）
  → biz 写 Redis(近实时) + PG(样本)
  → Prometheus/Grafana + 告警
```

### 5.3 归因

| 现象 | 可能结论 |
|---|---|
| 单用户 loss 高、其他人正常 | 该用户下行/本地网络 |
| 全房间下行同时劣化 | SFU 出向/机房网络 |
| 发布端上行不足 | 发布端网络/编码过载 |
| 某地区用户集中劣化 | 区域链路/运营商 |

---

## 6. 验证与压测

| 验证项 | 方法 | 目标 |
|---|---|---|
| 弱网降层 | Chrome DevTools 限制上行 300kbps | 自动降到 180p，音频不断 |
| 丢包 | `tc netem loss 5%`（本机/容器） | 画面可恢复，无长时间冻结 |
| 抖动 | `tc netem delay 100ms 50ms` | jitter buffer 吸收，不爆音 |
| 网络切换 | Wi-Fi ↔ 手机热点 | SDK 重连成功（或明确失败提示） |
| 16 人房间 | 16 个无头浏览器发布 | 记录 SFU CPU/出向/卡顿率 |
| 长会 | 2 小时挂机 | token 刷新正常、内存无泄漏 |

---

## 7. 代码落点

| 文件 | 说明 |
|---|---|
| `web/src/utils/conferenceMedia.ts` | `ConnectionQualityChanged`、订阅/发布配置 |
| `web/src/store/conferenceStore.ts` | `lowQualityUsers` 弱网标记 |
| `web/src/globalComponents/conferenceModal/conferenceTile.tsx` | "网络不佳"角标 |
| LiveKit 服务端 | GCC/TWCC、NACK/FEC、jitter buffer（黑盒） |
| （待建）`biz/internal/realtime/qoe` | 会议 QoE 聚合与告警 |

---

## 8. 相关文档

- [00-会议技术难点总览](./00-会议技术难点总览.md)
- [12-画质提升：采集、编码与分层订阅](./12-画质提升-采集编码与分层订阅.md)
- [03-SFU 媒体转发](./03-SFU媒体转发-分层订阅与自适应.md)
- [05-连通性](./05-连通性-NAT防火墙与端口.md)
- [06-断线重连](./06-断线重连-多端与后台恢复.md)
- [架构/04-规模化与可观测性](../架构/04-规模化-容量模型故障域与可观测性.md)
