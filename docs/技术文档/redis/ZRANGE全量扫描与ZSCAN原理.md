# 为什么 `ZRANGE key 0 -1` 会阻塞 Redis,而 `ZSCAN` 不会

> 背景:项目里的 `DevicesOf` 用 `ZRANGE gw:devices:{uid} 0 -1` 取全部设备,注释里提醒"成员很多时会阻塞 Redis,应改用 ZSCAN"。
> 本文把这个"为什么"从头讲清楚:ZSET 底层怎么存、一条命令的开销花在哪、Redis 为什么会被一条读命令拖住、ZSCAN 又是怎么绕开的。

---

## 0. 一句话结论

- `ZRANGE key 0 -1` 要**一次性遍历全部 N 个元素**,并为每个元素分配内存、拼进回复缓冲;N 越大,这一条命令执行越久。
- Redis **执行命令是单线程**的:一条命令跑 50ms,同实例所有其它客户端的命令就都得排队 50ms——这叫**队头阻塞**,不是锁。
- `ZSCAN` 把"遍历全部"拆成很多次"只扫一小批哈希桶",**单次执行时间有上界**,所以不会长时间占住事件循环。

---

## 1. `ZRANGE key 0 -1` 到底做了什么

### 1.1 语义

```
ZRANGE key start stop [WITHSCORES]
```

- `start=0` 是第一个元素,`stop=-1` 是最后一个元素;
- 所以 `0 -1` 等价于"**按 score 升序,把整个集合从头到尾取出来**"。

### 1.2 官方复杂度

Redis 文档给 `ZRANGE` 的复杂度是:

```
O(log(N) + M)
```

- `N` 是整个集合的元素数;
- `M` 是**本次返回**的元素数。

对 `0 -1` 来说,`M = N`,所以实际是 **O(N)**。

### 1.3 这 O(N) 具体花在哪

一条命令的时间不是"读内存"这么简单,它包含四段:

| 阶段 | 做什么 | 成本 |
|---|---|---|
| ① 定位起点 | 按 rank 在跳表里找到第 0 个节点 | O(log N),很小 |
| ② 遍历 | 沿跳表/紧凑数组逐个走完 N 个元素 | O(N),缓存不友好 |
| ③ 构造回复 | 每个 member 复制进输出缓冲,score 转成字符串 | O(N),**大量内存分配** |
| ④ 写回 socket | 事件循环把输出缓冲分块写给客户端 | 取决于网络和对端读取速度 |

真正拖时间的通常是 ② + ③,而 ③ 的内存峰值约等于"整个集合序列化后的大小"。

### 1.4 输出缓冲的风险

Redis 的回复不是"边遍历边发",而是先写进**客户端输出缓冲**(一串固定大小的内存块),再由事件循环负责发出去。

- 集合有 100 万个元素、每个 100 字节 → 回复缓冲约 100MB;
- 如果客户端读得慢,缓冲会一直堆积;
- 普通客户端默认 `client-output-buffer-limit normal 0 0 0`(不限制),所以可能把 Redis 内存打高,甚至 OOM;
- 订阅类/副本类客户端有默认上限,超了会被断开。

所以一条"只读"命令,同样可以造成内存问题。

---

## 2. ZSET 底层:两种编码

Redis 的 ZSET 有两条实现路径,按规模自动切换(Redis 7 配置项):

```
zset-max-listpack-entries 128     # 元素数 ≤ 128
zset-max-listpack-value   64      # 每个 member 长度 ≤ 64 字节
```

两个条件都满足时用 **listpack**,否则转成 **skiplist + dict**。

### 2.1 listpack(小集合)

元素按 score 升序**连续存放**在一块内存里,类似数组:

```
[member1][score1][member2][score2] ... [memberN][scoreN]
```

- 优点:内存紧凑、遍历快、CPU 缓存友好;
- 缺点:插入/删除要搬移内存,只适合小集合。

### 2.2 skiplist + dict(大集合)

大集合用两个结构配合:

```
                ┌──────────────────────────────────────┐
level 3:  head ──────────────────────────────► [50] ──► NULL
level 2:  head ──────────────► [20] ─────────► [50] ──► NULL
level 1:  head ──► [10] ──► [20] ──► [30] ──► [50] ──► NULL
                    │         │         │         │
                    └─────────┴─────────┴─────────┘
                         每层 forward 指针 + span(跨度)

dict:  member ──► score     (哈希表,用于 O(1) 查某个 member 的分数)
```

- **skiplist(跳表)**:按 score 有序,支持 O(log N) 定位和顺序遍历;每个节点还记录 `span`(到下一个节点的跨度),所以"第 k 个元素"也能 O(log N) 找到;
- **dict(哈希表)**:member → score,`ZSCORE` 这类按 member 查的操作走它。

