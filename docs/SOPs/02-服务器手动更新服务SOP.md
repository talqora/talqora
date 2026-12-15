# 02-服务器手动更新服务 SOP

> 定位:GitHub Actions 自动部署**不可用时的兜底**(典型场景:基础镜像拉取超时、GFW 干扰 SSH 长连接)。
> 手动更新与 Action 跑的是同一套脚本/命令,效果一致;两者可以混用,服务器状态幂等。
>
> 服务器:`119.45.116.74`(南京腾讯云)｜用户:`usr00`(免密 sudo + docker 组)
> 本地密钥:`~/talqora/keys/usr00-deploy`(已 gitignore)
> 部署目录:`/opt/our-chat`(talqora)、`/opt/agent-server`(agent-server)、监控:`/opt/our-chat/docker/monitoring`

## 0. 环境变量(一次配置,本地 shell 里 export)

```bash
export DEPLOY_KEY="$HOME/talqora/keys/usr00-deploy"
export SRV="usr00@119.45.116.74"
alias sshsrv="ssh -i $DEPLOY_KEY -o StrictHostKeyChecking=no $SRV"
```

## 1. 前置检查(每次更新前)

```bash
# 1) 服务器可达 + docker 正常
sshsrv 'docker ps --format "{{.Names}} {{.Status}}"'

# 2) 本地代码已提交(手动更新传的是 git 跟踪文件;未提交的改动不会上去)
git -C ~/talqora status --short
git -C ~/agent-server status --short

# 3) 确认要更新的分支/提交
git -C ~/talqora log --oneline -3
git -C ~/agent-server log --oneline -3
```

## 2. talqora(web/biz/gateway)更新

```bash
cd ~/talqora

# 1) 同步源码到服务器。⚠️ macOS 必须 COPYFILE_DISABLE=1:
#    否则 tar 会生成 ._xxx 的 AppleDouble 元数据文件混进构建上下文,
#    曾导致 alembic "null bytes" 报错(见 game-server 开发记录 debug/04 类坑)。
COPYFILE_DISABLE=1 tar czf - biz gateway web docker \
  | sshsrv 'rm -rf /opt/our-chat/{biz,gateway,web,docker} && tar xzf - -C /opt/our-chat'

# ⚠️ 第 1 步会连服务器的 .env / keys/oauth-private-prod.pem 一起删掉(它们不在 git 里)!
#    同步后必须恢复(值见 secret.md;私钥是本地 keys/oauth-private-prod.pem 的 base64):
#    写法参考:base64 < keys/oauth-private-prod.pem | sshsrv 'base64 -d | sudo tee /opt/our-chat/docker/keys/oauth-private-prod.pem >/dev/null'
#    .env 也可不手写,直接让 ci-deploy.sh 生成(见下)。

# 2) 构建 + 启动
#    ⚠️ 只 scp 不构建 = 白同步(容器还是旧镜像);构建需要 export 两个构建期变量。
sshsrv 'cd /opt/our-chat/docker && export WEB_PUBLIC_ORIGIN=https://tujiang.tech && \
  export NODE_AUTH_TOKEN=<PAT 见 secret.md> && \
  docker compose -f docker-compose.prod.yml build --progress plain && \
  docker compose -f docker-compose.prod.yml up -d --remove-orphans && \
  docker exec our-chat-web nginx -t && docker exec our-chat-web nginx -s reload'

# 3) 验证
curl -s https://tujiang.tech/api/health || true
curl -s -o /dev/null -w "前端 HTTP %{http_code}\n" https://tujiang.tech/
```

> 💡 更省事：**.env 的权威来源是 GitHub Secret**（CI 每次部署用 secret 重写）。
> 手工同步后如果 .env 丢了/错了，跑一次 `ci-deploy.sh` 的 .env 生成段即可恢复
> （或直接触发一次 Action，它会完整重写）。**不要手工维护 .env，改配置 = 改 GitHub Secret**。

