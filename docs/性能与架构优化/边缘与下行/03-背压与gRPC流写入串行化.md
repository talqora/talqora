# 背压与 gRPC 流写入串行化

> 技术点：边缘层"每帧一个 goroutine"没有上界，以及多个 goroutine 并发写同一条 gRPC 流。
> 结论：前者让并发度等于帧速率（1 万连接 × 30 msg/s ≈ 30 万 goroutine/s），后者是 **grpc-go 明确不支持**的用法，会偶发写失败并触发昂贵的 pub/sub 全副本兜底。修法是"固定 worker + 有界队列"和"每流单写 goroutine"，而不是一把大锁。

---

## 一、问题一：每帧一个 goroutine，没有上界

```go
for {
    frame, err := stream.Recv()
    ...
    go func(f *edgev1.EdgeFrame) {     // ← 每帧一个 goroutine
        processFrame(stream, f, s)
    }(frame)
}
```

上游只有网关侧"每连接 in-flight 上限 64"，全局没有任何上界：

```
10,000 连接 × 64 = 64 万个潜在并发 goroutine
```

实测 2800 msg/s 时 goroutine 峰值 5809，负载一停立刻回落——典型的"短命 goroutine 洪水"。

| 成本项 | 量级 | 影响 |
|---|---|---|
| 创建 + 销毁 | 1–3 μs | 2 万 msg/s → 2–6% CPU |
| 栈初始分配（2 KB） | 每次一次 malloc | GC 压力 |
| 调度器竞争 | 与 P 数量相关 | 高并发下 `runtime.schedule` 成为热点 |

**并发度应该是一个配置值，不是"帧速率"的函数。**

### 1.1 有界 worker 池

```go
type framePool struct {
    tasks chan *task
}
type task struct {
    stream edgev1.Realtime_StreamServer
    frame  *edgev1.EdgeFrame
}

func newFramePool(workers, queue int) *framePool {
    p := &framePool{tasks: make(chan *task, queue)}
    for i := 0; i < workers; i++ {
        go func() {
            for t := range p.tasks {
                processFrame(t.stream, t.frame)
            }
        }()
    }
    return p
}
```

`Stream()` 里把 `go func(...)` 换成 `p.tasks <- &task{...}`。**阻塞入队就是背压**：队列满 → `Recv` 停止 → gRPC 流控窗口耗尽 → 反压到 gateway → 客户端。

| 参数 | 建议 | 说明 |
|---|---|---|
| `EDGE_WORKERS` | `max(8, CPU×2)` | 处理是 IO 密集（等 PG/Redis），可超配 |
| `EDGE_QUEUE` | 4096 | 全局队列；满了阻塞 `Recv` |
| 队列满行为 | 阻塞（不是丢弃） | 丢帧会破坏消息可靠性；背压应该向上传 |

**worker 数要与连接池匹配**：worker 开 128 而上游池只有 32 条连接，96 个 worker 在等连接，goroutine 从"每帧"变成"常驻 128"，收益打折。

## 二、问题二：并发 `SendMsg` 不安全

```go
e.mu.Lock()
stream := e.streams[e.next%len(e.streams)]   // 4 条流轮询
e.next++
e.mu.Unlock()                                  // ← 锁在这里放掉

stream.Send(&edgev1.EdgeFrame{...})            // ← 无锁并发 Send
```

两条 goroutine 完全可能同时选中同一条流（`next` 只保证递增，不保证互斥到某个 stream 对象）。

grpc-go 的原文：

> It is safe to have a goroutine calling SendMsg and another goroutine calling RecvMsg on the same stream at the same time, but it is **not safe to call SendMsg on the same stream in different goroutines**.

代码里曾有一条注释写着"grpc-go 保证 SendMsg 并发安全"，这是错的。这条错误注释误导了后续所有"顺手并发发一下"的改动，值得单独提交修正。

### 2.1 失败会被放大成 O(副本数)

下行直发失败 → 回退 Redis pub/sub → **每个网关副本都收到并解析一遍**，只有持有该用户连接的那个真正投递。实测 fallback 约 0.35%，在 2800 msg/s 下就是约 10 次/秒的全副本广播；并发 Send 让这个比例升高时，成本按副本数放大。

