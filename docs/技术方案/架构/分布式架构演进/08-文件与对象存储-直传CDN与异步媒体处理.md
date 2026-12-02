# 08 · 文件与对象存储：直传、CDN 与异步媒体处理

> 结论：**当前上传是“客户端 → biz → 对象存储”的服务端中转，且整个文件先 `io.ReadAll` 进内存（单文件上限 100MB），图片压缩还在请求 goroutine 里同步做。**
> 这条路径同时消耗 biz 的带宽、内存、CPU 和连接，是典型的“把对象存储用成了本地磁盘”。
> 改造方向：**客户端直传（presigned URL）→ 服务端只做元数据与校验 → 图片处理异步化 → 下载走 CDN。**

---

## 1. 现状事实

| 事实 | 证据 |
|---|---|
| 明确“服务端中转上传，不做客户端直传” | `biz/internal/blob/s3.go:1-3` |
| 单文件 `io.ReadAll` 进内存，硬限 100MB | `biz/internal/api/upload_routes.go:43-61` |
| 秒传：整文件 `md5.Sum(buffer)` → 查 `uploaded_files` → 命中直接返回 URL | `upload_routes.go:78-99` |
| 未命中：`PutObject(bytes.NewReader(buffer))` → 写 `uploaded_files` | `upload_routes.go:91-99`、`blob/s3.go:36-50` |
| 多文件最多 10 个，逐个 `ReadAll` 后串行上传 | `upload_routes.go:144-175` |
| 分片：首片建 multipart session，每片 `UploadPart` | `upload_routes.go:225-269`、`blob/s3multipart.go:40-71` |
| 合并：`ListUploadedParts` 全量分页 + 排序 + 校验片数 + `Complete` | `upload_routes.go:272-318`、`s3multipart.go:74-139` |
| 流式：`PutObjectStream(ctx, key, c.Request.Body, ...)`，仍是服务端中转 | `upload_routes.go:321-341`、`blob/s3.go:53-57` |
| 图片压缩：`imaging.Decode` + `imaging.Encode(JPEG)` 在请求 goroutine 同步执行 | `upload_routes.go:344-389` |
| 断点续传：`ListUploadedParts` 返回已上传片索引 | `upload_routes.go:392-413` |
| 下载 URL = `S3_PUBLIC_BASE_URL + "/" + key`，下载不经 biz | `blob/s3.go:30-32` |
| 双 SDK：单文件/流式走 minio-go，分片走 aws-sdk-go-v2 | `blob/s3multipart.go:1-10` |
| gin multipart 内存上限 100MB | `biz/internal/api/router.go:32` |
| nginx `client_max_body_size 100m` | `docker/nginx/nginx.conf:12-14` |

### 1.1 当前上传链路

```mermaid
flowchart TD
    C["客户端"] -->|"multipart/form-data"| N["nginx 100MB"]
    N --> B["biz 请求 goroutine"]
    B --> R["io.ReadAll 全量进内存"]
    R --> M["md5.Sum 整文件"]
    M --> Q{"uploaded_files 命中?"}
    Q -->|"是"| URL["返回已有 URL"]
    Q -->|"否"| P["PutObject / UploadPart"]
    P --> DB["写 uploaded_files / upload_sessions"]
    DB --> URL
    R -.-> MEM["内存峰值：单文件 100MB × 并发"]
    B -.-> CPU["图片压缩解码/编码在请求线程"]
```

---

## 2. 瓶颈与风险

| # | 问题 | 影响 | 边界 |
|---|---|---|---|
| F1 | 全量进内存 | 并发上传时 OOM；GC 抖动 | 单文件 100MB；10 并发即 1GB 峰值 |
| F2 | 上传带宽经 biz | biz 网卡成为瓶颈；挤占 API 带宽 | 与消息/SSE 共享进程与网卡 |
| F3 | 图片压缩同步 | 大图解码 CPU 打满请求线程；延迟高 | `imaging.Decode` 可被超大像素图炸弹拖垮 |
| F4 | md5 整文件计算 | CPU + 内存双成本 | 100MB × 并发 |
| F5 | 上传可用性绑 biz | biz 滚动发布/故障时上传失败 | 无独立上传面 |
| F6 | 下载直连对象存储 | 无 CDN，跨地域延迟高、回源成本高 | 公开 URL 无签名，私有性不足 |
| F7 | 双 SDK 并存 | 行为不一致、维护成本 | minio-go + aws-sdk |
| F8 | 分片合并全量 List | 大文件片数多时慢 | 未按片数上限限制 |

> 关键理解：**F1/F2 是容量问题，F3 是 CPU 安全问题，F5 是可用性问题，F6 是体验/成本问题。** 直传解决 F1/F2/F5；异步处理解决 F3；CDN 解决 F6。

---

## 3. 目标架构