> 构建时间参考:层缓存命中时 1-3 分钟;**Dockerfile/package.json 变更时首次构建 5-15 分钟**。
> 长构建建议放后台:`sshsrv 'cd /opt/our-chat/docker && nohup bash deploy-build.sh > /tmp/deploy.log 2>&1 &'` 然后 `tail -f` 轮询。

## 3. agent-server(rag/game)更新

```bash
cd ~/agent-server

# 1) 同步源码(同上,COPYFILE_DISABLE 必须)
COPYFILE_DISABLE=1 tar czf - apps packages pyproject.toml uv.lock requirements.lock.txt docker \
  | sshsrv 'rm -rf /opt/agent-server/{apps,packages,docker} && tar xzf - -C /opt/agent-server && \
            cp /opt/agent-server/pyproject.toml /opt/agent-server/pyproject.toml 2>/dev/null; true'

# 2) 构建 + 启动
sshsrv 'cd /opt/agent-server/docker && \
  docker compose -f docker-compose.prod.yml build --progress plain && \
  docker compose -f docker-compose.prod.yml up -d --remove-orphans'

# 3) 验证
sshsrv 'curl -s http://localhost:3101/api/health; echo; curl -s http://localhost:3102/api/health; echo'
```

> ⚠️ **requirements.lock.txt 变更必须重新构建镜像**(新增依赖时),否则 venv 里没有新包。

## 4. 监控栈(Prometheus + Grafana)

```bash
# 更新监控配置/看板(prometheus.prod.yml / grafana provisioning 在 talqora/docker/monitoring)
# 同步后:
sshsrv 'cd /opt/our-chat/docker/monitoring && \
  docker compose -f docker-compose.monitoring.prod.yml up -d'
# Grafana 面板:https://tujiang.tech/monitor/(密码见 secret.md 的 GF_ADMIN_PASSWORD)
```

## 5. 基础镜像拉不动/极慢时:先换腾讯云内网源,再本机中转

公共加速器(daocloud/dockerproxy 等)**时好时坏**;Action 超时的常见原因就是它。

### 5.1 首选:腾讯云内网镜像站 `mirror.ccs.tencentyun.com`

服务器就在腾讯云上,这个源走**内网**,免费、无需账号、不受公共加速器劣化影响。
2026-12-13 实测(同一 3.6MB 镜像 alpine:3.19,且当时还有一条慢拉取在抢带宽):

| 源 | 耗时 |
|---|---|
| `mirror.ccs.tencentyun.com`(腾讯云内网) | **2.7 s** |
| `docker.xuanyuan.me` | 15 s |
| `docker.1ms.run` | 48 s |
| `docker.m.daocloud.io`(daemon 现配置) | ≈102 KiB/s(41.94MB 的 tempo 拉 8 分钟未完成) |

**拉单个镜像**(显式 registry 前缀会绕过 daemon 里的 mirror 列表):

```bash
sshsrv 'docker pull mirror.ccs.tencentyun.com/grafana/tempo:2.6.1'
# ⚠️ 必须重打成 compose 里的名字,否则 compose 会当作没有、再去慢源拉一遍
sshsrv 'docker tag mirror.ccs.tencentyun.com/grafana/tempo:2.6.1 grafana/tempo:2.6.1 && \
        docker rmi mirror.ccs.tencentyun.com/grafana/tempo:2.6.1'
```

**一劳永逸**:把内网源放到 daemon 的 mirror 首位(对所有 `docker.io/*` 生效),`reload` 即可、不用重启容器:

```bash
# /etc/docker/daemon.json
"registry-mirrors": ["https://mirror.ccs.tencentyun.com", "https://docker.m.daocloud.io"]
# 生效:
sudo systemctl reload docker && docker info | grep -A3 'Registry Mirrors'
```

> 监控栈三件套 `grafana/tempo` + `grafana/loki` + `otel/opentelemetry-collector-contrib` 是 Grafana 家族镜像,
> **共享大量基础层**。在慢源上并发拉取会触发 containerd ingest 竞争,报
> `failed commit on ref "layer-sha256:…": commit failed: rename …/ingest/…/data …: no such file or directory`,
> 整次部署直接失败(2026-12-13 实际踩到;不是磁盘满,当时 `/` 还有 111G)。
> 处理:换上面内网源**串行**拉好,compose 层缓存命中后就不会再下载。

