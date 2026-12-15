# Redis 命令详解:在线状态(presence)与设备邮箱(inbox)

> 面向对象:想读懂 `gateway/internal/presence`、`gateway/internal/mailbox`、`biz/internal/service/{presence,mailbox,seq}.go` 的读者。
> 目标:搞清楚这些代码里每一条 Redis 命令在做什么、为什么这么用、有哪些坑。
> 结论先行:这套代码只用 Redis 做了三件事——**记在线**、**记设备**、**补漏帧**;核心数据结构是 **ZSET(有序集合)** 和 **HASH**。

---

## 0. 一句话结论

| 业务问题 | Redis 结构 | 关键技巧 |
|---|---|---|
| 谁在线?在哪台网关? | `ZSET` + `HASH` | **score 存"过期时刻"**,读时拿 `now` 当过滤条件 |
| 这台设备断线期间漏了哪些帧? | `ZSET` | **score 存消息序号 dseq**,按"已收到的序号"取区间 |
| 帧怎么跨副本实时送达? | `PUBLISH/SUBSCRIBE` | 频道 `gw:downlink`,丢了靠邮箱 + REST 兜底 |
| 会话消息序号怎么发? | `STRING` | `INCR` 原子自增 + Lua 合并限流/幂等 |

---

## 1. Redis 基础回顾

### 1.1 为什么用 Redis

- **内存 KV**:读写微秒级,适合高频的在线状态与序号分配。
- **单线程执行命令**:每条命令天然串行、原子,不需要自己加锁。
- **支持 TTL**:key 可以自动过期。
- **数据结构丰富**:字符串、哈希、列表、集合、有序集合,不用自己序列化整个对象。
- **Pub/Sub**:跨进程广播,网关多副本之间靠它转发下行帧。

### 1.2 五种基础类型

| 类型 | 结构 | 本项目用途 | 代表命令 |
|---|---|---|---|
| string | 一个 key 一个值 | 序号计数器(`dseq`、`conv:seq`)、幂等标记 | `SET/GET/INCR/SETNX` |
| hash | field → value | `presence:{uid}:meta` 存设备→副本映射 | `HSET/HGET/HMGET/HDEL` |
| list | 双向链表 | 本项目未用 | `LPUSH/LRANGE` |
| set | 无序去重集合 | 本项目未用 | `SADD/SMEMBERS` |
| zset | member 唯一 + score 排序 | 在线表、设备全集、设备邮箱 | `ZADD/ZRANGEBYSCORE/...` |

### 1.3 ZSET(有序集合)是什么

ZSET 里每个元素叫 **member**,每个 member 绑定一个 **score**(IEEE-754 double):

```
member        score
dev-A         1730000060000
dev-B         1729999990000
dev-C         1730000120000
```

特性:

1. **member 唯一**:同一个 member 再写入,是"更新 score",不是新增。
2. **按 score 自动升序排列**;score 相同则按 member 字典序。
3. 支持三种查询方式:
   - 按**排名**取:`ZRANGE key 0 -1`(第 0 个到最后一个)
   - 按 **score 区间**取:`ZRANGEBYSCORE key min max`
   - 按 score 取**排名**:`ZRANK key member`
4. 底层是跳表 + 哈希表,区间查询是 O(log N + M)。

本项目把 score 当成三种"业务数字":

| key | score 含义 | 为什么用 score |
|---|---|---|
| `presence:{uid}` | 该设备的**过期时刻**(毫秒) | 读时用当前时间过滤,自动忽略过期设备 |
| `gw:devices:{uid}` | 该设备**最近活跃时间**(毫秒) | 只需要"全量设备",时间仅作记录 |
| `gw:inbox:{uid}:{dev}` | 该帧的**下行序号 dseq** | 按序号区间取"客户端还没收到的帧" |

### 1.4 为什么 score 能当"过期时间"

Redis 的 TTL 只能作用于**整个 key**,不能作用于 ZSET 里的**单个 member**。但在线状态需要"每台设备各自过期",所以:

- 每台设备是一个 member,score 写"它本该过期的毫秒时间戳";
- 读的时候用当前时间 `now` 当下界:`ZRANGEBYSCORE key now +inf`,score 小于 now 的成员自然被过滤掉;
- 续约 = 把该 member 的 score 改成新的过期时刻(重新 `ZADD`)。

代价:过期的 member **不会物理删除**,只是永远查不到。好在同一个 `deviceId` 反复上线只是覆盖 score,不会无限增长;真正的清理靠优雅断开时的 `ZREM`。

### 1.5 时间精度:为什么全用毫秒

- Redis 的 score 是 double,能精确表示的整数上限是 2^53 ≈ 9.007×10^15;
- 当前毫秒时间戳约 1.7×10^12,远小于上限,精确无损;
- 如果用秒,1 秒内的并发上线/过期判断会互相打架,所以统一用 `UnixMilli()`。

---

## 2. 本项目 key 一览

