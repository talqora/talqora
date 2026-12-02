# 11 · 端口复用与连接数上限：四元组、ufrag 与 UDP Mux

> 本章版本：以 RFC 5766/8656（TURN）、RFC 8445（ICE）、RFC 7983 / 9443（同端口分用）、RFC 9000（QUIC）、coturn 官方 `docs/multiplex-peer.md`、Pion `ice/udp_mux.go` 源码、LiveKit `config-sample.yaml` 与本仓库配置为准。
> 本章目标：读完能回答 ① 为什么标准 TURN 中继要给每个 allocation 分一个端口，「双方各一个」是不是必然；② 为什么 SFU 一个 UDP 端口就能服务所有参与者，它靠什么把包分给正确的人；③ 「端口数限制 TCP/UDP 连接数」这句话错在哪，应用层/会话层多路复用到底增强了什么、又不能突破什么。
> 本章定位：架构目录第 11 篇，是 [10 服务器转发能力上限](./10-服务器转发能力上限与优化.md) 的原理续篇。10 篇给公式与数字，本篇解释「端口」这个变量为什么不是协议硬约束。模块边界见 [09 篇](./09-音视频模块边界与协作全景.md)，容量模型见 [04 规模化](./04-规模化-容量模型故障域与可观测性.md)。
>
> 读前提示：本篇术语最密（`peer`、`allocation`、`session`、`分用`、`ufrag`、`socket`、`SNAT`、`pps`）。**第一次读请先翻 [00.1 术语速查表](./00.1-术语速查表-从零读懂本系列.md)**，尤其 §1「`peer` 到底是谁」；§1 的端口基础概念本篇仍会从头讲。

先把三句话结论摆出来：**「每会话一个端口」是 TURN 的一种实现方式，不是 UDP 协议的硬限制**——coturn 官方自己就有 `multiplex-peer` 模式，4 个线程用 8 个端口跑 2 万个 allocation；**SFU 能用一个端口，是因为它本身就是 ICE 会话的端点**，握手包里带 `ufrag`，服务器能凭会话标识把包分给正确的人；**端口是传输层的「本地端点编号」，不是连接计数器**——一个监听端口能承载远超 65535 条连接，真正限制海量连接的是文件描述符、内存、CPU 和带宽。你说的「应用层多路复用可以增强连接数」方向是对的，但准确说法是：**它消除的是「标识符/端口」这一类约束，把瓶颈搬到会话表与 CPU，并没有创造新的带宽或算力**。

---

## 0. 先列全：本文覆盖的环节

| # | 环节 | 主线 / 分支 / 异常 | 展开位置 |
|---|---|---|---|
| ① | 端口、四元组、五元组到底是什么 | 基础 | §1 |
| ② | 「65535 端口 = 65535 连接」的反事实纠正 | 基础 | §1.3 |
| ③ | TURN allocation 与 relayed transport address | 主线 | §2 |
| ④ | 为什么标准 coturn 每会话一端口、双方是否必然各一个 | 主线 + 分支 | §2.2–2.4 |
| ⑤ | coturn multiplex-peer：官方如何打破端口上限 | 反转 | §3 |
| ⑥ | SFU 单端口：Pion UDPMux 的 ufrag 分用 | 主线 + 异常 + 缓存 | §4 |
| ⑦ | RFC 7983 首字节分用规则 | 基础 | §4.2 |
| ⑧ | 端口数到底限制什么 / 两类多路复用 | 取舍 | §5 |
| ⑨ | 回到项目：三条链路的端口账与优化含义 | 实操 | §6 |
| ⑩ | 未展开声明 | — | §7 |

**未展开声明**：TCP 状态机与 TIME_WAIT、内核 socket 缓冲区调参具体值、DTLS 握手逐包、QUIC 拥塞控制、coturn 各版本的特性差异，本文只给与本主题相关的机制，不逐层展开。

---

## 1. 端口到底是什么：先把「端口」和「连接」分开

### 1.1 端口是本地端点编号

