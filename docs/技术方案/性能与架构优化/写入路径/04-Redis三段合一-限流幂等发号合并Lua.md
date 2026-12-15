# Redis 三段合一：限流 + 幂等 + 发号合并成一次 Lua

> 技术点：一条消息打三次 Redis（限流、幂等、发号），能否压成一次。
> 结论：能，而且语义比 pipeline 更强（原子 + 条件分支）。实测每消息 Redis 往返从 3.102 降到 1.023（−67%）。但**端到端 p50 一点没变**——因为省下的时间被下游 PG 排队原样吸收。这是"优化必须打在瓶颈段"最干净的一个案例。

---

## 一、为什么是三次，且不能并行

| 顺序 | 动作 | 命令 | 代码位置 |
|---|---|---|---|
| 1 | 会话热点限流 | `EVALSHA`（内部 `INCR` + 条件 `EXPIRE`） | `service/ratelimit.go` |
| 2 | 幂等前置查询 | `EXISTS msg:idem:{conv}:{sender}:{cmid}` | `service/seq.go` |
| 3 | 发号 | `INCR conv:seq:{conv}` | `service/seq.go` |

三者有严格语义依赖：

```
限流拒绝 → 不发号（否则白占号，制造洞）
幂等命中 → 不发号（否则重发也跳号）
```

所以不能简单 pipeline 并发发出——必须**按序且原子**。这正是 Lua 的适用场景：脚本执行期间 Redis 不处理其他命令，脚本内多条命令等效于一个事务，但没有 `MULTI/EXEC` 的额外往返。

> 一句话区分：**pipeline 省网络往返但不保证顺序语义；Lua 省网络往返并保证原子语义。**

## 二、脚本形态

```lua
-- KEYS[1] = rate:{conv}
-- KEYS[2] = idem:{conv}:{sender}:{cmid}
-- KEYS[3] = seq:{conv}
-- ARGV[1] = rate_max（<=0 表示不限流）
-- ARGV[2] = window_sec
-- 返回 { limited, deduped, seq }，seq = -1 表示键缺失
local max = tonumber(ARGV[1])
if max and max > 0 then
  local n = redis.call('INCR', KEYS[1])
  if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
  if n > max then return {1, 0, 0} end
end
if redis.call('EXISTS', KEYS[2]) == 1 then return {0, 1, 0} end
if redis.call('EXISTS', KEYS[3]) == 0 then return {0, 0, -1} end
return {0, 0, redis.call('INCR', KEYS[3])}
```

调用方按返回值分派：

```go
switch {
case r[0] == 1: return 0, false, ErrConvRateLimited
case r[1] == 1: return 0, true, nil            // 幂等命中
case r[2] >= 0: return r[2], false, nil        // 正常发号
default:                                        // 冷路径：键缺失
    init, _ := loadNextSeqFromPG(ctx, convID)
    return initSeqAndIncr(ctx, convID, init)    // SET NX + INCR，仍然原子
}
```

### 2.1 冷路径为什么必须两阶段

**初值不能在热路径里预先查。** 如果每条消息都先 `SELECT GREATEST(...)` 再调脚本，等于把一次 PG 查询加回每条消息，收益立刻被吃掉。

正确做法是脚本只回答"键在不在"，缺失时调用方再走一次 PG 装载 + `SET NX + INCR`。冷路径每个会话只走一次（之后进程内标记 + Redis 键都在），频率可忽略。

### 2.2 幂等标记为什么不进脚本

`SETNX msg:idem:...` 必须在 **INSERT 提交之后** 才能写。否则提交失败但幂等键已写，客户端重发会被误判为重复，消息永久丢失。

所以它留在落库之后，与 presence 定位合并成一条 pipeline：

```go
pipe := rdb.Pipeline()
pipe.SetNX(ctx, idemKey, "1", 5*time.Minute)
pipe.Eval(ctx, presenceScript, ...)
```

## 三、实测：往返降 67%，延迟 0

单变量、两臂各 3 轮交替、约 1000 msg/s：

| 轮次 | `evalsha`/条 | `incr`/条 | `exists`/条 | 合计/条 |
|---|---|---|---|---|
| 改前（中位） | 1.02 | 1.03 | 1.03 | **3.102** |
| 改后（中位） | 1.02 | 0 | 0 | **1.023（−67%）** |

延迟侧：

| 指标 | 改前 | 改后 | 变化 |
|---|---|---|---|
| p50 | 24 ms | 24 ms | **0.0%** |
| p95 | — | — | +3.1% |
| p99 | — | — | −2.5% |

