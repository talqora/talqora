# 02 · 房间状态一致性：控制面与 SFU 对账

> **一句话结论：会议有两个"真相源"——biz 的 Redis 决定"谁能进、谁在名单里"，LiveKit 决定"谁真的在发/收媒体"。两者天然会短暂不一致，必须设计对账机制，而不是假设它们永远同步。**
>
> 证据级别：本项目实现（B）；LiveKit 事件/SFU 语义（A）；容量与延迟数字（C）。

---

## 1. 现象：状态不一致会长什么样

| 现象 | 用户感知 | 根因方向 |
|---|---|---|
| 人数显示 4 人，画面只有 3 个 | "有人卡了/幽灵" | biz 有参与者，SFU 无媒体 |
| 有人已退出，名单还在 | 无法结束会议/人数虚高 | leave 帧丢失、WS 断连未清理 |
| 同一群出现两个会议 | 两拨人各开各的 | 并发 `conf:start` 未原子 |
| 用户加入后被"已在其他会议中"拒绝 | 无法入会 | `conf:user` 索引残留 |
| 主持人结束后还能重连 | 会议"复活" | 房间键已删，但 token 未过期 |

---

## 2. 原理：两个真相源的职责边界

| 状态 | 权威来源 | 说明 |
|---|---|---|
| 房间是否存在、是否 active | **biz Redis** | 控制面裁决，SFU 不感知"业务房间" |
| 谁是主持人、谁能结束 | **biz** | `hostId` + 事件权限校验 |
| 谁在参与者名单 | **biz Redis** | 用于邀请、人数、UI 名单 |
| 谁真的发布了音视频 | **LiveKit** | SFU 的 Room/Participant/Track |
| 媒体质量/分层 | **LiveKit** | 客户端订阅与 SFU 统计 |
| 静音/关摄像头 | biz 广播 + SFU Track Muted | UI 以 biz 为准，媒体以 SFU 为准 |

**设计原则：**

1. **控制面先裁决，媒体面后建连**：没有 Redis 登记，不发 token。
2. **Redis 是成员名单的唯一权威**：LiveKit 的参与者只用于媒体对账，不直接驱动业务名单。
3. **所有变更幂等 + 带 epoch**：重复 join/leave/end 不产生副作用。
4. **允许短暂不一致，但要能收敛**：靠 TTL、断连清理、Webhook 对账。

---

## 3. 当前实现

### 3.1 Redis 键

| 键 | 内容 | TTL | 作用 |
|---|---|---|---|
| `conf:room:<roomId>` | 房间 JSON（host/mediaType/status/epoch/participants） | 4h | 房间权威状态 |
| `conf:conv:<conversationId>` | roomId | 4h | 单群单活跃会议索引 |
| `conf:user:<userId>` | roomId | 4h | 用户当前会议索引（忙线/重复入会） |

代码：`biz/internal/service/conference.go`。

### 3.2 原子性

| 操作 | 机制 | 解决的问题 |
|---|---|---|
| 创建会议 | `SETNX conf:conv:<conv>` | 并发 start 只创建一个房间 |
| 加入 | Lua：读房间 → 容量校验 → 追加/更新参与者 → `epoch+1` | 并发 join 不超员、不丢人 |
| 离开 | Lua：按 `userId + deviceId` 移除 → 空房间回收 | 多设备不误踢；最后一人清理 |
| 结束 | 回读快照 → 删除 room/conv/user 键 | 主持人结束即失效 |
| 断连 | `HandleDisconnect` → 设备级 leave → 广播 `peer-left` | 关闭标签页/断网后收敛 |

### 3.3 状态机

```mermaid
stateDiagram-v2
    [*] --> creating: conf:start
    creating --> active: 房间写入成功
    creating --> failed: 鉴权/容量/Redis 失败
    active --> active: join / leave / media-state
    active --> reconnecting: 参与者 WS 断开(仅该设备)
    reconnecting --> active: 重新 join 或 grace 后移除该参与者
    active --> ended: 主持人 conf:end
    active --> ended: 最后一人 leave
    ended --> [*]: TTL / 清理
    failed --> [*]
```