端口是 16 位整数（0–65535），和 IP 地址一起构成**传输地址**（transport address）。TCP 与 UDP 各有**独立**的端口空间：同一台机器可以同时有 `TCP:7881` 和 `UDP:7881`，互不冲突。

- **四元组** `(源IP, 源端口, 目的IP, 目的端口)` 唯一确定一条 TCP 连接。
- **五元组**再加协议（TCP/UDP），常用来唯一确定一条 UDP 流。
- UDP 本身**无连接**，所谓「连接数」在 UDP 语境里其实是「会话数 / 五元组数 / 逻辑流数」，是 ICE、TURN、QUIC 这些上层协议自己维护的状态。

> ★ 关键理解点：**端口是地址的组成部分，不是连接的计数器**。它回答「这个包交给本机哪个端点」，不回答「本机同时能维持多少条会话」。

### 1.2 三种「占端口」的方式

| 类型 | 谁 bind | 数量 | 例子 |
|---|---|---|---|
| 监听端口 | 服务进程长期绑定，所有连接共用 | 固定的几个 | nginx `:443`、coturn `:3478`、LiveKit `:7880` |
| 每会话本地端口 | 每来一个会话临时 bind 一个本地端口 | 随会话线性增长 | coturn 标准模式的 relay 端口、客户端临时端口 |
| mux 端口 | 一个 socket 服务所有会话，靠上层标识分用 | 1 个或少数几个 | LiveKit `rtc.udp_port: 7882`、coturn `multiplex-peer` |

### 1.3 反事实：如果「端口数 = 连接数上限」会怎样

假设一台 nginx 只监听 `203.0.113.10:443`。按「端口数决定连接数」的错误理解，它最多只能有 1 条连接（因为只用了一个端口），或最多 65535 条（因为端口只有 65535 个）。实际上：

```text
客户端 1  198.51.100.7:51001  →  203.0.113.10:443
客户端 2  198.51.100.8:51002  →  203.0.113.10:443
客户端 10 万  各不相同            →  203.0.113.10:443
```

每条连接的四元组都不同，内核按四元组把包交给对应的 socket，服务端**一个监听端口承载十万条连接**完全正常（来源：TCP/UDP 四元组语义，A；数量级为工程常识，C）。此时先到顶的不是端口，而是：

| 真正约束 | 限制什么 |
|---|---|
| `ulimit -n` / 文件描述符 | 能同时打开多少 socket |
| 内存 | 每条连接的收发缓冲、协议状态 |
| CPU / softirq | 收包、中断、协议栈处理 |
| conntrack / 哈希表 | NAT 与防火墙能跟踪多少条流 |
| 带宽 | 能送多少字节 |

**端口数唯一真正卡住的场景**：某个实现**主动选择**为每个会话绑定一个不同的本地端口，且本地 IP 只有一个。这时端口池大小才成为会话上限——coturn 标准模式就是这种选择。

---

## 2. TURN：为什么标准实现每个 allocation 一个端口

### 2.1 allocation 是什么

RFC 5766 §5 / RFC 8656 定义一个 allocation 包含这些状态（来源：RFC 5766 §5，A）：

| 状态 | 含义 |
|---|---|
| **relayed transport address** | 服务器分配给客户端的「对外中继地址」，客户端把它当自己的公网候选告诉对端 |
| 5-tuple | 客户端与 TURN 服务器之间这条控制连接的标识 |
| 认证信息、到期时间 | 凭据与生命周期 |
| permissions 列表 | 允许哪些对端 IP 通过中继发数据（`CreatePermission`） |
| channel bindings | 对端地址与 channel number 的绑定（`ChannelBind`） |

关键在第一行：**TURN 给客户端的是一个「可以被第三方寻址的公网 IP+端口」**，而不是一条「只有服务器自己认识的逻辑会话」。对端 B 根本不需要知道 TURN 的存在，它只是往这个地址发普通 UDP 包。

### 2.2 为什么默认要一个端口一个 allocation