| key | 类型 | 成员/字段 | 值/score | 写入方 | 读取方 |
|---|---|---|---|---|---|
| `presence:{uid}` | ZSET | deviceId | score = 过期时刻(ms) | 网关 `Register/Refresh` | biz `FilterOnline/ReplicaOf` |
| `presence:{uid}:meta` | HASH | deviceId | `"{replica}:{socketId}"` | 网关 `Register` | biz `HGet/HMGet` |
| `gw:devices:{uid}` | ZSET | deviceId | score = 最近活跃(ms) | 网关 `touchDevice` | biz `DevicesOf` |
| `gw:inbox:{uid}:{dev}` | ZSET | 整帧 JSON | score = dseq | biz `AppendInbox` | 网关 `Replay/Trim` |
| `gw:dseq:{uid}:{dev}` | STRING | — | 单调计数器 | biz `AssignDseq` | biz |
| `conv:seq:{convId}` | STRING | — | 会话消息序号 | biz `NextSeq` | biz |
| `conv:rate:{convId}` | STRING | — | 限流窗口计数 | biz Lua | biz |
| `msg:idem:{convId}:{sender}:{clientMsgId}` | STRING | — | 幂等标记 | biz | biz |
| `gw:downlink` | 频道 | — | 帧 JSON | biz `PUBLISH` | 网关 `SUBSCRIBE` |

整体数据流:

```mermaid
flowchart LR
    C["客户端"] -->|"WS 上行"| G["gateway 网关"]
    G -->|"ZADD / HSET / EXPIRE"| R[("Redis")]
    B["biz 业务层"] -->|"ZRANGEBYSCORE / HMGET"| R
    B -->|"PUBLISH gw:downlink"| R
    R -->|"SUBSCRIBE gw:downlink"| G
    B -->|"INCR dseq + ZADD inbox"| R
    G -->|"ZRANGEBYSCORE / ZREMRANGEBYSCORE"| R
```

---

## 3. go-redis 用法基础

### 3.1 每个命令都返回一个 Cmd 对象

go-redis 的方法不会直接返回 `(值, error)`,而是返回一个"命令对象",再从中取值:

```go
// 方式一:Result() 返回具体类型 + error
n, err := rdb.ZAdd(ctx, key, z).Result()

// 方式二:只要 error
err := rdb.ZAdd(ctx, key, z).Err()

// 方式三:只取值,忽略 error(失败时是零值)
n := rdb.ZAdd(ctx, key, z).Val()
```

本项目用到的 Cmd 类型:

| 方法 | 返回的 Cmd | Result() 类型 |
|---|---|---|
| `ZAdd` | `*IntCmd` | `int64`(新增成员数) |
| `ZRem` / `ZRemRangeByScore` / `ZRemRangeByRank` | `*IntCmd` | `int64`(删除数) |
| `ZCard` / `Exists` / `Incr` | `*IntCmd` | `int64` |
| `ZRange` / `ZRangeByScore` | `*StringSliceCmd` | `[]string` |
| `ZRangeByScoreWithScores` | `*ZSliceCmd` | `[]redis.Z` |
| `HSet` / `HDel` | `*IntCmd` | `int64` |
| `HGet` | `*StringCmd` | `string` |
| `HMGet` | `*SliceCmd` | `[]any` |
| `Expire` / `SetNX` | `*BoolCmd` | `bool` |
| `Publish` | `*IntCmd` | `int64`(收到消息的订阅者数) |

### 3.2 redis.Nil 不是"空",是"不存在"

- `GET key`、`HGET key field`、`ZSCORE key member` 在目标不存在时返回 **`redis.Nil` 这个特殊 error**;
- `ZRANGE`、`ZRANGEBYSCORE`、`HMGET` 这类"返回集合"的命令,目标不存在时返回**空切片**或**含 nil 元素的切片**,error 是 nil;
- 判断写法:

```go
if err == redis.Nil {        // biz 侧封装成 isRedisNil
    // key/field 不存在,属于正常情况
}
```

### 3.3 两个常用结构体

```go
// ZSET 的成员:Score 是排序/区间依据,Member 是内容
redis.Z{Score: float64(time.Now().UnixMilli()), Member: deviceID}

// 按 score 区间查询的参数
redis.ZRangeBy{
    Min:    "(1730000000000", // "(" 表示开区间
    Max:    "+inf",           // 正无穷
    Offset: 0,
    Count:  8,                // 对应 LIMIT offset count
}
```

`Min`/`Max` 之所以是字符串:Redis 允许 `(`(开区间)、`[`(闭区间,默认)、`-inf`、`+inf` 这些语法,go-redis 原样透传。

### 3.4 Pipeline / TxPipeline / Lua 的区别

| 方式 | 网络往返 | 原子性 | 适用场景 |
|---|---|---|---|
| 逐条执行 | N 次 | 单条命令原子 | 命令少、有数据依赖 |
| `Pipeline` | 1 次 | **不保证**:中间某条失败,其它照常执行 | 批量读,允许部分失败 |
| `TxPipeline` | 1 次 | `MULTI/EXEC` 包裹,执行期间不插入其它客户端命令 | 多条写需要"一起生效" |
| Lua 脚本 | 1 次 | 整个脚本原子执行 | 需要"读 → 判断 → 写"的逻辑 |

注意:**Redis 事务没有回滚**。`MULTI/EXEC` 中某条命令运行时出错(比如类型不对),已执行的命令不会撤销,只是把错误返回给你。`TxPipeline` 的价值是"打包 + 不被其它命令插队",不是"要么全成功要么全失败"。

#### 3.4.1 两者最本质的区别:能不能"看了结果再决定下一步"

`TxPipeline` 里的命令在**发送前就已经全部确定**了。`MULTI` 之后每条命令只是被排进队列,服务端回 `QUEUED`;真正的执行发生在 `EXEC`,执行完才把结果数组一次性返回。也就是说:

- 第一条命令的结果,无法影响第二条命令**是否执行**;
- 中间不能写 `if`;
- 只能在 `EXEC` 之后,由客户端拿到数组再自己做判断。

Lua 脚本不一样:脚本在 Redis 服务端**一次跑完**,里面可以 `GET` 一个值、用 `if` 判断、再决定要不要 `INCR`、最后 `return` 一个自定义结果。整个脚本仍然原子,中间不会插入别的客户端命令。

用时间线对比:

```mermaid
sequenceDiagram
    participant App as 应用
    participant R as Redis
    Note over App,R: TxPipeline:命令在发送前就定死
    App->>R: MULTI
    App->>R: INCR conv:rate
    App->>R: GET msg:idem
    App->>R: INCR conv:seq
    App->>R: EXEC
    R-->>App: [3, "1", 108]
    Note over App: 此时才知道前两步的结果,<br/>但 seq 已经被占用了

    Note over App,R: Lua:判断发生在服务端
    App->>R: EVAL script KEYS[3] ARGV[...]
    R->>R: INCR rate,超限则直接 return
    R->>R: 查幂等键,命中则直接 return
    R->>R: INCR seq
    R-->>App: {0, 0, 108}
```

#### 3.4.2 用本项目的真实例子看

**例子 A:`AppendInbox`(适合 TxPipeline)**

```go
pipe := db.Redis().TxPipeline()
pipe.ZAdd(ctx, inboxKey, redis.Z{Score: float64(dseq), Member: string(frame)})
pipe.ZRemRangeByRank(ctx, inboxKey, 0, -(InboxMax + 1))
pipe.Expire(ctx, inboxKey, InboxTTL)
_, err := pipe.Exec(ctx)
```

三条命令互不依赖:先写帧、再修剪、再续期。没有"读了结果再决定"的需求,用 `TxPipeline` 最简单:一次往返、不被插队、失败能定位到具体命令。

**例子 B:`allocScript`(必须用 Lua)**

需求是:先看限流计数有没有超,超了就不发号;没超再看这条消息是不是重复,重复也不发号;都没问题才 `INCR` 发号。

如果硬用 `TxPipeline`,命令在发送前就定死了,`INCR conv:seq` 一定会执行——即使前面发现被限流/重复,号已经被占掉了(白占号,还会让正常消息跳号)。所以只能把这段"读 → 判断 → 写"整体交给 Lua:

```lua
local n = redis.call('INCR', KEYS[1])          -- 限流计数
if n > max then return {1, 0, -1} end          -- 超限:直接返回,不发号
if redis.call('SET', KEYS[2], '1', 'NX', 'PX', ttl) == false then
  return {0, 1, -1}                            -- 幂等命中:直接返回,不发号
end
return {0, 0, redis.call('INCR', KEYS[3])}     -- 真正发号
```

#### 3.4.3 完整对比

| 维度 | TxPipeline(MULTI/EXEC) | Lua 脚本 |
|---|---|---|
| 命令何时确定 | 发送前就固定 | 运行时由脚本决定 |
| 能否根据中间结果分支 | **不能** | 能(`if/else`、循环) |
| 能否返回计算结果 | 只能返回每条命令各自的结果 | 能 `return` 任意结构(数字/数组) |
| 原子性 | 执行期间不插入其它命令 | 同左 |
| 出错回滚 | 不回滚 | 不回滚(出错前已执行的写仍然生效) |
| 阻塞 Redis 的时长 | 取决于命令条数,通常很短 | 取决于脚本逻辑,长脚本风险更大 |
| 调试难度 | 低,每条命令都能在日志/Slowlog 里看到 | 高,要单独调试脚本 |
| Cluster 要求 | 涉及的 key 需同槽 | 所有 `KEYS` 需同槽 |
| 典型用途 | 批量写、批量读、无依赖的多步操作 | 限流、幂等、发号、库存扣减等"读-判断-写" |

#### 3.4.4 怎么选

```
多条命令需要打包成一次往返吗?
├─ 不需要 → 逐条执行(逻辑最清楚)
└─ 需要 → 命令之间有没有"读结果决定后续"的依赖?
          ├─ 没有 → TxPipeline(可以容忍部分失败时用普通 Pipeline)
          └─ 有   → 冲突频繁吗?
                    ├─ 不频繁 → WATCH + MULTI/EXEC(乐观锁,冲突就重试)
                    └─ 频繁/要求强一致 → Lua
```

补充:`WATCH` 是 Redis 提供的乐观锁——先 `WATCH key`,再 `MULTI/EXEC`;如果 key 在 `EXEC` 前被别人改过,`EXEC` 返回 nil,应用层重试。它适合"读-判断-写"但冲突很少的场景;冲突多时重试成本高,不如 Lua 一次做完。

---

## 4. 命令逐个详解

下面按项目里出现的顺序讲。每条都给出:作用、语法、返回值、本项目用法、坑。

### 4.1 ZADD:写入/更新 ZSET 成员

**作用**:向有序集合添加成员,或更新已有成员的 score。

```
ZADD key [NX|XX] [GT|LT] [CH] [INCR] score member [score member ...]
```

**返回值**:默认返回**新增**的成员数(更新已有成员不算);加 `CH` 后返回"新增 + 被修改"的总数。

**选项**:

| 选项 | 含义 |
|---|---|
| `NX` | 只新增,不更新已存在的成员 |
| `XX` | 只更新,不新增成员 |
| `GT` | 只在新 score 更大时更新 |
| `LT` | 只在 score 更小时更新 |
| `CH` | 返回值改为"变化数" |
| `INCR` | 把 score 当增量,返回新 score(类似 ZINCRBY) |