### 2.3 编码对 ZRANGE 的影响

| 编码 | ZRANGE 0 -1 的遍历方式 | 特点 |
|---|---|---|
| listpack | 顺序扫一整块内存 | 常数小,但仍是 O(N) 次元素拷贝 |
| skiplist | 从最底层链表头节点逐个 `forward` | 节点分散在堆上,缓存命中差,但仍是 O(N) |

**两种编码都改变不了"要处理 N 个元素"这个事实**,只是常数不同。

---

## 3. Redis 为什么会被"阻塞"

### 3.1 单线程事件循环

Redis 处理客户端请求的主流程可以简化成:

```
while (true) {
    events = epoll_wait(...)        // 等哪些 socket 可读/可写
    for (socket in events) {
        readCommand(socket)         // 读并解析命令
        executeCommand(socket)      // ★ 执行命令:单线程,一条接一条
        writeReply(socket)          // 把回复写进输出缓冲
    }
}
```

`executeCommand` 这一段是**单线程**的:在它执行完之前,事件循环不会去处理下一个 socket。

### 3.2 "阻塞"是队头阻塞,不是锁

```mermaid
sequenceDiagram
    participant A as 客户端A(大查询)
    participant R as Redis 单线程
    participant B as 客户端B(普通命令)
    A->>R: ZRANGE big 0 -1
    Note over R: 执行 80ms,期间事件循环无法处理别的连接
    B->>R: GET key
    Note over R: 只能排队
    R-->>A: 返回 100 万个元素
    R-->>B: 才轮到 GET
```

- 没有锁竞争,也没有死锁;
- 但一条慢命令会让**同实例所有客户端**的延迟一起抬升;
- 这就是为什么运维上常看到"某个接口慢,把整个 Redis 拖慢"——往往是有人执行了全量读/大 key 操作。

### 3.3 Redis 6 的多线程救不了它

Redis 6.0 引入的多线程 I/O,**只并行"读 socket / 写 socket"**这两段;命令的**解析和执行仍然是单线程**。所以:

- `ZRANGE 0 -1` 这种"执行耗时"型慢命令,多线程 I/O 帮不上;
- 能受益的是大量小命令的高吞吐场景(网络读写是瓶颈时)。

### 3.4 慢命令的三重代价

| 代价 | 说明 |
|---|---|
| CPU 时间 | 遍历 + 格式化,占住唯一执行线程 |
| 内存峰值 | 回复缓冲复制整个结果集 |
| 尾延迟 | 同实例其它请求排队,影响 P99 |

另外,慢命令执行期间,主从复制、集群心跳等也共享这个事件循环,可能一起被推迟。

---

## 4. `ZSCAN` 的底层原理

### 4.1 SCAN 家族

```
SCAN  cursor [MATCH pattern] [COUNT count]   # 遍历整个库的 key
HSCAN key cursor ...                          # 遍历 HASH
SSCAN key cursor ...                          # 遍历 SET
ZSCAN key cursor ...                          # 遍历 ZSET(返回 member + score)
```

它们共用同一套**游标迭代**机制。

### 4.2 游标不是"偏移量",是"哈希桶编号"

这是最容易误解的一点。SCAN 的 cursor **不是第几个元素**,而是**哈希表桶的下标**(做了位反转)。每次调用:

1. 从当前 cursor 指向的桶开始,往后扫 `COUNT` 个桶;
2. 把扫到的桶里的元素返回;
3. 返回新的 cursor,下次从那里继续;
4. 当 cursor 回到 `0`,表示迭代完成。

```mermaid
flowchart TD
    A["cursor=0(开始)"] --> B["从 cursor 指向的桶开始,扫描 COUNT 个桶"]
    B --> C["收集这些桶里的元素"]
    C --> D{"是否扫完所有桶?"}
    D -->|"否"| E["返回本批元素 + 新 cursor"]
    E --> B
    D -->|"是"| F["返回本批元素 + cursor=0(结束)"]
```

### 4.3 为什么要"位反转"

Redis 的哈希表会**渐进式 rehash**(扩容/缩容时分多次搬桶)。如果 cursor 用普通的递增方式,rehash 后桶的下标会变,可能重复扫描或漏扫。

Redis 采用 **reverse binary iteration(反向二进制迭代)**:把 cursor 当作二进制数,**从高位往低位进位**。这样在表大小变化(2 的幂)时,已扫描过的区间仍然对应正确,不会漏桶。这也是为什么:

- cursor 值看起来"毫无规律"(如 0 → 128 → 64 → 192 ...);
- 不能用"我扫到第几个了"去理解它。

### 4.4 COUNT 是"工作量提示",不是"返回条数"