```mermaid
flowchart TD
    subgraph T1["coturn 标准模式 每会话一端口"]
        A1["客户端 A 分配 49160"] --> A2["内核按目的端口分用"]
        B1["客户端 B 分配 49161"] --> A2
        A2 --> A3["一对一转发给对端"]
    end
    subgraph T2["coturn multiplex-peer 按源地址分用"]
        C1["线程 0 共享 3480"] --> C2["查 peer IP 与端口映射表"]
        C3["线程 1 共享 3482"] --> C2
        C2 --> C3X["定位 session 后转发"]
    end
    subgraph S1["LiveKit UDP mux 单端口"]
        D1["所有客户端发往 7882"] --> D2["STUN ufrag 定位会话"]
        D2 --> D3["源地址缓存命中后直接分发"]
    end
```

具体例子（本项目端口段 `49160-50159`）：

1. 客户端 A 发 `Allocate`，coturn 从端口池取 `49160`，`socket(2)` + `bind(2)` 绑定，返回 `XOR-RELAYED-ADDRESS = 203.0.113.10:49160`（来源：coturn 官方设计文档中的调用链 `handle_turn_allocate_request → create_relay_connection → turnipports_allocate/bind`，A）。
2. A 把这个地址作为自己的 relay 候选，通过业务 WS 的 `call:ice` 告诉 B。
3. B 往 `203.0.113.10:49160` 发 SRTP 媒体包。
4. **这个包不是 STUN 消息、不带 ICE ufrag、内容还是加密的**。TURN 服务器看不懂、也不该看懂它；唯一能用来判断「该转发给谁」的传输层信息就是**目的端口**。
5. 内核按目的端口把包交给 `49160` 那个 socket，coturn 就知道这是 allocation A 的流量。

如果 A 和 B 共用 `49160`，来自不同 peer 的 UDP 包都落在同一个 socket 上，标准 coturn **没有会话标识可用**（peer 不是 TURN 客户端，没做过 ICE 握手、没有 ufrag），只能二选一：要么给每个 allocation 独立端口，要么自己维护一张「源地址 → 会话」的映射表。默认实现选了前者，因为简单、无歧义、内核帮忙分用。

> ★ 关键理解点（对比性理解）：**TURN 是「透明中继」，SFU 是「会话端点」**。前者收到的包来自「不知情的第三方 peer」，没有会话标识；后者收到的包来自「和自己握过手的客户端」，握手里就带了 ufrag。这一个差别决定了两者能不能共用一个端口。

### 2.3 「双方各占一个端口」不是必然

| 场景 | allocation 数 | 端口占用 |
|---|---|---|
| 两端都打不通、都走 relay（双边中继） | 2 | 2 个（A 一个、B 一个） |
| 只有一端走 relay，另一端有 host/srflx 可达 | 1 | 1 个 |
| 两端 P2P 直连成功 | 0 | 0 个 |
| 同一个人开了多个 PeerConnection（含重建） | 多个 | 多个（这正是 `486` 配额事故的来源） |

所以「必须双方各占一个」准确的说是**双边中继这个最常见失败场景下的结果**，不是协议规定。[10 篇](./10-服务器转发能力上限与优化.md) §4.2 里 `C × 2 × b` 的带宽公式、以及「250 通双边中继」的配额换算，都建立在这个假设上；一旦提高 P2P 成功率或出现单边 relay，端口与带宽占用同步下降。

### 2.4 TCP / TLS 与 ChannelBind 的两个补充

- **TURN over TCP/TLS**：所有客户端连到 `3478` / `5349` 这两个**监听端口**，控制连接由四元组区分，不占 relay 端口；但 allocation 的 relay 侧仍要分配地址/端口（TCP relay 按 RFC 6062 是每个 peer 一条 TCP socket）。所以「只开 443 就能穿防火墙」指的是控制入口，不代表没有会话资源开销。
- **ChannelBind 复用容易被误解**：一个 allocation 内可以用 channel number 区分多个 peer、省掉每次 `Send Indication` 的头部开销，但它复用的是**同一中继地址内的数据帧**，不减少 allocation 数、也不减少端口数。`CreatePermission` 也是按对端 IP 授权，不产生新端口。