**本项目用法**:

```go
// presence.go:49 上线/心跳:把该设备的过期时刻推后
pipe.ZAdd(ctx, "presence:123", redis.Z{
    Score:  float64(time.Now().Add(ttl).UnixMilli()),
    Member: "dev-A",
})

// presence.go:70 记录设备最近活跃时间
pipe.ZAdd(ctx, "gw:devices:123", redis.Z{
    Score:  float64(time.Now().UnixMilli()),
    Member: "dev-A",
})

// biz mailbox.go:76 入邮箱:score = 下行序号 dseq
pipe.ZAdd(ctx, "gw:inbox:123:dev-A", redis.Z{
    Score:  float64(dseq),
    Member: string(frameJSON),
})
```

**坑**:

- 返回 `0` **不代表失败**,可能只是"更新了一个已存在的 member";
- 同一个 member 重复 `ZADD` = 更新 score,不会产生两条;
- 不要用 `ZADD` 做"去重判断",要去重请用 `SETNX` 或 Lua。

### 4.2 ZRANGE:按排名取成员

**作用**:按 score 排好序后的**下标**取一段。

```
ZRANGE key start stop [WITHSCORES]
```

- 下标从 0 开始,`-1` 表示最后一个,`-2` 倒数第二个;
- 越界不会报错,返回空或截断结果;
- `WITHSCORES` 连 score 一起返回。

**本项目用法**:

```go
// biz mailbox.go:60 取该用户 24h 内出现过的全部设备
db.Redis().ZRange(ctx, "gw:devices:123", 0, -1).Result()
```

**坑**:`ZRANGE key 0 -1` 是全量扫描,成员很多时(几万以上)会阻塞 Redis,应改用 `ZSCAN` 分批。本项目设备数很小,可以接受。底层原理(单线程事件循环、跳表、ZSCAN 游标)详见 [ZRANGE全量扫描与ZSCAN原理.md](./ZRANGE全量扫描与ZSCAN原理.md)。

### 4.3 ZRANGEBYSCORE:按 score 区间取成员(项目里最核心的读命令)

**作用**:取 score 落在 `[min, max]` 内的成员。

```
ZRANGEBYSCORE key min max [WITHSCORES] [LIMIT offset count]
```

- 默认**闭区间**;`(` 前缀表示**开区间**,例如 `(100` 表示 > 100;
- `-inf` / `+inf` 表示负无穷/正无穷;
- `LIMIT offset count` 分页。

**本项目三处用法**:

```go
// ① biz presence.go:44 在线判定:score >= now 说明还没过期
pipe.ZRangeByScore(ctx, "presence:123", &redis.ZRangeBy{
    Min: now, Max: "+inf", Count: 1,
})
// 返回非空 = 至少有一台设备在线

// ② biz presence.go:73 查副本:最多取 8 台在线设备
rdb.ZRangeByScore(ctx, "presence:123", &redis.ZRangeBy{
    Min: now, Max: "+inf", Offset: 0, Count: 8,
})

// ③ gateway mailbox.go:56 重放缺口帧:dseq 严格大于 after
rdb.ZRangeByScoreWithScores(ctx, "gw:inbox:123:dev-A", &redis.ZRangeBy{
    Min: "(42", Max: "+inf",   // "(" = 开区间,不包含 42
}).Result()
```

**为什么用开区间**:客户端说"我已经收到 42",重放就必须从 43 开始,不能把 42 再发一遍。

**`WITHSCORES` 的意义**:邮箱里 member 是整帧 JSON,score 是 dseq。网关要告诉客户端"这次重放到哪了",必须把 score 取回来,所以用 `ZRangeByScoreWithScores`,返回 `[]redis.Z{Score, Member}`。

**坑**:

- `Count` 要配合 `Offset`(go-redis 里任一非 0 就会发送 `LIMIT`);
- 从 Redis 6.2 起官方推荐新命令 `ZRANGE key min max BYSCORE`,旧命令仍兼容;
- 区间过大 + 结果过多会阻塞 Redis(单线程),在线表规模小,问题不大。

### 4.4 ZREMRANGEBYSCORE:按 score 区间删除

**作用**:删除 score 在 `[min, max]` 内的成员,返回删除数量。

```
ZREMRANGEBYSCORE key min max
```

**本项目用法**:

```go
// gateway mailbox.go:77 客户端确认收到 upto 之前的帧,全部删掉
rdb.ZRemRangeByScore(ctx, inboxKey, "-inf", strconv.FormatInt(upto, 10))
```

上界是**闭区间**,`upto` 那条也会被删——这正是想要的:客户端说"我收到 42 了",42 及之前的都不再需要。

**坑**:区间写错会把没确认的帧删掉,导致客户端永久丢帧(只能靠 REST `/sync` 兜底)。删除前确认 `upto` 来自客户端确认值,而不是自己猜的。

### 4.5 ZREM:按 member 删除

**作用**:删掉指定成员,返回实际删除数量(不存在返回 0)。

```
ZREM key member [member ...]
```

**本项目用法**:

```go
// gateway presence.go:79 优雅断开:把这台设备从在线表摘掉
pipe.ZRem(ctx, "presence:123", "dev-A")
```

**坑**:非优雅断开(进程崩溃、断网)不会走到 `ZREM`,所以在线表必须有 score 过期机制兜底——这就是 4.1 里 score 存过期时刻的原因。