- `COUNT 10`(默认值)表示"这次大约扫 10 个桶";
- 每个桶里可能有 0 个或多个元素,所以**返回条数可能远小于或大于 COUNT**;
- 甚至可能返回 0 条(扫到的都是空桶),这是正常的,继续用新 cursor 迭代即可;
- 调大 COUNT 减少往返次数,但单次耗时会增加——本质是在"往返开销"和"单次阻塞时间"之间做权衡。

### 4.5 保证与限制(官方语义)

保证:

- 从 cursor=0 迭代到 cursor=0,**迭代期间一直存在的元素,一定会被返回至少一次**。

不保证:

- **可能重复返回**同一元素(需要调用方自己去重);
- 迭代期间**新增**的元素,可能返回也可能不返回;
- 迭代期间**删除**的元素,可能返回也可能不返回;
- 不保证任何顺序。

所以 SCAN 适合"全量扫描/清理/统计",不适合"要求某一刻精确快照"的场景。

### 4.6 ZSCAN 的返回格式

`ZSCAN` 返回的是**扁平数组**:`[member1, score1, member2, score2, ...]`,不是 `ZRANGE` 那种 `member + score` 的结构化结果,解析时要两两配对。

### 4.7 小集合的特殊情况

如果 ZSET 还是 **listpack 编码**(元素 ≤128 且每个 ≤64 字节),`ZSCAN` 一次调用就会返回全部元素,cursor 直接是 0。

- 因为集合本身小,一次返回不会造成阻塞;
- 所以"用 ZSCAN 就不阻塞"的前提是**集合足够大、编码是 skiplist**;小集合用 ZRANGE 也无所谓。

---

## 5. 两种方式的正面对比

| 维度 | `ZRANGE 0 -1` | `ZSCAN` 循环 |
|---|---|---|
| 单次耗时 | O(N),随元素数线性增长 | O(1) 量级,有上界 |
| 网络往返 | 1 次 | 多次(取决于 N 与 COUNT) |
| 内存峰值 | 需要容纳整个结果集 | 只容纳一小批 |
| 对其它客户端影响 | 可能造成明显队头阻塞 | 每次只占用很短时间片 |
| 结果一致性 | 单条命令,是"瞬时快照" | 弱一致,可能重复/漏新增 |
| 顺序 | 按 score 有序 | 无序 |
| 实现复杂度 | 一行命令 | 需要循环 + 去重 |
| 适用场景 | 小集合、必须一次拿全 | 大集合遍历、清理、统计 |

一句话:**ZRANGE 0 -1 是"一口气搬完",ZSCAN 是"蚂蚁搬家"**。前者快但一次占满,后者慢但每次只占一点。

---

## 6. 项目里的实际情况

### 6.1 `DevicesOf` 为什么现在可以接受

```go
// biz/internal/service/mailbox.go:59
func DevicesOf(ctx context.Context, userID int64) ([]string, error) {
    return db.Redis().ZRange(ctx, devicesKey(userID), 0, -1).Result()
}
```

- 这个 key 存的是"该用户 24h 内出现过的设备",每个用户通常只有几台设备(手机、平板、电脑),上限是个位数到几十;
- key 有 24h TTL,不会无限增长;
- 所以 N 很小,`ZRANGE 0 -1` 的实际耗时可以忽略。

### 6.2 项目里其它"看起来像全量"的地方

| 位置 | 命令 | 是否有风险 |
|---|---|---|
| `persistence FilterOnline` | `ZRANGEBYSCORE now +inf COUNT 1` | 有 Count 上限,取到 1 条就够 |
| `ReplicaOf` | `ZRANGEBYSCORE now +inf COUNT 8` | 最多 8 条 |
| `mailbox Replay` | `ZRANGEBYSCORE "(after" +inf` | 邮箱有 500 条上限 + 10min TTL,且通常只取缺口 |
| `AppendInbox` 修剪 | `ZREMRANGEBYRANK 0 -(500+1)` | 按排名删旧数据,由 500 条上限兜底 |

### 6.3 什么时候必须改

如果未来出现以下变化,`DevicesOf` 应该改成 `ZSCAN` 或分页:

- 单用户设备数可能上百/上千(比如 IoT 场景);
- `gw:devices` 不再有 24h TTL,变成长期累积;
- 监控上看到该命令进入 SLOWLOG(默认阈值 10ms)或 P99 明显抬升。

---

## 7. 正确姿势清单

### 7.1 分页(推荐,简单)

```bash
# 每页 500,按 rank 翻页
ZRANGE key 0 499
ZRANGE key 500 999
```

- 单次 O(log N + 500),可控;
- 缺点:翻页期间集合变化会导致元素漂移(和分页查询一样)。

### 7.2 按 score 区间(有时间/序号语义时最好)