---

## 3. 反转：coturn 官方自己就有单端口方案

你的直觉是对的——**端口上限是实现选择**。coturn 仓库 `docs/multiplex-peer.md` 明确写出问题陈述（来源：coturn 官方设计文档，A）：

> Standard coturn allocates one dedicated UDP socket (= one OS port) per TURN session. The relay port range is bounded (default 49152–65535, ≈16 000 ports), so a single server is hard-capped at ≈16 000 simultaneous relay sessions even when CPU, RAM, and bandwidth are plentiful.

`--multiplex-peer` 的做法。**先讲清三个词**（完整解释见 [00.1 术语速查表](./00.1-术语速查表-从零读懂本系列.md) §1）：

- `client` = 向 coturn 申请中继地址的浏览器；`peer` = 它要联系的**对端**，也就是另一台浏览器。peer 不知道 coturn 存在，发来的包不带任何会话号。
- `allocation` / `session` = coturn 上「一路通话」的状态：租到的中继地址、允许哪些 peer、channel 绑定。
- `分用` = 一个端口收到很多路通话的包时，判断该交给谁。标准模式靠「包到了哪个目的端口」，新模式靠「包从哪个 peer 地址来」。

| 项 | 标准模式 | multiplex-peer 模式 |
|---|---|---|
| socket（收发包的把手） | 每路通话一个（可能 +1 给 legacy RTCP） | 每个 relay 线程一对（IPv4 + IPv6）持久 socket |
| 分用依据 | **relay 目的端口**：包到哪个端口就是哪路通话 | **「从哪个 peer 地址来的包，属于哪路通话」对照表**（`mp_peer_table`）：键是 `peer 源 IP:port`，值是 session |
| 端口数 | 默认约 16383 个，本项目 1000 个 | `2 × relay_threads`；4 线程 = 8 个端口 `3480-3487` |
| 会话上限 | 受端口池 + `total-quota` 限制 | 官方测试可创建 20000 个 allocation |
| 附加收益 | 无 | 跨会话 `sendmmsg` / UDP-GSO 合批，降低 CPU |

它靠三个机制保证不串线（来源同上，A）：

1. **线程 pin**：客户端连入时按 round-robin 分给某个 relay 线程，整个会话固定在该线程，因此 `XOR-RELAYED-ADDRESS` 里的端口稳定。
2. **精确 peer 表**：客户端在 `CreatePermission` / `ChannelBind` / `Send` 时登记「peer IP:port → 本 session」，回包按精确源地址查表；同一个 peer IP:port 被两个 allocation 使用时，第二个注册被拒（避免歧义）。
3. **每 allocation 限额**：`--multiplex-peer-max-peers` 默认 256，超过就回 `508`，防止一个用户把共享表撑爆。

**代价与边界**（同样来自官方设计文档，A）：

- `EVEN-PORT` 请求被拒（现代 WebRTC 用 rtcp-mux，不需要）；
- 不同线程的客户端会看到不同的 relay 端口，属正常行为；
- **源 IP 必须保留**：若前置 LB 做 SNAT，peer 源地址唯一性失效，需要 DSR / PROXY protocol；
- TCP relay 不受此优化影响；
- ⚠️ **版本待复核**：该文档位于 coturn `master`，本项目锁定 `coturn/coturn:4.6-alpine`（`docker-compose.prod.yml:214`）。4.6 是否包含 `--multiplex-peer` 必须查对应版本镜像后再评估，**不能直接照抄进生产**。

> 这一节回答了「端口数是不是协议硬约束」：不是。同一个 TURN 协议、同一个服务器软件，换一种分用方式就从「1000 个会话上限」变成「8 个端口撑 2 万会话」。变的不是 UDP，而是**服务器用什么标识区分会话**。