### 4.6 ZREMRANGEBYRANK:按排名区间删除

**作用**:按排序后的下标删除,`-1` 是最后一个。

```
ZREMRANGEBYRANK key start stop
```

**本项目用法**(环形缓冲):

```go
// biz mailbox.go:78 只保留最新 InboxMax=500 条
pipe.ZRemRangeByRank(ctx, inboxKey, 0, -(500 + 1))
```

推导(负下标先加 `len` 换算成非负下标,再和 start 比较):

| 当前条数 len | stop = -(500+1) = -501 换算后 | 结果 |
|---|---|---|
| 400 | -501 + 400 = -101(仍为负,小于 start=0) | 区间为空,不删 |
| 500 | -501 + 500 = -1(小于 start=0) | 区间为空,不删 |
| 501 | -501 + 501 = 0 | 删除 rank 0..0,即最旧 1 条,保留最新 500 |

**注意区分两种 -1**:

- `ZREMRANGEBYRANK key 0 -1` 里的 `-1` 是"最后一个"的语法简写,会删光全部;
- 而 `stop=-(500+1)` 在 len=500 时算出来的 `-1` 是"换算后的下标",已经小于 start=0,所以是空区间。

看起来都是 -1,含义完全不同——这是负下标最容易踩的坑。写这类"环形修剪"时,测试要覆盖 len = 上限-1 / 上限 / 上限+1 三种情况。

### 4.7 HSET / HGET / HMGET / HDEL:哈希

**作用**:HASH 是 field → value 的字典,适合存"一个对象的多个属性"。

```
HSET key field value [field value ...]   // 返回新增的 field 数(更新不算)
HGET key field                            // 不存在返回 redis.Nil
HMGET key field [field ...]               // 返回等长数组,不存在的元素是 nil
HDEL key field [field ...]                // 返回删除的 field 数
```

**本项目的 meta 表**:

```
key:   presence:123:meta
field: dev-A
value: "gw-1:ab12cd34"     ← "副本ID:socketID"
```

| 命令 | 代码位置 | 用途 |
|---|---|---|
| `HSET` | `gateway/presence.go:50` | 上线时写"这台设备在哪台网关的哪条 socket" |
| `HGET` | `biz/presence.go:86` | 定向投递:查某台设备所在副本 |
| `HMGET` | `biz/presence.go:77/159` | 批量查多台设备的副本 |
| `HDEL` | `gateway/presence.go:80` | 断开时删掉 |

**坑**:

- `HGET` 不存在返回 `redis.Nil`;`HMGET` 不存在返回 **nil 元素数组**,error 为 nil,遍历时要判 `m != nil`;
- `HSET` 返回 0 表示"只是更新",不是失败;
- HASH 没有"field 级别 TTL",清理只能靠 `HDEL` 或整个 key 过期。

### 4.8 EXPIRE:给整个 key 设过期

**作用**:设置 key 的存活时间,到期自动删除。

```
EXPIRE key seconds          // 秒
PEXPIRE key milliseconds    // 毫秒
EXPIREAT key unix-seconds   // 指定时间点(秒)
PEXPIREAT key unix-ms       // 指定时间点(毫秒)
TTL key / PTTL key          // 查询剩余时间:-1 无过期,-2 key 不存在
```

**本项目用法**:

```go
// gateway presence.go:71 设备全集保留 24h,每次写入都续期
pipe.Expire(ctx, "gw:devices:123", 24*time.Hour)

// biz mailbox.go:79 邮箱保留 10 分钟,每次写帧都续期
pipe.Expire(ctx, inboxKey, 10*time.Minute)
```

**坑**:

- 每写一次就 `EXPIRE` 一次 = 重置倒计时,效果是"最后一次活跃后 N 秒过期";
- `EXPIRE` 作用在 **key** 上,不是 member/field;在线表不能靠它,只能靠 score;
- `TTL` 返回 `-1` 表示"key 存在但没设过期时间"(即当前不会自动删除),返回 `-2` 表示 key 不存在。

### 4.9 INCR:原子自增

**作用**:把字符串当整数 +1,返回自增后的值。

```
INCR key
```

- key 不存在时按 0 处理,`INCR` 后为 1;
- 值不是整数会报错;
- 上限是 int64(9.22×10^18),超出报错。

**本项目用法**:

```go
// biz mailbox.go:65 每台设备的下行序号
db.Redis().Incr(ctx, "gw:dseq:123:dev-A").Result()

// biz seq.go:105 会话消息序号
rdb.Incr(ctx, "conv:seq:conv-1").Result()
```

**坑**:Redis 单线程执行,`INCR` 是原子的,不需要 `WATCH`/锁;但"先 GET 再 INCR"不是原子操作,要么直接用 `INCR`,要么放进 Lua(本项目 `seqLua` 就是干这个)。

### 4.10 DEL / EXISTS / SETNX

```
DEL key [key ...]        // 返回删除个数
EXISTS key [key ...]     // 返回存在的个数
SETNX key value          // 不存在才设置,返回 1/0
SET key value NX PX 300000  // 带过期的"不存在才设置"(SETNX + EXPIRE 的原子版)
```

**本项目用法**:

- `biz/seq.go:159` `Del("conv:seq:...")`:唯一索引确认序号冲突后,删掉计数器,下次重新装载;
- `biz/seq.go:404` `SetNX(idemKey, "1", 5*time.Minute)`:消息幂等标记。