### 3.1 为什么"降 67% 却不降延迟"

逐消息分段 trace 给出了精确答案：省下的 Redis 段成本 **3.71 ms**，其中 **2.80 ms 被紧随其后的 PG 段吸收**（取连接排队 3.53 → 4.97 ms，`pg:messages` 自身 4.29 → 5.12 ms），净剩 **0.91 ms**，与实测墙钟差 0.93 ms 吻合到 0.02 ms。

```mermaid
flowchart LR
    R["Redis 段<br/>15.54 → 11.83 ms<br/>省 3.71"] --> P["PG 段<br/>7.96 → 10.76 ms<br/>多 2.80"]
    P --> E["端到端<br/>23.88 → 23.38 ms<br/>净省 0.50"]
    R -. "省下的时间<br/>变成下游排队" .-> P
    style R fill:#e6f7ff
    style P fill:#ffe6e6
```

这就是队列守恒：**上游提速的部分会等量转成瓶颈段的排队**，除非上游提速到"不再是瓶颈"或瓶颈段也被削。

因此这个改动的正确收益表述是"**Redis 命令量下降约 67%**"（1000 msg/s 下少约 2000 ops/s），**不能写成延迟或吞吐提升**。它的真实价值在三处：

- 降低 Redis 单实例压力，为后续 5 万 msg/s 留余量；
- 把"限流 → 幂等 → 发号"从"应用侧编排"变成"Redis 内原子"，消除了中间被穿插的语义风险；
- 少两次网络往返，在高并发下减少 goroutine 占用时间。

## 四、坑点

1. **Redis Cluster 下三个键必须同槽**。否则报 `CROSSSLOT Keys in request don't hash to the same slot`。现在就该把键名改成 hash tag：`rate:{single_1_2}` / `idem:{single_1_2}:...` / `seq:{single_1_2}`。改名等于丢号，必须连同迁移脚本一起做。
2. **`EXISTS` 与 `INCR` 顺序不能换**。先发号再判幂等，重发会拿新号产生洞。跳号本身无害，但不应该让重发常态化跳号。
3. **限流计数在重发时也会 +1**。这是既有行为（限流在幂等之前），保持即可；若要让重发不计配额，属于产品语义变更，别在性能优化里顺手改。
4. **脚本失败时的降级要整体回退**，不能"失败后只补做其中一步"。当前用 `MSG_ALLOC_LUA=0` 可切回三段式，用于同轮 A/B，也可作为故障逃生门。
5. **回退路径曾有一个双计缺陷**：`handleUplink` 前置限流 + `allocThreeSteps` 内部再限流，导致回退模式实测 4.13 次往返/条、限流阈值被砍半。已修，但说明"两条路径"本身是缺陷温床——回退路径必须与主路径跑同一组用例。
6. **miniredis 的 Lua 是子集**。`EXISTS`/`INCR`/`EXPIRE` 可用，`TIME`、`cjson`、`pcall` 可能不支持，CI 会挂而线上正常。
7. **`EVALSHA` 的 `NOSCRIPT`**：`redis.NewScript` 会自动降级到 `EVAL`；Redis 重启/主从切换后第一次调用多一次往返是正常现象，不要在业务层加重试。

## 五、还能往哪走

| 方向 | 收益 | 说明 |
|---|---|---|
| 与批量写入结合 | 大 | 组提交后热路径脚本退化为"限流 + 幂等"，发号改成按会话 `INCRBY n` 一次取一批 |
| presence 定位合进 Lua | 降 p50 约 1 ms | 两个键 `ZRANGEBYSCORE` + `HMGET` 有数据依赖，适合一次脚本；见 [下行投递](../边缘与下行/02-下行投递-定向下行与扇出批量化.md) |
| 幂等标记与 presence 合并 pipeline | 省 1 次往返 | 已在落库尾部，属于"非瓶颈段"，优先级低于组提交 |
| 键名 hash tag 改造 | 为 Cluster 铺路 | 零收益但零成本，越早做越好 |

## 六、验收口径

| 指标 | 期望 | 反证 |
|---|---|---|
| 每消息 `eval/evalsha` 次数 | 从约 3 降到约 1 | 仍约 3 = 未生效 |
| 429 比例 | 保持 0（未超阈值时） | 出现 429 = 计数逻辑写错 |
| 幂等 | 同 `clientMsgId` 发 1000 次 | 只落 1 行、seq 只 +1 |
| 冷启动 | 清空 Redis 后首条消息 | 从 `PG 最大值 + 余量` 起 |
| 延迟 | **不要期待下降** | p50 不变是正常结果，不是失败 |