```mermaid
flowchart LR
    subgraph BAD["现状：多 goroutine 并发 Send"]
        G1["frame A"] --> S1["stream.Send"]
        G2["frame B"] --> S1
        G3["frame C"] --> S1
    end
    subgraph GOOD["目标：单写 goroutine + 有界队列"]
        H1["frame A"] --> Q["chan EdgeFrame (buf 256)"]
        H2["frame B"] --> Q
        H3["frame C"] --> Q
        Q --> W["唯一写 goroutine"]
        W --> S2["stream.Send"]
    end
    style BAD fill:#ffe6e6
    style GOOD fill:#e6f7ff
```

### 2.2 为什么不是"一把锁"

gRPC 有流控窗口（1 MB）。接收端消费慢、窗口耗尽时，`Send` 会**阻塞**。如果用锁，阻塞期间同一流上的所有发送者都被挡住，延迟直接传染给其他用户。

用"有界队列 + 单写 goroutine"：

- 阻塞只发生在写 goroutine 内部；
- 生产者只在队列满时被阻塞，或干脆快速失败走 fallback；
- 不同流的写互不影响。

```go
type streamWriter struct {
    stream edgev1.Realtime_StreamServer
    ch     chan *edgev1.EdgeFrame   // 有界 256
}

func (w *streamWriter) run() {
    for f := range w.ch {
        if err := w.stream.Send(f); err != nil {
            drainAndMarkDead(w)     // 标记死流，后续走 fallback
            return
        }
    }
}

func (w *streamWriter) trySend(f *edgev1.EdgeFrame) bool {
    select {
    case w.ch <- f:
        return true
    default:
        return false                 // 队列满 = 失败 → 调用方走 pub/sub
    }
}
```

**关键取舍：队列满时返回失败，而不是阻塞。** 调用方本来就有 fallback，快速失败 → 兜底 → 仍能送达；阻塞则会把网关的读循环拖住。

### 2.3 ack 也要走同一个出口

上行 ack 与下行帧走的是**同一条流**（`EdgeFrame` 的两个 oneof 分支）。worker 池化后并发度从帧速率降到 worker 数，但仍然是多 goroutine。所以：

- 要么 ack 也进同一个 `streamWriter` 队列（推荐，统一出口，顺带保证 ack 与下行的相对顺序）；
- 要么把 worker 数设成 1（性能不可接受）。

## 三、坑点

1. **不要用一把大锁包住 Send 和 Recv**。`Recv` 可能几秒没数据，持锁会让 `Send` 全部卡住，整条流死锁。只序列化 Send 侧。
2. **流控窗口导致的"假死"是设计意图**。队列满 → 调用方 fallback，不要把"队列满"计入 `DownlinkDirectTotal`，否则命中率指标虚高，掩盖真实故障。
3. **流重建期间要显式丢弃旧队列**。帧的目标副本已不确定，不能接到新流上。
4. **优雅退出要 drain**。`GracefulStop` 只等 1 s，队列里还有几百帧会被丢弃；丢下行不致命（`/sync` 可补），但必须记录丢弃数量。
5. **worker 数与池不匹配**。见上。
6. **背压必须同向**。上游 worker 池与下游 writer 队列都要"满了阻塞/快速失败"，不能一个无限堆、一个慢慢消费。

## 四、还能往哪走

| 方向 | 说明 |
|---|---|
| 有界 worker 池 | 先把 goroutine 从"帧速率"解耦 |
| 每流单写队列 | 修并发 Send，顺带统一 ack 出口 |
| 队列深度指标 | `edge_queue_depth`、`writer_queue_depth`、`dropped_frames_total` |
| 按优先级分队列 | ack/控制帧优先于普通下行帧，避免大消息阻塞 ack |
| 与组提交对齐 | 批量的 writer 队列是第二级背压，两级必须同向 |

## 五、验收口径

| 项 | 方法 | 通过标准 |
|---|---|---|
| goroutine 峰值 | `go_goroutines` | 2 万 msg/s 下 ≤ `EDGE_WORKERS + 连接相关常数`，不随速率线性增长 |
| 并发 Send | `go test -race` + 30 分钟压测 | 无 data race；fallback ≤ 0.5% |
| 直发命中率 | `direct / (direct+fallback)` | ≥ 99.5% |
| 慢消费者隔离 | 人为让某副本消费变慢 | 只有该副本的流阻塞，其他副本不受影响 |
| 优雅退出 | 压测中 `kill -TERM` | 5 s 内退出，丢弃帧数被记录 |
| CPU | 网关 CPU @ 2800 msg/s | 不劣化（0.4–0.5 核） |