**坑**:`SETNX` + `EXPIRE` 分两条命令不是原子的(第一条成功、第二条失败就永远不过期);go-redis 的 `SetNX` 带过期时间参数时,底层是一条 `SET key value NX PX ms`,没有这个问题。

### 4.11 PUBLISH / SUBSCRIBE:发布订阅

**作用**:向频道发消息,所有订阅者实时收到。

```
PUBLISH channel message        // 返回收到消息的订阅者数量
SUBSCRIBE channel [channel]    // 阻塞接收
```

**本项目用法**:

```go
// biz downlink.go:108 跨副本下行
db.Redis().Publish(ctx, "gw:downlink", payload)

// gateway backplane.go:45 每个网关副本订阅
sub := rdb.Subscribe(ctx, "gw:downlink")
```

**坑**:

- **不持久化**:订阅者断线期间的消息直接丢弃;
- `PUBLISH` 返回 0 表示当时没人在线,消息已经丢了;
- 所以本项目还有第二道兜底:设备邮箱 `gw:inbox`(断线重连补发)+ REST `/sync`(最终兜底);
- Cluster 模式下 `PUBLISH` 会广播到所有节点;`SUBSCRIBE` 使用的连接进入订阅态后不能再发普通命令(所以网关用了独立的 `subRdb` 客户端)。

### 4.12 Lua 脚本(EVAL)

**作用**:把多条命令打包成一个脚本,在 Redis 内**原子**执行,中间不会被其它客户端插入。

```lua
-- 语法示意
local v = redis.call('GET', KEYS[1])
if not v then
  redis.call('SET', KEYS[1], ARGV[1])
end
return redis.call('INCR', KEYS[1])
```

- `KEYS[n]` 是键(集群模式用于路由);
- `ARGV[n]` 是普通参数;
- go-redis 用 `redis.NewScript(...)` 预加载脚本,`script.Run(ctx, client, keys, args...)` 执行。

**本项目两段脚本**:

1. `biz/seq.go` `allocScript`:一次往返完成 **限流判定 → 幂等判定 → 发号**。顺序不能换:被限流或被幂等的消息不该白占号。
2. `biz/seq.go` `seqLua`:计数器不存在时,"GET + 条件 SET + INCR"必须在同一个脚本里,否则两个副本可能同时 SET,把已自增的值覆盖回初始值(重号)。

**坑**:

- 脚本执行期间会阻塞所有其它命令,脚本要短;
- 集群模式下脚本访问的所有 key 必须落在同一个 hash slot(键名通常要加 `{hashTag}`);
- 旧版 Redis 要求脚本是确定性的(不能有随机/时间依赖的写)。

### 4.13 其它 ZSET 命令速查

| 命令 | 作用 | 本项目 |
|---|---|---|
| `ZADD` / `ZAddNX` / `ZAddXX` / `ZAddGT` / `ZAddLT` | 写入/条件更新 | ✅ `ZADD` |
| `ZINCRBY` | score 原子加一个增量 | ❌ |
| `ZCARD` | 成员总数 | ❌ |
| `ZCOUNT` | score 区间内的成员数 | ❌ |
| `ZSCORE` / `ZMSCORE` | 取单个/多个成员的 score | ❌ |
| `ZRANK` / `ZREVRANK` | 正序/倒序排名 | ❌ |
| `ZRANGE` / `ZRANGE ... WITHSCORES` | 按排名取 | ✅ `ZRANGE` |
| `ZRANGEBYSCORE` | 按 score 区间取 | ✅ |
| `ZRANGEBYLEX` | 按 member 字典序区间取(score 必须相同) | ❌ |
| `ZRANGE ... BYSCORE / REV / LIMIT` | Redis 6.2+ 的统一写法 | ❌ |
| `ZREVRANGEBYSCORE` | 倒序按 score 取 | ❌ |
| `ZREM` | 按 member 删 | ✅ |
| `ZREMRANGEBYSCORE` | 按 score 区间删 | ✅ |
| `ZREMRANGEBYRANK` | 按排名区间删 | ✅ |
| `ZREMRANGEBYLEX` | 按字典序区间删 | ❌ |
| `ZPOPMIN` / `ZPOPMAX` | 弹出最小/最大的 N 个 | ❌ |
| `ZMPOP` | 多 key 弹出 | ❌ |
| `BZPOPMIN` / `BZPOPMAX` / `BZMPOP` | 阻塞版弹出(当队列用) | ❌ |
| `ZRANDMEMBER` | 随机取成员 | ❌ |
| `ZINTER` / `ZUNION` / `ZDIFF` | 集合交/并/差 | ❌ |
| `ZINTERSTORE` / `ZUNIONSTORE` / `ZDIFFSTORE` | 运算结果存新 key | ❌ |
| `ZINTERCARD` | 交集基数 | ❌ |
| `ZSCAN` | 游标分批遍历 | ❌ |

---

## 5. 业务链路:命令是怎么串起来的

### 5.1 连接上线(网关写)

```mermaid
sequenceDiagram
    participant C as 客户端
    participant G as 网关
    participant R as Redis
    C->>G: WS 握手 + JWT
    Note over G: 一个 TxPipeline,一次网络往返
    G->>R: ZADD presence:{uid} score=过期时刻 member=deviceId
    G->>R: HSET presence:{uid}:meta deviceId=replica:socketId
    G->>R: ZADD gw:devices:{uid} score=当前时间 member=deviceId
    G->>R: EXPIRE gw:devices:{uid} 86400
    R-->>G: 执行完成
```