```mermaid
flowchart TD
    C["客户端"] --> I["POST /uploads/init<br/>文件名/大小/hash"]
    I --> H{"hash 已存在?"}
    H -->|"是"| OK["秒传：返回 fileId + URL"]
    H -->|"否"| S["服务端创建上传会话<br/>返回 presigned URL"]
    S --> U["客户端直传对象存储<br/>PUT 或 multipart"]
    U -->|"分片"| P1["逐片 presigned URL"]
    P1 --> U
    U --> CB["POST /uploads/complete<br/>fileId + etag/hash"]
    CB --> V["服务端 HEAD 校验<br/>大小/类型/etag"]
    V --> DB["写元数据 uploaded_files"]
    DB --> ASYNC["异步任务：缩略图/转码/EXIF 清洗"]
    ASYNC --> OUT["写回 variants"]
    OK --> CDN["CDN + 签名 URL"]
    OUT --> CDN
    DB --> CDN
```

### 3.1 上传方式对比

| 方案 | 数据路径 | 优点 | 缺点 | 结论 |
|---|---|---|---|---|
| A. 服务端中转（现状） | client → biz → S3 | 实现简单、可即时校验 | 内存/带宽/CPU 全压 biz | 仅保留给小文件/兼容 |
| **B. Presigned PUT** | client → S3 | 简单、无中转 | 单次 PUT 不适合超大文件；难断点续传 | 小文件（≤10MB） |
| **C. Presigned Multipart** | client → S3 分片 | 大文件、断点续传、并发片 | 客户端要管理片号/etag | **推荐主路径** |
| D. STS 临时凭证 + SDK | client → S3 | 客户端 SDK 全功能 | 凭证下发与权限收敛复杂 | 超大文件/桌面端可选 |
| E. 独立上传服务 | client → upload-svc → S3 | 隔离 | 仍是中转，多一个服务 | 不推荐 |

**推荐 B + C 组合**：
- ≤10MB：`POST /uploads/init` 返回 presigned PUT。
- >10MB：返回 `CreateMultipartUpload` 的 uploadId + 每片 presigned URL；客户端并发上传；`complete` 时服务端 `ListParts` 校验。
- 秒传：客户端先算 SHA-256（Web 用 `crypto.subtle.digest`，iOS 用 CryptoKit），`init` 时带上；命中直接返回。
- 为什么用 SHA-256 而不是 MD5：抗碰撞、浏览器原生支持；已有 `uploaded_files.md5` 可保留兼容，新增 `sha256` 列。

### 3.2 接口设计

| 接口 | 作用 | 关键点 |
|---|---|---|
| `POST /api/uploads/init` | 创建会话/秒传 | 入参：filename、size、contentType、sha256；返回：`fileId`、`mode`（single/multipart）、`uploadId`、`urls[]` |
| `POST /api/uploads/complete` | 完成校验 | 入参：fileId、parts[{partNumber,etag}]；服务端 `HEAD` 校验大小/类型，`ListParts` 校验片数 |
| `POST /api/uploads/abort` | 取消 | `AbortMultipartUpload` + 删会话 |
| `GET /api/uploads/resume/:fileId` | 断点续传 | 返回已上传片号 |
| `GET /api/uploads/:fileId/url` | 下载/预览 | 返回 CDN 签名 URL（短 TTL） |

服务端只做：
1. 鉴权与配额（单用户日上传量）。
2. 生成 key（`uploads/{yyyymm}/{sha256}{ext}`）。
3. 签发 presigned URL（有效期 15min）。
4. 完成后校验并写元数据（`uploaded_files`：sha256、size、content_type、owner、object_key、status）。
5. 投递异步任务（缩略图/转码/病毒扫描）。

### 3.3 图片/媒体异步处理

| 任务 | 触发 | 执行 | 产物 |
|---|---|---|---|
| 缩略图 | 图片上传完成 | 媒体 worker（Pulsar 队列） | `thumb/{fileId}.webp` |
| 格式转换 | 可选 | 同上 | `webp`/`avif` |
| EXIF 清洗 | 图片 | 同上 | 覆盖或新对象 |
| 视频转码 | 视频 | 独立转码 worker/云服务 | HLS 分片 |
| 病毒扫描 | 所有文件 | ClamAV/云扫描 | `status=clean/infected` |

安全限制：
- 解码前限制像素数（如 ≤ 5000 万像素），防 decompression bomb。
- 只允许白名单 MIME；以文件头嗅探为准，不信 `Content-Type`。
- 图片处理在独立 worker/容器，设 CPU/内存上限；不要放在 HTTP 进程。
- 处理失败不影响原文件下载，只标记 `variants` 缺失。

### 3.4 下载与 CDN

