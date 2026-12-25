# 磁盘打满与假 Cliff 事故分析

> 期次：`26-12-06-最大并发容量实测`。配套主报告：[`最大并发容量压测报告.md`](./最大并发容量压测报告.md) §4.1、§8、§9。  
> 证据数据：`data/s8_rate_70_diskfull.json`、`data/s8_rate_70_clean.json`、`data/biz_diskfull.log.gz`。  
> 相关文档：[`重发放大与Ack超时崩溃分析.md`](./重发放大与Ack超时崩溃分析.md)、[`指标口径与术语定义.md`](./指标口径与术语定义.md) §7。  
> 本轮没有改产品代码；本文记录一次**环境事故导致的负对照**，目的是防止把 70 级磁盘满错误误读成容量 Cliff。

---

## 一、结论摘要

1. **70 级第一次跑的 79.69% 错误不是容量问题，是磁盘满。** 同一参数清理磁盘后复测 70 级：**0 错误、ack == sent**；因此 70 级磁盘满数据是**无效容量点 / 负对照**。
2. **打满的是 colima VM 内的 `/var/lib/docker`，不是宿主 `/`。** 事故时容器 VM 盘 **93/98 GB，0 可用**；宿主 `/` 仍有空间，只查宿主 `df` 会漏掉。
3. **Redis 和 PostgreSQL 同时报写盘失败：**
   - Redis AOF 报 `MISCONF Errors writing to the AOF file: No space left on device`（biz 日志统计 **228,561** 次“合并分配脚本失败，整体回退三段式”）；
   - PostgreSQL 报 `could not access status of transaction`（`pg_subtrans` 写失败，seq checkpoint 失败 2 次）。
4. **错误形态与真 Cliff 不同：**
   - 磁盘满 70 级有大量 `message.error` / `message.error_unmatched`，p99 仅 **826 ms**（快速收到错误帧）；
   - 真 Cliff（72 级）全部是 `message.ack_timeout`，p99 **14.8 s**（接近 3×5 s 重发窗口）。
5. **测试数据增长是直接诱因。** 本轮新增约 5,295,164 条消息，叠加 4 个索引、WAL、Redis AOF、监控卷；在 98 GB 的 Docker VM 中，容量测试本身就会放大磁盘压力。开测前必须检查容器 VM 磁盘余量并预留 ≥20%。

---

## 二、事故时间线与恢复

| 时间 | 事件 |
|---|---|
| 12-06 16:04–16:10 | 采集环境基线；宿主 `/` 926 GiB、可用 266 GiB；colima VM `/var/lib/docker` 初始余量未按测试增长充分预留 |
| 16:10–17:05 | 连接扫描 + 消息阶梯（10→70）逐步写入测试数据；累计测试消息 529 万+ |
| 17:05–17:09 | 70 级首轮：Redis AOF 写失败、PG `pg_subtrans` 写失败；70 级出现 79.69% 错误，p99 826 ms |
| 事故后 | 检查发现 `/var/lib/docker` 93/98 GB（0 可用）；清理约 5.6 GB dangling 镜像，执行 `BGREWRITEAOF` 恢复 Redis AOF |
| 17:08–17:10 | 70 级重启后干净复测：`sent=ack=423,624`、0 错误、p99 2.2 s；确认真实 70 级零错误上限 |
| 17:16–17:19 | 72 级干净复测：47.7% `ack_timeout`、p99 14.8 s，才是真正的 Cliff |

> 时间点为环境记录/日志时间；以 `环境说明.md` 和 `biz_diskfull.log.gz` 为准。

---

## 三、证据

### 3.1 负对照与干净复测对比