对应代码:`gateway/internal/presence/presence.go:45 Register`。

### 5.2 心跳续约(网关写)

```mermaid
sequenceDiagram
    participant G as 网关
    participant R as Redis
    G->>R: ZADD presence:{uid} score=新的过期时刻
    G->>R: ZADD gw:devices:{uid} score=当前时间
    G->>R: EXPIRE gw:devices:{uid} 86400
```

对应代码:`Refresh`。只推后过期时刻,不改 meta。

### 5.3 在线判定与定向投递(biz 读)

```mermaid
sequenceDiagram
    participant B as biz
    participant R as Redis
    B->>R: ZRANGEBYSCORE presence:{uid} now +inf LIMIT 0 8
    R-->>B: 在线的 deviceId 列表
    B->>R: HMGET presence:{uid}:meta deviceA deviceB
    R-->>B: replicaA:socketA, replicaB:socketB
    Note over B: 按副本去重后,向对应网关投递
```

对应代码:`biz/internal/service/presence.go:70 ReplicaOf`、`127 ReplicaOfBatch`。
`FilterOnline`(`:35`)更简单,只要 `Count:1` 判断"有没有"。

### 5.4 下行入箱(biz 写)

```mermaid
sequenceDiagram
    participant B as biz
    participant R as Redis
    B->>R: INCR gw:dseq:{uid}:{dev}
    R-->>B: dseq
    Note over B: TxPipeline
    B->>R: ZADD gw:inbox:{uid}:{dev} score=dseq member=帧JSON
    B->>R: ZREMRANGEBYRANK gw:inbox:{uid}:{dev} 0 -(500+1)
    B->>R: EXPIRE gw:inbox:{uid}:{dev} 600
```

对应代码:`biz/internal/service/mailbox.go:74 AppendInbox`,dseq 由 `:64 AssignDseq` 分配。

### 5.5 重连重放与确认修剪(网关读写)

```mermaid
sequenceDiagram
    participant C as 客户端
    participant G as 网关
    participant R as Redis
    C->>G: resume 帧(lastDseq=42)
    G->>R: ZRANGEBYSCORE gw:inbox:{uid}:{dev} "(42" +inf WITHSCORES
    R-->>G: 43..N 的帧
    G->>C: 按 dseq 升序重放
    G->>C: resume.done(upto=N)
    C->>G: heartbeat(lastDseq=N)
    G->>R: ZREMRANGEBYSCORE gw:inbox:{uid}:{dev} -inf N
```

对应代码:`gateway/internal/mailbox/mailbox.go:51 Replay`、`:73 Trim`;调用侧在 `hub/conn.go` 的 `handleResume`。

---

## 6. 设计问答

### Q1:为什么在线状态用 ZSET,不用"SET + 另一个 HASH 存过期时间"?

用 SET + HASH 需要两次查询、两次判断,还要自己写清理逻辑;ZSET 把"成员 + 过期时刻"放在一个结构里,**一次区间查询**就能筛出所有还活着的设备。而且 `ZRANGEBYSCORE` 是跳表实现,区间扫描是 O(log N + M)。

### Q2:为什么 presence 的 key 不设 TTL?

presence 里存的是"每个用户的所有设备",TTL 只能整 key 过期;而且一个用户可能多设备、各自过期时间不同。所以只能用 score 做**成员级**过期。key 本身的数据量有界(设备数有限),不需要 TTL 兜底。

### Q3:为什么 `ReplicaOf` 取 `Count: 8`,而 `FilterOnline` 只要 `Count: 1`?

- `FilterOnline` 只关心"在不在线",取到 1 条就能返回;
- `ReplicaOf` 要知道"投给哪几个网关副本",一个用户可能同时有多台设备连在不同副本,取 1 条会漏投(这是历史 bug,见 `biz/presence.go:63` 注释);8 是一个经验上限,超过 8 台设备的场景极少。

### Q4:为什么邮箱用 dseq,不用时间戳当 score?

- 时间戳可能重复(同一毫秒多条),ZSET 的 score 允许重复,但"取 > 某时刻"会把同一毫秒的帧漏掉或重发;
- dseq 是每设备单调递增的整数,`(after` 开区间能精确表达"从下一条开始";
- 顺序稳定:score 唯一,重放顺序确定。

### Q5:为什么确认修剪用 `ZREMRANGEBYSCORE` 而不是 `ZREM`?

`ZREM` 需要把每条要删的 member 都传过去,而 member 是整帧 JSON(很大);`ZREMRANGEBYSCORE -inf upto` 只要两个数字,服务端自己扫描删除,网络开销小得多。

### Q6:为什么 `AppendInbox` 用 TxPipeline,而不用普通 Pipeline?

入箱是"写帧 + 修剪 + 续期"三件事,希望它们尽量一起生效;TxPipeline 用 `MULTI/EXEC` 包住,不会被其它命令插在中间。普通 Pipeline 只是批量发送,中间可能插入别人的命令。

### Q7:消息跳号可以吗?

可以。`seq` 只要求**单调递增**,不要求连续。取号成功但落库失败、或幂等重试多占一个号,都会造成跳号;客户端按 seq 排序和增量拉取,不依赖连续性。

---

## 7. 坑与注意事项汇总