| 资源 | 访问方式 | 缓存 |
|---|---|---|
| 公开头像/表情 | CDN 公开 URL | `max-age=86400` |
| 私聊图片/文件 | CDN 签名 URL（短 TTL） | `private, max-age=3600` |
| 群文件 | 签名 URL + 成员校验 | 同上 |
| 游戏产物 | 签名 URL + 属主/分享 token | `max-age=300` |

- 私有桶：关闭公共读；所有下载走签名（COS `q-sign-algorithm` 或 CDN 鉴权）。
- CDN 回源加 `Origin Shield`，减少回源次数。
- 大文件下载支持 Range，CDN 透传。
- 防盗链：Referer 白名单 + 签名，二选一或叠加。

### 3.5 安全与合规

| 风险 | 控制 |
|---|---|
| 恶意文件 | MIME 白名单 + 病毒扫描 + 隔离桶 |
| 图片炸弹 | 像素/尺寸上限；解码超时 |
| 路径穿越 | key 由服务端生成，不用原始文件名做路径 |
| 越权下载 | 签名 URL + 属主/成员校验；禁止可枚举 key |
| 上传滥用 | 用户日配额 + 单文件大小 + 并发上传数 |
| 数据残留 | 删除文件时标记 + 异步清理；对象存储生命周期规则 |
| 跨境/合规 | 按地域选择桶；敏感文件加密（SSE-KMS） |

---

## 4. 迁移路径

| 阶段 | 动作 | 兼容 |
|---|---|---|
| 1 | 新增 `sha256` 列与 `uploads/init|complete|abort` 接口 | 旧接口保留 |
| 2 | Web 端灰度：新上传走直传，失败回退旧接口 | 功能开关 |
| 3 | iOS 端接入（CryptoKit + URLSession 分片） | 同上 |
| 4 | 旧 `uploadImg`/`single`/`chunk` 标记 deprecated，限制新客户端 | 保留读路径 |
| 5 | 媒体处理 worker 上线，缩略图回填 | 原图仍可访问 |
| 6 | CDN + 私有桶 + 签名 URL | 公开 URL 逐步失效 |

> 注意：直传后 nginx 的 `client_max_body_size` 可以从 100MB 降到 2MB；这是边缘层安全的额外收益（见 01）。

---

## 5. 容量与成本

| 指标 | 现状 | 直传后 |
|---|---|---|
| biz 内存峰值 | 并发 × 100MB | O(1)（只处理元数据） |
| biz 带宽 | 上传 + 下载全经过 | 仅元数据/签名 |
| 图片压缩 CPU | 请求线程 | 独立 worker，可弹性 |
| 下载延迟 | 对象存储源站 | CDN 边缘，P95 降低 |
| 秒传命中 | 整文件 md5 | 客户端 hash，服务端 O(1) 查 |

---

## 6. 实施步骤与验收

| 步 | 动作 | 验收 |
|---|---|---|
| 1 | 加 `sha256`、上传会话表字段 | 秒传命中率可观测 |
| 2 | 实现 init/complete/abort/resume | 分片上传成功率 ≥ 99.9% |
| 3 | Web 灰度直传 | biz 上传内存峰值下降 ≥ 90% |
| 4 | 媒体 worker + 缩略图 | 图片首屏加载 ≤ 300ms |
| 5 | CDN + 签名 URL | 下载 P95 ≤ 200ms；越权访问 = 0 |
| 6 | 关闭旧接口新流量 | 旧接口 QPS → 0 |

### 6.1 验收口径

- 100MB 文件上传：biz 内存增量 < 10MB；上传耗时由客户端带宽决定，不由 biz 决定。
- 断点续传：中断后恢复，已上传片不重传。
- 秒传：相同文件第二次上传 < 100ms。
- 安全：伪造 MIME、超大像素、路径穿越、越权下载四类用例全部拒绝。

---

## 7. 证据索引

| 事实 | 位置 |
|---|---|
| 服务端中转声明 | `biz/internal/blob/s3.go:1-3` |
| 全量 ReadAll / 100MB | `biz/internal/api/upload_routes.go:43-61` |
| 秒传 md5 | `upload_routes.go:78-99` |
| 多文件串行 | `upload_routes.go:144-175` |
| 分片与合并 | `upload_routes.go:225-318`、`blob/s3multipart.go:40-139` |
| 流式中转 | `upload_routes.go:321-341`、`blob/s3.go:53-57` |
| 图片压缩同步 | `upload_routes.go:344-389` |
| 断点续传 | `upload_routes.go:392-413` |
| 下载 URL | `blob/s3.go:30-32` |
| 双 SDK | `blob/s3multipart.go:1-10` |
| multipart 内存上限 | `biz/internal/api/router.go:32` |
| nginx 100MB | `docker/nginx/nginx.conf:12-14` |

> 未验证项：COS 的 presigned multipart 具体签名方式与 CORS 配置需按腾讯云文档实测；本文给的是 S3 兼容通用方案，不假设所有 S3 实现行为一致。