| 指标 | 70 级磁盘满（负对照） | 70 级干净复测 | 判读 |
|---|---:|---:|---|
| `sent` | 423,050 | 423,624 | 基本同量 |
| `ack` | 152,293 | 423,624 | 磁盘满时大量未 ack |
| `errors` | **337,130（79.69%）** | **0** | 同参数、不同环境，不是容量 |
| `retriesSent` | 381,849 | 0 | 错误触发重发 |
| 错误分类 | `ack_timeout` 194,708；`message.error` 76,049；`error_unmatched` 66,373 | 无 | 磁盘满有大量服务端错误帧 |
| RTT p50 / p95 / p99 (ms) | 614 / 769 / **826** | 1,432 / 2,153 / 2,197 | 负对照是**快速报错**，不是真 Cliff 的 5 s 超时 |
| 写池等待/次 (ms) | — | 819.4 | 磁盘满时客户端快速失败，池等待反而没有代表性 |
| 是否纳入容量 | **否** | 是 | `data/s8_rate_70_diskfull.json` 标注无效 |

### 3.2 基础设施/日志证据

| 证据 | 值 |
|---|---|
| colima VM 磁盘 | **93/98 GB，0 可用** |
| 宿主 `/` | 926 GiB 总，环境说明开测可用 266 GiB（仍有空间） |
| Redis AOF 错误 | `MISCONF Errors writing to the AOF file: No space left on device` |
| biz 日志中“合并分配脚本失败,整体回退三段式” | **228,561 条**（均为上述 AOF 错误触发） |
| PostgreSQL 错误 | `seq checkpoint 失败` 2 条，`could not access status of transaction`（`pg_subtrans` 写失败） |
| 清理 | 清理 5.6 GB dangling 镜像；`BGREWRITEAOF`；复测 70 级 0 错误 |
| Redis AOF 状态 | 事故时 `aof_last_write_status=err`；恢复后正常 |

> 日志统计方式：读取 `data/biz_diskfull.log.gz`，按 JSON `msg` / `err` 聚合；不输出任何密钥或连接串。

---

## 四、机制：为什么磁盘满会伪造出一个“Cliff”

```mermaid
flowchart TD
  A["529 万条测试消息 + 4 索引 + WAL + Redis AOF + 监控卷"] --> B["colima VM /var/lib/docker 满<br/>93/98 GB, 0 可用"]
  B --> C["Redis AOF 写失败<br/>MISCONF No space left on device"]
  B --> D["PG pg_subtrans 写失败<br/>seq checkpoint 失败"]
  C --> E["合并 Lua 失败 → 回退三段式<br/>228,561 次"]
  E --> F["服务端返回 message.error<br/>客户端快速失败"]
  D --> F
  F --> G["70 级错误率 79.69%<br/>但 p99 仅 826 ms"]
  G --> H["与 72 级真 Cliff 形状不同<br/>清理磁盘后 70 级 0 错误"]
```

### 4.1 为什么错误率这么高

- Redis 的 AOF 已满，Redis 对写命令返回 `MISCONF`；
- biz 的合并分配 Lua 失败后回退三段式，但三段式同样依赖 Redis 写入，仍失败/放大；
- PG 的事务状态文件/seq checkpoint 写失败，进一步影响消息落库；
- 结果大量消息在很短时间内收到 `message.error` 或 `message.error_unmatched`，错误率 79.69%；
- 因为不是“排队等 5 s”，客户端 RTT p99 只有 826 ms，看起来“错误很高但延迟很低”。

### 4.2 为什么它像 Cliff 但不是

| 维度 | 磁盘满 70 级 | 真 Cliff 72 级 |
|---|---|---|
| 错误分类 | 混合：`ack_timeout` + `message.error` + `error_unmatched` | 全部 `message.ack_timeout` |
| 延迟形状 | p99 826 ms（快速失败） | p99 14.8 s（3×5 s 超时） |
| 服务端 out error | 非 0（磁盘/Redis/PG 错误） | **0** |
| 基础设施 | `/var/lib/docker` 0 可用；AOF MISCONF；PG 错误 | 磁盘已清理；AOF 正常；PG 正常 |
| 同配置复测 | 清理后 70 级 **0 错误** | 72 级复测仍 47.7% 超时 |
| 结论 | **无效负对照** | 真实容量 Cliff |

### 4.3 为什么容易漏掉