---

## 4. SFU：为什么一个端口就够

### 4.1 它和 TURN 的根本差别

LiveKit 的 SFU 不是给第三方当中转站，它**自己就是 WebRTC 会话的一端**：每个客户端与它建立 ICE/DTLS/SRTP 会话（官方《客户端协议》：最多两条 PeerConnection，一条发布一条订阅）。因此：

- 客户端发的第一个包就是 **STUN Binding Request**，其中 `USERNAME` 属性形如 `<localUfrag>:<remoteUfrag>`（ICE 规范，A）；
- 服务器自己参与 ICE，握手里就拿到了能区分会话的 `ufrag`；
- 之后的 DTLS / SRTP 包虽然不带 ufrag，但可以按**源 IP:port**查已建立的会话映射。

### 4.2 两层分用：先分协议，再分会话

**第一层：RFC 7983 首字节分用**（来源：RFC 7983 §7，A；RFC 9443 后续加入 QUIC，A）：

| 首字节范围 | 判定为 |
|---|---|
| 0–3 | STUN |
| 16–19 | ZRTP |
| 20–63 | DTLS |
| 64–79 | TURN Channel 数据 |
| 128–191 | RTP / RTCP |
| 其他 | 丢弃并可告警 |

这解释了「同一个 UDP 端口上怎么同时跑 STUN、DTLS、SRTP」——按包的首字节判断类型，不需要不同端口。

**第二层：Pion `UDPMux` 按 ufrag / 源地址分会话**（来源：`pion/ice/udp_mux.go` 源码，A）：

```text
UDPMux allows multiple connections to go over a single UDP port.
GetConn(ufrag string, addr)  →  以 ufrag 为键创建/取得 muxedConn
connsIPv4 / connsIPv6        →  map[ufrag]*udpMuxedConn
addressMap                   →  map[源 IP:port]*udpMuxedConn
```

收包循环 `connWorker()` 的三步（源码可直接核对）：

1. 先查 `addressMap[源 IP:port]`：命中就**直接**把包交给对应会话，这是热路径缓存。
2. 未命中且 `stun.IsMessage(...)` 为真：解码 STUN，取 `AttrUsername`，`strings.Split(username, ":")[0]` 得到 ufrag，再查 `connsIPv4/6[ufrag]` 定位会话，并登记源地址。
3. 都没有：交给 `OnUnhandledPacket` 或丢弃（异常分支）。

```mermaid
flowchart TD
    IN["UDP 包到达 7882"] --> FIRST{"首字节属于哪类?"}
    FIRST -->|"0 到 3"| STUN["STUN 报文"]
    FIRST -->|"20 到 63"| DTLS["DTLS 握手"]
    FIRST -->|"128 到 191"| RTP["RTP 或 RTCP 媒体"]
    FIRST -->|"64 到 79"| TURNCH["TURN Channel 数据"]
    FIRST -->|"其他"| DROP["丢弃并记录告警"]
    STUN --> UFRAG{"解析 USERNAME 得 ufrag"}
    UFRAG -->|"命中会话表"| BIND["登记源地址到会话映射"]
    UFRAG -->|"未命中"| UNHANDLED["交给未处理回调或丢弃"]
    DTLS --> ADDR{"源地址在映射缓存?"}
    RTP --> ADDR
    TURNCH --> ADDR
    ADDR -->|"是"| DISPATCH["分发给对应 PeerConnection"]
    ADDR -->|"否"| WAIT["等待新的 STUN 握手"]
    BIND --> DISPATCH
    DISPATCH --> TRACK["按 SSRC 与 Track 交给 SFU 选层"]
    WAIT -.->|"缓存未命中"| DROP
```

图中的「缓存」就是 `addressMap`（源地址→会话）与 `connsIPv4/6`（ufrag→会话）两张表；会话结束时 `RemoveConnByUfrag` 会同时清理两张表，否则旧映射会把新客户端的包送错会话（源码可核对）。

### 4.3 单端口的代价：不是会话数，而是收包并行度