```bash
ZRANGEBYSCORE key min max LIMIT 0 500
```

- 注意:`LIMIT offset count` 里的 offset 仍然要**逐个跳过**,成本 O(offset);
- 所以深分页要用"上一页最后一个 score 作为下一次的 min",而不是不断加大 offset。

### 7.3 ZSCAN(全量遍历/清理)

```bash
cursor=0
repeat:
    result = ZSCAN key cursor COUNT 500
    cursor = result[0]
    process(result[1:])
until cursor == 0
```

- 适合"把所有元素都过一遍",不要求顺序和精确快照;
- 记得去重(可能重复返回)。

### 7.4 业务上限(最有效)

- 像邮箱那样:`ZREMRANGEBYRANK` + TTL,把集合大小**硬限制**在 500;
- 从源头保证任何全量读都不会太大。

### 7.5 拆分大 key

- 按用户/时间分片,例如 `gw:devices:{uid}:{shard}`;
- 避免单个 key 无界增长。

---

## 8. 怎么发现"这条命令是不是慢"

| 手段 | 命令 | 说明 |
|---|---|---|
| 慢日志 | `SLOWLOG GET 10` | 默认超过 10ms 记录,看耗时和参数 |
| 命令统计 | `INFO commandstats` | 每个命令的调用次数、总耗时、平均耗时 |
| 延迟监控 | `LATENCY DOCTOR` / `LATENCY HISTORY event` | 看延迟尖刺 |
| 大 key | `MEMORY USAGE key`、`redis-cli --bigkeys` | 评估单 key 规模 |
| 实时观察 | `MONITOR` | **仅本地调试**,生产会放大开销 |

注意:`SLOWLOG` 只记录"命令执行"耗时,不包含网络传输;如果客户端读得慢,慢在输出缓冲和网络上,`SLOWLOG` 未必能体现,但内存会涨。

---

## 9. 常见误区

| 误区 | 事实 |
|---|---|
| "Redis 6 多线程了,慢命令不会阻塞" | 多线程只用于 socket 读写,命令执行仍单线程 |
| "COUNT 100 就是返回 100 条" | COUNT 是扫描桶数的提示,返回条数不确定 |
| "SCAN 是快照,结果精确" | 弱一致,可能重复、可能看不到新增 |
| "ZRANGE 是只读命令,不影响写入" | 单线程下读命令同样占住事件循环 |
| "ZRANGE 复杂度 O(log N),N 大也没事" | 对 `0 -1` 来说 M=N,是 O(N) |
| "ZSCAN 一次就能拿完" | 大集合需要多次迭代,直到 cursor 回到 0 |
| "cursor 是偏移量,可以自己加" | cursor 是位反转的桶编号,不能当 offset 用 |

---

## 10. 本地实验(不要在生产做)

用 Docker 起一个 Redis 7,灌 20 万个元素,对比两种读法:

```bash
docker run -d --name redis-lab -p 6379:6379 redis:7-alpine

# 灌 20 万个元素
python3 - <<'EOF' | redis-cli --pipe
for i in range(200000):
    print(f"ZADD big {i} member-{i}")
EOF

redis-cli ZCARD big
redis-cli MEMORY USAGE big

# ① 一次性全量:观察耗时与内存
time redis-cli ZRANGE big 0 -1 > /dev/null

# ② 分页:每次 500
python3 - <<'EOF'
import subprocess
start = 0
while True:
    out = subprocess.run(["redis-cli", "ZRANGE", "big", str(start), str(start+499)],
                         capture_output=True, text=True).stdout
    if not out.strip():
        break
    start += 500
print("pages:", start // 500)
EOF

# ③ 慢日志
redis-cli SLOWLOG GET 5
redis-cli INFO commandstats | grep -E "zrange|zscan"
```

观察点:

- `ZRANGE 0 -1` 的耗时随元素数线性增长;
- 分页版本每次调用都很快,总耗时可能更长(往返多),但**没有任何一次长时间占住 Redis**;
- `INFO commandstats` 里的 `usec_per_call` 能直接对比单次平均耗时。

---

## 11. 一页速记

- `ZRANGE 0 -1` = 一次性遍历 N 个元素 + 构造 N 份回复,复杂度 O(N),不是 O(log N)。
- Redis 命令执行单线程,**一条慢命令 = 所有客户端排队**;多线程 I/O 不解决这个问题。
- ZSET 小集合用 listpack(连续内存),大集合用 skiplist + dict;编码只影响常数,不改变 O(N)。
- `ZSCAN` 用"哈希桶游标"分批扫描:单次工作量有上界,代价是多次往返、弱一致、可能重复。
- 判断标准:**集合可能很大就别用 `0 -1`**;用分页、score 区间、ZSCAN,或从业务上给集合设上限。