| 坑 | 说明 |
|---|---|
| `ZADD` 返回 0 | 不是失败,是"更新了已存在的 member" |
| `ZRANGEBYSCORE` 默认闭区间 | 要"大于"必须写 `"(值"` |
| `ZREMRANGEBYSCORE` 上界闭区间 | 会删掉 `upto` 那条,通常是预期行为 |
| `ZREMRANGEBYRANK` 负下标 | `-1` 是最后一个,`0 -1` 是删全部,不是空区间 |
| `HGET` 缺失 vs `HMGET` 缺失 | 前者返回 `redis.Nil`;后者返回含 nil 的数组 |
| `EXPIRE` 只作用于 key | 不能给 ZSET 的单个 member 设 TTL |
| Pipeline 不保证原子 | 中间失败其它照跑,需要原子用 TxPipeline 或 Lua |
| Redis 事务无回滚 | 运行时错误不回滚已执行命令 |
| Pub/Sub 不持久化 | 订阅者不在线消息就丢,必须有邮箱/REST 兜底 |
| 大 key 扫描 | `ZRANGE 0 -1`、大区间 `ZRANGEBYSCORE` 会阻塞 Redis |
| Cluster 多 key | Lua/Pipeline 涉及的 key 必须同槽(hash tag) |
| double 精度 | score 精确整数上限 2^53,毫秒时间戳安全 |

---

## 8. 本地验证(redis-cli)

```bash
# 1) 模拟上线:设备 dev-A 60 秒后过期
redis-cli ZADD presence:123 1730000060000 dev-A
redis-cli HSET presence:123:meta dev-A gw-1:sock-abc
redis-cli ZADD gw:devices:123 1730000000000 dev-A
redis-cli EXPIRE gw:devices:123 86400

# 2) 模拟在线判定(now 用当前毫秒)
redis-cli ZRANGEBYSCORE presence:123 $(date +%s%3N) +inf WITHSCORES

# 3) 模拟过期的设备:写一个过去的时间
redis-cli ZADD presence:123 1 dev-OLD
redis-cli ZRANGEBYSCORE presence:123 $(date +%s%3N) +inf   # dev-OLD 不会出现

# 4) 模拟邮箱入箱与重放
redis-cli ZADD gw:inbox:123:dev-A 43 '{"type":"call:start"}'
redis-cli ZRANGEBYSCORE gw:inbox:123:dev-A '(42' +inf WITHSCORES
redis-cli ZREMRANGEBYSCORE gw:inbox:123:dev-A -inf 43

# 5) 观察实际发出的命令
redis-cli MONITOR
```

---

## 9. 代码索引

| 文件:行 | 命令 | 作用 |
|---|---|---|
| `gateway/internal/presence/presence.go:48` | `TxPipeline` | 上线三件事打包 |
| `:49` | `ZADD presence:{uid}` | 写设备过期时刻 |
| `:50` | `HSET presence:{uid}:meta` | 写设备所在副本/socket |
| `:71` | `EXPIRE gw:devices:{uid}` | 设备全集续期 24h |
| `:79` | `ZREM presence:{uid}` | 断开摘除设备 |
| `:80` | `HDEL presence:{uid}:meta` | 断开删除 meta |
| `gateway/internal/mailbox/mailbox.go:56` | `ZRANGEBYSCORE ... WITHSCORES` | 取缺口帧 |
| `:77` | `ZREMRANGEBYSCORE` | 删除已确认帧 |
| `biz/internal/service/presence.go:44` | `ZRANGEBYSCORE Count:1` | 在线判定 |
| `:73` | `ZRANGEBYSCORE Count:8` | 取在线设备 |
| `:77` | `HMGET presence:{uid}:meta` | 批量查副本 |
| `:86` | `HGET presence:{uid}:meta` | 单设备查副本 |
| `biz/internal/service/mailbox.go:60` | `ZRANGE 0 -1` | 取设备全集 |
| `:65` | `INCR gw:dseq` | 分配下行序号 |
| `:76` | `ZADD gw:inbox` | 帧入邮箱 |
| `:78` | `ZREMRANGEBYRANK` | 环形修剪 |
| `:79` | `EXPIRE gw:inbox` | 邮箱续期 10min |
| `biz/internal/service/seq.go:105` | `INCR conv:seq` | 会话消息序号 |
| `:159` | `DEL conv:seq` | 冲突后重建计数器 |
| `:404` | `SETNX msg:idem` | 幂等标记 |
| `biz/internal/service/downlink.go:108` | `PUBLISH gw:downlink` | 跨副本下行 |
| `gateway/internal/backplane/backplane.go:45` | `SUBSCRIBE gw:downlink` | 接收下行帧 |

---

## 10. 一页速记

- **ZSET score 是业务数字**:在线表 = 过期时刻,邮箱 = 消息序号,设备全集 = 活跃时间。
- **读在线状态**:`ZRANGEBYSCORE key now +inf`;过期成员靠这个条件被过滤,不靠删除。
- **读缺口帧**:`ZRANGEBYSCORE key "(已收序号" +inf WITHSCORES`;开区间是关键。
- **确认删除**:`ZREMRANGEBYSCORE key -inf 已收序号`,闭区间。
- **环形缓冲**:`ZADD` + `ZREMRANGEBYRANK 0 -(N+1)` + `EXPIRE`。
- **多写打包**:`TxPipeline`;需要"读-判断-写"原子性用 Lua。
- **Pub/Sub 不可靠**:只是实时通道,可靠投递靠邮箱 + REST。