一个 socket 意味着一份接收队列、一个 FD、一次 `recvmmsg` 抽取循环，高 pps 下单个 CPU 核的 softirq 可能先到顶。LiveKit 官方 `config-sample.yaml` 的注释直接给出建议（A）：

```yaml
# when set, LiveKit will attempt to use a UDP mux so all UDP traffic goes through
# listed port(s). To maximize system performance, we recommend using a range of ports
# greater or equal to the number of vCPUs on the machine.
udp_port: 7882-7892
```

注意语义：**多配几个 mux 端口是为了多核并行收包，不是为了容纳更多会话**。官方《端口和防火墙》也说明，设置 `rtc.udp_port` 后 `port_range_start/end` 不再使用；而端口范围模式 `50000-60000` 下「每个参与者使用两个端口」，那是另一种（不复用）实现。本项目 prod 只暴露一个 `7882/udp`（[10 篇](./10-服务器转发能力上限与优化.md) §3.3），在 4 vCPU 机器上从性能角度可评估扩成 4 个 mux 端口，但**不会改变会话容量上限**。

---

## 5. 端口数到底限制什么：回答你的第三个问题

### 5.1 逐句校准

| 你的说法 | 校准 |
|---|---|
| 「与端口数严格对应的是 TCP 等传输层协议」 | 基本对，但补全两点：**UDP 也有端口**，且 TCP/UDP 端口空间互相独立；更准确说端口是「传输层本地端点编号」，不「对应连接」 |
| 「端口数只能限制 TCP/UDP 连接数」 | ❌ 错。连接由**四元组/五元组**区分，一个监听端口可承载远超 65535 条连接。端口数限制的是「同一本地 IP 上可同时绑定的本地端点数」，只有当实现选了「每会话一个本地端口」时才等于会话上限 |
| 「应用层多路复用可以增强连接数」 | ✅ 方向对，但要分两类，且它**消除的是标识符约束，不创造带宽/CPU/FD**（见 §5.2） |

### 5.2 两类「复用」，别混为一谈

| 类型 | 解决的问题 | 代表机制 | 是否增加会话数 |
|---|---|---|---|
| **同一连接内 multiplex 多个逻辑流** | 减少连接建立开销、避免队头阻塞 | HTTP/2 stream、gRPC stream、QUIC stream、RTP 多 SSRC、TURN ChannelBind | 不直接增加，但减少「为了并发而新建连接」的需求 |
| **多个独立会话共享一个本地端口** | 消除「每会话一端口」的标识符上限 | ICE `ufrag` mux（Pion UDPMux）、QUIC Connection ID（RFC 9000）、coturn `--multiplex-peer`（peer 源地址表）、WebSocket 复用 | ✅ 直接提升会话数上限 |

第二种才是本主题的关键。它们的共同套路是：**把「用哪个端口区分会话」换成「用哪个上层标识区分会话」**：

| 机制 | 会话标识 | 标识符从哪来 |
|---|---|---|
| TCP 原生 | 四元组 | 内核 |
| Pion UDPMux | `ufrag`（+ 源地址缓存） | STUN `USERNAME` 属性，ICE 层 |
| QUIC | Connection ID | QUIC 包头，支持换网迁移（RFC 9000） |
| coturn multiplex-peer | peer 源 IP:port → session 表 | `CreatePermission` / `ChannelBind` 时登记 |
| TURN ChannelBind | channel number | 同一 allocation 内区分 peer |

### 5.3 复用之后，瓶颈搬到了哪里

```text
每会话一端口：  min(端口池, 配额, 带宽, CPU, FD, 内存)
共享端口分用：  min(         配额, 带宽, CPU, FD, 内存, 会话表大小/查表成本)
                  ↑ 端口这一项被消除，其余一项都没变
```

具体到本项目：

