#!/usr/bin/env bash
# 方向C(合并 Lua) 单臂单轮:重启指定二进制 → 冒烟 → 计时轮 → Prometheus 快照
#
# 用法: bash perf/run-c-ab-round.sh <before|after> <roundNo> [CONNS] [RATE] [DUR] [RAMP]
#   before = /tmp/biz-before-c   (8effaed~1 构建:三段式,3 次 Redis 往返)
#   after  = /tmp/ourchat-biz    (含合并 Lua,1 次)
# 为什么不用 MSG_ALLOC_LUA=0 当"改前":该回退路径有双重限流检查缺陷,实测 4.13 次/条
# (见 归档/实验设计.md §11.2);修复后应改用同二进制开关复测。
set -u
ARM=${1:?需要 before|after}
R=${2:?需要轮次号}
CONNS=${3:-100}; RATE=${4:-10}; DUR=${5:-20}; RAMP=${6:-25}
SUB=26-11-21-合并Lua优化
ROOT=/Users/jaytu/talqora
case "$ARM" in
  before) BIN=/tmp/biz-before-c; LABEL=s16_before_r$R;;
  after)  BIN=/tmp/ourchat-biz;  LABEL=s16_after_r$R;;
  *) echo "ARM 必须是 before|after"; exit 1;;
esac

pkill -f '/tmp/ourchat-biz' 2>/dev/null
pkill -f '/tmp/biz-before-c' 2>/dev/null
sleep 2
set -a; . "$ROOT/docker/.env.debug"; set +a
export OAUTH_PRIVATE_KEY_FILE="$ROOT/keys/oauth-private-dev.pem"
unset MSG_ALLOC_LUA PG_MIN_CONNS
nohup "$BIN" > "/tmp/biz-c-$ARM-$R.log" 2>&1 &
PID=''
for i in $(seq 1 30); do
  sleep 1
  c=$(curl -s -o /dev/null -w '%{http_code}' localhost:3007/health 2>/dev/null)
  [ "$c" = "200" ] && break
done
PID=$(lsof -nP -iTCP:3007 -sTCP:LISTEN -t | head -1)
echo "[$ARM r$R] health=$c after ${i}s pid=$PID bin=$BIN md5=$(md5 -q "$BIN")"

# 启动即刻的池状态 + 二进制身份(证据,不改代码)
mkdir -p "$ROOT/docs/监测设施/测试报告/$SUB/shots"
{
  echo "# arm=$ARM round=$R bin=$BIN md5=$(md5 -q "$BIN")"
  echo "# biz_pid=$PID started=$(ps -o lstart= -p "$PID")"
  curl -s localhost:3007/metrics | grep -E '^db_pool_(max|total)'
} > "$ROOT/docs/监测设施/测试报告/$SUB/shots/arm_${ARM}_r${R}_identity.txt"

sleep 10
( cd "$ROOT/perf" && node gw-probe.mjs >/dev/null 2>&1 && echo "[$ARM r$R] gw-probe ok" || echo "[$ARM r$R] gw-probe FAIL" )

OUT_SUBDIR=$SUB bash "$ROOT/perf/run-f-pool-round.sh" "$LABEL" "$CONNS" "$RATE" "$DUR" "$RAMP" 0 0 45 2>&1 | grep -E 'pool-probe\]|done'