- 测试机宿主 `/` 显示 266 GiB 可用，容易误以为磁盘充足；
- colima 的 Docker 数据盘是 VM 内独立空间（98 GB），只查宿主 `df` 看不到；
- 监控看着“错误率升高”，如果不看错误分类/日志/磁盘，就会把 70 级报成“容量从 70 跌到 60”；
- 本轮最终通过 `biz_diskfull.log.gz` 中的 AOF/PG 错误和清理后复测排除了误判。

---

## 五、恢复与验证清单

1. **先看 VM 盘，不看宿主盘**：
   ```bash
   colima ssh -- df -h /var/lib/docker
   ```
2. 清理无用的 dangling 镜像/旧卷/旧测试归档（保留本期证据）：
   ```bash
   docker image prune -f
   docker volume ls   # 确认无用的旧测试卷再删，不要误删业务数据
   ```
3. Redis AOF 恢复：
   ```bash
   redis-cli INFO persistence | grep aof_last_write_status
   redis-cli BGREWRITEAOF
   ```
   确认 `aof_last_write_status:ok`，并观察 `aof_rewrite_in_progress=0`。
4. 确认 PG 可写/事务正常：
   - 检查 biz 日志无 `could not access status of transaction`；
   - 执行一次 seq checkpoint 冒烟/测试消息；
   - 确认无 `No space left on device`。
5. **重启/清积压**：按主报告复现要求重启 biz/gateway，清理 Redis 中 TTL/测试键，再做同参数复测。
6. **复测判定**：同参数复测 0 错误、`ack == sent`，才说明是环境事故；若仍错误，才按容量/代码路径分析。

---

## 六、预防措施

| # | 措施 | 说明 |
|---|---|---|
| 1 | **开测/部署前 preflight 检查容器盘** | `colima ssh -- df -h /var/lib/docker`，至少预留 **20% 或 20 GB**；不能只看宿主 `/` |
| 2 | **容量测试前清理旧数据** | dangling 镜像/旧卷/旧测试库/旧 AOF；本轮 5.3M 消息 + 4 索引 + WAL/AOF 消耗数十 GB 量级 |
| 3 | **监控容器盘与 Redis AOF / PG 写错误** | 磁盘使用率 >80% 预警、>90% 严重；`aof_last_write_status != ok` 告警；PG `No space left` / `could not access status of transaction` 告警 |
| 4 | **独立测试环境/独立卷** | 容量测试不要和重要环境共用 98 GB 小盘；必要时测试前扩容 colima 磁盘 |
| 5 | **归档时标注负对照** | 保留 `s8_rate_70_diskfull.json` 与 `biz_diskfull.log.gz`，明确“无效容量点”，避免后续误引 |
| 6 | **测试脚本前置门禁** | 在 `s8-limit.sh` 或压测 SOP 中加入磁盘检查；不够直接拒跑/打 warning |
| 7 | **WAL/AOF 保留策略** | 长期运行需设置合理 WAL/AOF 清理/归档；Redis `BGREWRITEAOF` 定时或按大小触发 |

---

## 七、对主报告结论的影响

- **不影响 70 级零错误上限**：干净复测 70 级 0 错误、p99 2.2 s，仍是零错误上限；
- **不影响 72 级 Cliff**：72 级是在磁盘恢复、重启后的干净复测，错误全为 `ack_timeout`；
- **不纳入容量图/容量表**：`s8_rate_70_diskfull.json` 只作为负对照；主报告 §4.1 已标注；
- **容量测试 SOP 必须补磁盘检查**：这是本轮最大的环境教训；
- **和真 Cliff 的区分标准**：错误分类、p99、服务端错误日志、磁盘状态、同参数复测，五者缺一不可。

---

## 八、证据文件

| 文件 | 内容 |
|---|---|
| `data/s8_rate_70_diskfull.json` | 70 级磁盘满负对照原始 harness JSON（错误分类/p99） |
| `data/s8_rate_70_clean.json` | 70 级清理后干净复测 |
| `data/biz_diskfull.log.gz` | 事故期间 biz 日志（AOF MISCONF / PG checkpoint 错误） |
| `环境说明.md` §7 | 磁盘事故摘要、清理与复测记录 |
| `最大并发容量压测报告.md` §4.1、§8.6 | 主报告口径与声明 |