- coturn 换成 multiplex-peer 后，`508 no available ports` 消失，但 `user-quota` / `total-quota`、`denied-peer-ip`、出向带宽仍是硬约束；会话表本身成为新的内存与查表成本，官方因此加了 `multiplex-peer-max-peers=256` 的限额。
- LiveKit 单端口后，端口不再限制人数，但 `limit.num_tracks`（每 CPU 轨道数）、`limit.bytes_per_sec`、出向带宽、单房间单节点仍在（[10 篇](./10-服务器转发能力上限与优化.md) §4.3）。
- 因此**优化顺序不变**：先减订阅与码率，再谈端口/配额，再谈集群与系统资源。把端口扩到 65535 却让 100 Mbps 网卡打满，故障只会从「明确的 486/508 报错」变成「全员无声卡顿」。

---

## 6. 回到项目：三条链路的端口账

| 链路 | 谁和谁通信 | 端口模型 | 会话上限主要受谁限制 |
|---|---|---|---|
| 1v1 P2P 直连 | 浏览器 ↔ 浏览器 | 各自本地 UDP 端口，不占服务器 | 客户端 NAT/防火墙 |
| 1v1 coturn relay（当前 4.6 标准模式） | 浏览器 ↔ coturn ↔ 浏览器 | **每 allocation 一个 relay 端口**，池 1000 个 | `total-quota=500` → 250 通双边；出向带宽更早到顶 |
| 1v1 coturn relay（若启用 multiplex-peer，待复核版本） | 同上 | 每线程 2 个共享端口，按 peer 源地址查表 | 配额、带宽、每 allocation 256 peer 上限 |
| 多人会议 LiveKit | 浏览器 ↔ SFU | `7882` UDP mux 单端口，按 ufrag + 源地址分用 | 轨道上限、出向带宽、单房间单节点 |
| LiveKit 内置 TURN（当前未启用） | 浏览器 ↔ 内置 TURN ↔ SFU | 又是每 allocation 一个 relay 端口（默认 `30000-40000`） | 端口池 + `per_user_relay_allocation_limit=12` |

**可以据此修正的三个结论**（相对 [10 篇](./10-服务器转发能力上限与优化.md)）：

1. 「coturn 1000 端口 / 500 配额」是**当前镜像与当前配置**下的上限，不是 TURN 协议上限；升级到支持 `multiplex-peer` 的版本并评估后，端口这一项可从公式里删掉。
2. 「LiveKit 一个端口」不代表零端口成本：TCP 7881、信令 7880、可选内置 TURN 的端口段都还在；单端口只针对 UDP 媒体。
3. 项目 `udp_port` 只配一个 7882，在 4 vCPU 机器上可评估扩成 4 个 mux 端口改善收包并行度，但先要做 §3.3 的实际监听端口确认，再谈性能调优。

**仍然不变的结论**：1v1 保留 P2P 是唯一「服务器媒体成本为零」的路径；任何中继/转发都要付出出向带宽与 CPU，端口只是其中最容易被消除的一项约束。

---

## 7. ★ 关键理解点

- **核心机制**：区分会话需要标识。标准 TURN 用「relay 目的端口」，SFU 用「ICE ufrag + 源地址」，coturn multiplex-peer 用「peer 源 IP:port 表」；谁掌握标识，谁就能少占端口。
- **反向理解**：共用一个端口并不等于「没有上限」。ufrag 表、源地址表、轨道表、配额、FD、带宽任一到顶都会拒绝新会话；而且分用失败时（ufrag 未命中、源 IP 被 SNAT、同 peer 地址被两个 allocation 占用）表现为**丢包或 508**，比端口耗尽更难排查。
- **边界与失效条件**：TURN 的透明中继性质决定了 peer 包不带会话标识；SFU 单端口依赖客户端先发 STUN 握手；QUIC CID 依赖 LB 按 CID 路由；`multiplex-peer` 依赖源 IP 不被 SNAT、且版本支持。任何一条不成立，单端口方案就退化或不可用。
- **对比性理解**：「端口数」是本地端点编号空间（16 位），「连接数」由四元组唯一性决定，「会话数」由上层状态表决定；三者不在同一层，不能互相换算。应用层复用把瓶颈从第一项搬到第三项，但带宽、CPU、内存这三项硬资源始终没动。