> 注意：会议没有 1v1 那样的"整通 grace"；一个参与者掉线只影响他自己，其他人继续。

### 3.4 已知不一致窗口

| 场景 | 不一致 | 收敛方式 |
|---|---|---|
| WS 断连但 LiveKit 媒体还活着（网络分区） | biz 移除，SFU 仍在发 | 依赖 LiveKit 连接最终断开；或 Webhook 对账 |
| 页面崩溃未发 leave | biz 靠 `HandleDisconnect` 移除 | 设备断连事件 |
| LiveKit 节点故障 | biz 名单还在，媒体全断 | 客户端 `Disconnected` → 结束态；biz 靠 WS 清理 |
| 房间 TTL 到期但 conv 索引还在 | start 时发现 room=nil → 删索引重建 | `CreateConference` 的重试分支 |
| 结束后旧 token 仍有效（TTL 内） | 可连 SFU，但 biz 无房间 | 客户端 `conf:join` 会被拒；SFU 侧可加 room delete |

---

## 4. 对账设计（优化方向，P1）

### 4.1 LiveKit Webhook → biz

LiveKit 支持房间/参与者事件回调（A）：

| 事件 | biz 动作 |
|---|---|
| `room_started` | 校验 biz 是否有对应 active 房间；没有则记录异常/删除空房 |
| `room_finished` | 若 biz 仍 active → 标记 ended，广播 `conf:ended` |
| `participant_joined` | 校验是否在 biz 名单；不在则踢出（防绕过 biz 直连） |
| `participant_left` | 若 biz 仍在名单 → 移除并广播 `peer-left` |

实现要点：

- Webhook 需签名校验（LiveKit 用 API Secret 签名）；
- 事件处理必须幂等（按 `roomId + participantId + event` 去重）；
- 与现有 WS 清理路径二选一或都保留（重复清理要幂等）。

### 4.2 周期性对账

- 每 30–60s 抽样：`LiveKit ListParticipants(room)` vs Redis participants；
- 差异超过阈值告警；连续 N 次不一致自动修复（以 biz 为准踢 SFU 多余参与者）。

### 4.3 epoch 防串场

- 每次房间归属/状态变更 `epoch+1`；
- 客户端只接受 `epoch >= 本地` 的快照；
- 旧节点/旧设备的迟到事件直接丢弃。

---

## 5. 验证清单

| 验证项 | 方法 | 预期 |
|---|---|---|
| 并发 start | 两人同时点发起 | 只创建一个房间，后到者自动加入 |
| 并发 join 超员 | 17 人同时进 16 人房 | 恰好 16 人成功，第 17 人 conf:error |
| 关闭标签页 | 直接关闭 B 的页面 | A 侧 5s 内人数减 1 |
| 断网 | B 离线 30s | A 侧 peer-left；B 恢复后需重新加入 |
| 主持人结束 | A 点结束 | B/C 收到 `conf:ended`，无法再 join |
| 重复 leave | 连点两次离开 | 只广播一次，不报错 |
| Webhook 对账（待实现） | 手动在 SFU 踢人 | biz 名单自动收敛 |

---

## 6. 代码落点

| 文件 | 职责 |
|---|---|
| `biz/internal/service/conference.go` | Redis 键、Lua、容量、TTL、状态机 |
| `biz/internal/realtime/conferenceRelay.go` | `conf:*` 事件、广播、断连清理 |
| `biz/internal/realtime/callRelay.go` | `HandleDisconnect` 入口（会议优先清理） |
| `web/src/hooks/useConference.ts` | 以服务端快照收敛本地状态 |
| `web/src/store/conferenceStore.ts` | participants/epoch 的前端状态 |

---

## 7. 相关文档

- [00-会议技术难点总览](./00-会议技术难点总览.md)
- [01-入会令牌](./01-入会令牌-15分钟限制与续期.md)
- [06-断线重连](./06-断线重连-多端与后台恢复.md)
- [07-容量与成本](./07-容量与成本-SFU带宽与多节点.md)
