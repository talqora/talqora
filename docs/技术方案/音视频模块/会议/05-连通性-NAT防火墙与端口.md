# 05 · 连通性：NAT、防火墙与端口

> **一句话结论：会议"能开但黑屏/没声音"，九成不是 SFU 的问题，而是信令或媒体没通。** 信令走 `wss/443`（经 nginx），媒体走 `UDP 7882`（主）/`TCP 7881`（兜底）；任何一条链路被挡，都会表现为不同的故障。
>
> 证据级别：WebRTC/ICE 标准与 LiveKit 文档（A）；本项目部署配置（B）；网络环境判断（C）。

---

## 1. 先分清"信令不通"还是"媒体不通"

| 症状 | 可能链路 | 排查入口 |
|---|---|---|
| 会议弹窗一直"加入中"，随后报错 | 信令：`wss /livekit/rtc` | 浏览器 Network → WS 是否 101 |
| 加入成功但自己画面黑 | 采集权限/设备 | 浏览器摄像头权限、`getUserMedia` 错误 |
| 自己正常、对方看不到 | 上行媒体 UDP/TCP | ICE 候选、防火墙出站 |
| 对方正常、自己看不到 | 下行媒体 | ICE 候选、NAT 类型 |
| 全员黑屏 | SFU/端口/证书 | LiveKit 容器、7882/7881、`node-ip` |
| 只有公司网络失败 | 企业防火墙拦 UDP | TCP 7881 / TURN/TLS 443 |

---

## 2. 原理：ICE 如何找到一条能走的路

```mermaid
flowchart TD
    A["客户端收集候选"] --> B{"host 候选<br/>本机网卡"}
    A --> C{"srflx 候选<br/>STUN 反射地址"}
    A --> D{"relay 候选<br/>TURN 中继"}
    B --> E["与 SFU 候选做连通性检查"]
    C --> E
    D --> E
    E -->|"UDP 通"| F["直连/反射路径<br/>延迟最低"]
    E -->|"UDP 不通"| G["TCP 7881 兜底"]
    E -->|"全不通"| H["TURN relay<br/>（需启用）"]
    F --> I["DTLS 握手 → SRTP 媒体"]
    G --> I
    H --> I
    I --> J["会议画面/声音"]

    classDef ok fill:#e6f4ea,stroke:#34a853,color:#111
    classDef err fill:#fce8e6,stroke:#ea4335,color:#111
    class F,G ok
    class H err
```

关键点：

1. **ICE 是"试"出来的**，不是配置出来的；候选越多，成功率越高，但收敛越慢。
2. **UDP 优先**：延迟低、无队头阻塞；被防火墙拦时只能退化到 TCP（延迟更高、易受丢包影响）。
3. **TURN 是最后兜底**：所有直连失败时，媒体经中继服务器转发，成本与延迟都更高。
4. **DTLS-SRTP** 是媒体加密层，ICE 通了之后才握手；证书/指纹不匹配会直接失败。

---

## 3. 我们的部署拓扑

### 3.1 dev

| 链路 | 配置 |
|---|---|
| 页面 | `https://localhost:5173`（mkcert） |
| 信令 | `wss://localhost:5173/livekit` → Vite proxy → `livekit:7880` |
| 媒体 | `UDP 7882` 直连（Docker 端口映射） |
| ICE | LiveKit `--node-ip 127.0.0.1` |

> 为什么不用 `ws://localhost:7880`：https 页面连明文 ws 属于 mixed content，浏览器直接拒绝（我们实测 `onerror`）。

### 3.2 prod

| 链路 | 配置 |
|---|---|
| 信令 | `wss://tujiang.tech/livekit` → nginx → `livekit:7880`（7880 不对外） |
| 媒体 | `UDP 7882`（主）+ `TCP 7881`（兜底），需安全组 + firewalld 放行 |
| ICE | `--node-ip ${LIVEKIT_EXTERNAL_IP}`（公网 IP） |

**必须同时放行两层防火墙：**

```bash
# 服务器 firewalld
firewall-cmd --permanent --add-port=7881/tcp --add-port=7882/udp
firewall-cmd --reload
```

腾讯云安全组同样添加入站规则（`TCP:7881`、`UDP:7882`）。详见 `secret.md`。

