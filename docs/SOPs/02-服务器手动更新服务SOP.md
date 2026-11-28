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

# 2) 构建 + 启动(与 Action 的 ci-deploy.sh 等价;.env 已在服务器,不用动)
sshsrv 'cd /opt/our-chat/docker && \
  docker compose -f docker-compose.prod.yml build --progress plain && \
  docker compose -f docker-compose.prod.yml up -d --remove-orphans && \
  docker exec our-chat-web nginx -t && docker exec our-chat-web nginx -s reload'

# 3) 验证
curl -s https://tujiang.tech/api/health || true
curl -s -o /dev/null -w "前端 HTTP %{http_code}\n" https://tujiang.tech/
```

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

## 5. 基础镜像拉不动时:本机中转(兜底中的兜底)

公共加速器(daocloud/dockerproxy 等)**时好时坏**;Action 超时的常见原因就是它。
新基础镜像拉不动时,本机(网络通 docker hub)拉好直接传:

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
| PG `password authentication failed for user "admin"` | .env 的 `POSTGRES_USER` 与数据卷初始值不一致 | 改回 `agent`(数据卷是 agent 初始化的);改用户不重建卷 |
| milvus 崩溃 `Endpoint url cannot have fully qualified paths` | `MINIO_ADDRESS` 带了 `https://` | 只写 `host:port`,SSL 由 `MINIO_USE_SSL` 控制 |
| 改了 nginx 配置不生效 | 配置是卷挂载,容器不自动 reload | `docker exec our-chat-web nginx -s reload`(deploy-build.sh 已自动做) |
| uv sync 卡死(曾用于构建,现已弃用) | uv 在 Linux 容器死锁 | 已切 pip;不要改回 uv |
| docker 拉镜像极慢 | 公共加速器劣化 | 见第 5 节本机中转 |

## 7. 回滚

```bash
# 回滚 = 检出旧提交,再跑一遍更新流程(构建上下文即回滚)
git -C ~/talqora checkout <旧提交>      # 或 agent-server
# 然后重跑第 2 或第 3 节
```

> 数据库无自动回滚:alembic 迁移是前向的;如需回滚数据层,需手写 downgrade 迁移(慎重)。