### 5.2 兜底:本机中转(最后手段)

新基础镜像内网源也没有、且 daemon 镜像加速全挂时,本机(网络通 docker hub)拉好直接传:

```bash
# 本机:拉 linux/amd64 镜像(服务器是 x86_64)
docker pull --platform linux/amd64 node:22

# 本机:直接流式传输到服务器(不落中转文件)
docker save node:22 | gzip | sshsrv 'gzip -d | docker load'

# 服务器:确认镜像就绪
sshsrv 'docker images node:22'
```

之后重跑第 2/3 节的构建即可(层缓存命中)。
**建议每次新增大镜像时主动预热一遍**,避免 Action 再超时。

## 6. 常见坑速查(都是踩过的)

| 症状 | 原因 | 处理 |
|---|---|---|
| alembic `null bytes` | macOS tar 的 `._` 元数据文件混入 | `COPYFILE_DISABLE=1` + 服务器 `find /opt -name "._*" -delete` |
| PG `password authentication failed for user "admin"` | .env 的 `POSTGRES_USER` 与数据卷初始值不一致 | our-chat 数据卷是 `admin` 初始化的、agent 的是 `agent`;**用户名由数据卷决定,不能改**;密码可用容器内 psql 重置(改 pg_hba 为 trust → ALTER USER → 恢复) |
| milvus 崩溃 `Endpoint url cannot have fully qualified paths` | `MINIO_ADDRESS` 带了 `https://` | 只写 `host:port`,SSL 由 `MINIO_USE_SSL` 控制 |
| OAuth 报「不是 PKCS#8 PEM 私钥」/ JWKS 404 | 私钥传输时忘 `base64 -d`(文件内容成了 base64 文本) | 管道里必须 `base64 -d \| sudo tee`;验证 `head -1` 是 `-----BEGIN PRIVATE KEY-----` 且大小 ~1704B |
| 改了 nginx 配置不生效 | 配置是卷挂载,容器不自动 reload | `docker exec our-chat-web nginx -s reload`(deploy-build.sh 已自动做) |
| scp 同步后服务起不来 | `rm -rf docker` 把服务器 `.env`/`keys/` 一起删了 | 同步后恢复 .env(值来自 GitHub Secret)与 OAuth 私钥;见第 2 节警告 |
| 只 scp 不构建,功能还是旧的 | 容器跑的是旧镜像 | 每次同步源码后必须 `docker compose build`(biz/gateway/web 都构建) |
| uv sync 卡死(曾用于构建,现已弃用) | uv 在 Linux 容器死锁 | 已切 pip;不要改回 uv |
| docker 拉镜像极慢(实测 102 KiB/s) | 公共加速器劣化(时好时坏) | 见 5.1:优先走腾讯云内网源 `mirror.ccs.tencentyun.com`(实测 2.7s/3.6MB) |
| `failed commit on ref "layer-sha256:…": commit failed: rename …/ingest/…/data …: no such file or directory` | 慢源上**并发**拉取同族镜像(Grafana 家族共享基础层)触发 containerd ingest 竞争;**与磁盘无关** | 先确认 `df -h` 有余量,再按 5.1 用内网源**串行**拉齐镜像后重跑;不是代码问题 |
| `chmod: changing permissions of 'logs': Operation not permitted` | `/opt/our-chat/docker/logs` 被 root 抢占(手工 root 身份 compose up / docker 自动创建 bind 源目录) | `sudo chown -R usr00:usr00 /opt/our-chat/docker/{logs,keys}`(2026-12-13 实际踩到) |

## 7. 回滚

```bash
# 回滚 = 检出旧提交,再跑一遍更新流程(构建上下文即回滚)
git -C ~/talqora checkout <旧提交>      # 或 agent-server
# 然后重跑第 2 或第 3 节
```

> 数据库无自动回滚:alembic 迁移是前向的;如需回滚数据层,需手写 downgrade 迁移(慎重)。