---

## 4. 常见故障与定位

| 故障 | 根因 | 修复 |
|---|---|---|
| `wss /livekit/rtc` 返回 401 | token 无效/过期/房间不匹配 | 检查 biz 与 LiveKit 的 key/secret 是否一致；重新 join |
| `wss` 返回 502 | nginx 找不到 `livekit` 上游 | 确认容器同网络、服务名 `livekit`、端口 7880 |
| `wss` 101 但媒体不通 | UDP 7882 被安全组/firewalld 拦 | 放行 UDP；临时验证 TCP 7881 |
| 所有候选都是 172.x/10.x | `node-ip` 配成容器内网 IP | 改成公网 IP（`LIVEKIT_EXTERNAL_IP`） |
| 外网能进、内网不能（或反之） | NAT 回环/hairpin 不支持 | 内网也走公网域名；或配 split DNS |
| 开 VPN 后必失败 | TUN/fakeip 污染候选 | 见 [VPN 专题](../tech/VPN代理为何毁掉WebRTC-fakeip与TUN模式深度分析.md) |
| 公司网络失败、手机热点正常 | 企业防火墙拦 UDP | 启用 TURN/TLS 443 或 TCP 7881 |

### 4.1 一分钟自检

```bash
# 1. 信令可达（应 200）
curl -sk -o /dev/null -w '%{http_code}\n' https://tujiang.tech/livekit/

# 2. LiveKit 在跑且 nodeIP 正确
docker logs our-chat-livekit | grep "starting LiveKit"

# 3. 端口监听
ss -lunp | grep 7882
ss -ltnp | grep 7881

# 4. 浏览器侧
#    Network → WS /livekit/rtc 是否 101
#    chrome://webrtc-internals → candidate-pair 是否有 succeeded
```

---

## 5. 优化方向

### 5.1 启用 TURN/TLS（严格网络兜底）

- LiveKit 内置 TURN，可配置 TLS 证书（A）；
- 对只放行 443 的企业网，TURN/TLS 443 是最后的通路；
- 代价：中继带宽成本、延迟增加；需要证书与端口规划。
- 注意：我们 1v1 已有 coturn；会议可以复用同一套 TURN 基础设施，或直接启用 LiveKit 内置 TURN。

### 5.2 连通性预检

入会前做一次轻量探测：

```text
1. fetch /livekit/rtc/validate（信令）
2. 尝试建立 WS（101）
3. 收集 ICE 候选，判断是否只有 host（可能被 NAT）
4. 失败则提示"网络限制，建议切换网络/VPN"
```

### 5.3 多区域接入

- 按用户就近选择 LiveKit 节点（GeoDNS/调度）；
- 跨区房间用级联/分区，避免媒体绕地球。

### 5.4 端口规划

| 端口 | 用途 | 建议 |
|---|---|---|
| 7880 | 信令 | 不对外，仅 nginx |
| 7881 | ICE/TCP | 对外 |
| 7882 | 媒体/UDP | 对外 |
| 443 | wss/TLS | 对外（必须） |

---

## 6. 代码/配置落点

| 文件 | 说明 |
|---|---|
| `web/vite.config.ts` | dev `/livekit` ws 反代 |
| `docker/nginx/conf.d/default.conf` | prod `/livekit/` wss 反代 |
| `docker/docker-compose.dev.yml` | dev LiveKit（`--node-ip 127.0.0.1`） |
| `docker/docker-compose.prod.yml` | prod LiveKit（node-ip 公网、端口映射） |
| `secret.md` | 安全组/firewalld 放行清单 |
| `biz/internal/service/livekit.go` | token 的房间绑定（连错房间会 401） |

---

## 7. 相关文档

- [00-会议技术难点总览](./00-会议技术难点总览.md)
- [01-入会令牌](./01-入会令牌-15分钟限制与续期.md)
- [04-弱网与 QoE](./04-弱网与QoE-拥塞控制与降级.md)
- [音视频通话-NAT穿透与自建TURN方案](../音视频通话-NAT穿透与自建TURN方案.md)
- [VPN 为何毁掉 WebRTC](../tech/VPN代理为何毁掉WebRTC-fakeip与TUN模式深度分析.md)