**本篇未展开**：TCP 状态机与 TIME_WAIT、内核网络栈参数、DTLS 握手细节、QUIC 迁移的路径验证、coturn 各版本特性矩阵。

---

## 8. 自检

**概念题**：

1. 为什么一台 nginx 只监听一个 443 端口却能承载十万条 TCP 连接？「端口数限制连接数」错在哪？
2. TURN 的 relayed transport address 是什么？为什么 peer 发到这个地址的包没有会话标识？
3. 「双边中继双方各占一个端口」在什么情况下不成立？
4. Pion UDPMux 收到一个陌生源地址的包，按什么顺序判断该交给哪个会话？
5. RFC 7983 的首字节分用解决的是哪一层的问题？它和 ufrag 分用有什么区别？
6. coturn `multiplex-peer` 用 8 个端口跑 2 万 allocation 靠的是什么标识？它的三个前提是什么？
7. HTTP/2 stream 与 ICE ufrag mux 是同一类复用吗？为什么？

**手撕题**：16 个客户端同时连 LiveKit 的 `UDP 7882`，其中客户端 `userId=10301` 的源地址是 `198.51.100.7:51001`。要求：① 写出第一个 STUN Binding Request 到达后 Pion UDPMux 的判定链（首字节、USERNAME、ufrag、两张表）；② 写出后续 SRTP 包如何走热路径；③ 说明若该客户端换网导致源地址变化会发生什么、靠什么机制恢复；④ 对比同样 16 个会话走标准 coturn relay 需要多少端口、为什么；⑤ 说明把 coturn 换成 multiplex-peer 后，公式里哪一项被删掉、哪几项仍在。

**通关标准**：能不看资料说清「端口 ≠ 连接数」，能解释 TURN 与 SFU 在「有没有会话标识」上的根本差别，并能指出单端口复用把瓶颈搬到了哪里。

---

## 9. 参考与引用

| 类别 | 来源 |
|---|---|
| 规范（A） | RFC 5766 / 8656（TURN allocation、relayed transport address、permissions、channel bindings）、RFC 8445（ICE、ufrag）、RFC 8489（STUN USERNAME）、RFC 7983 / RFC 9443（同端口首字节分用）、RFC 5764（DTLS-SRTP）、RFC 9000（QUIC Connection ID）、RFC 6062（TURN TCP relay） |
| 官方实现（A） | coturn `docs/multiplex-peer.md`（标准模式调用链、`mp_peer_table`、线程 pin、`--multiplex-peer` 参数与限制）、`pion/ice/udp_mux.go`（`GetConn(ufrag)`、`connsIPv4/6`、`addressMap`、`connWorker` 三步分用）、LiveKit `config-sample.yaml`（`udp_port` 建议 ≥ vCPU）、LiveKit 官方《端口和防火墙》《客户端协议》《LiveKit SFU》 |
| 项目事实（B） | [09 边界与协作全景](./09-音视频模块边界与协作全景.md)、[10 服务器转发能力上限](./10-服务器转发能力上限与优化.md)、`docker/coturn/turnserver.conf`、`docker/docker-compose.prod.yml`、[会议/05 连通性](../会议/05-连通性-NAT防火墙与端口.md)、[技术细节/LiveKit/05 分布式部署](../../技术细节/LiveKit/05-分布式部署与故障模式.md) |
| 待复核 | coturn `4.6-alpine` 是否包含 `--multiplex-peer`（该文档来自 master）；`limit.num_tracks` 默认值的计数口径；项目 prod 实际监听的 UDP 端口模式 |

> 证据分级沿用 [00 总览](./00-总览-调研结论与演进路线.md)：A = 标准/官方源码，B = 仓库事实，C = 估算。本文的机制结论均可由上述源码与 RFC 复核，涉及具体版本与容量的数字上线前需实测。
