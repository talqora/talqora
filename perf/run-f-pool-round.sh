#!/usr/bin/env bash
# 方向 F(读写池隔离)单轮编排:消息负载(ab-run/harness-gw) + 慢读注入与池采样(pool-probe) + Prometheus 区间快照
#
# 用法: bash perf/run-f-pool-round.sh <KEY> [CONNS] [RATE] [DURATION] [RAMP] [READ_RPS] [READ_CONC] [PROBE_DURATION]
#   KEY 既是 data/<KEY>.json(ab-run 产出)也是 data/<KEY>_pool.json(pool-probe 产出)
#   READ_RPS / READ_CONC 同时为 0 → 纯写窗口(场景 A)
#
# 纪律:压测端本身也吃 CPU(注入器是 node 进程),SOP §8.4 要求记录;
#       each 轮结束打印压测进程 CPU 供判"是否受压测机限制"。
set -u
SUB=${OUT_SUBDIR:-26-11-21-读写池隔离优化}
KEY=${1:?需要 KEY}
CONNS=${2:-100}; RATE=${3:-20}; DUR=${4:-20}; RAMP=${5:-8}
READ_RPS=${6:-0}; READ_CONC=${7:-0}; PROBE_DUR=${8:-42}
CONV=${CONV:-single_8_10}

cd "$(dirname "$0")"
export OUT_SUBDIR=$SUB

echo "[round] KEY=$KEY CONNS=$CONNS RATE=$RATE DUR=$DUR RAMP=$RAMP READ_RPS=$READ_RPS READ_CONC=$READ_CONC probe=${PROBE_DUR}s"

ROUND=$KEY DURATION=$PROBE_DUR READ_RPS=$READ_RPS READ_CONC=$READ_CONC CONV=$CONV \
  node pool-probe.mjs > /tmp/pool-probe-$KEY.log 2>&1 &
PROBE_PID=$!
sleep 1.5

OUT_SUBDIR=$SUB node ab-run.mjs gateway "$KEY" "$CONNS" "$RATE" "$DUR" "$RAMP" 2>&1 | tail -6

wait $PROBE_PID
cat /tmp/pool-probe-$KEY.log | tail -2

node prom-snapshot.mjs "$KEY"

# 压测端自身 CPU(SOP §8.4):node 进程累计 CPU 时间 / 墙钟
gw_pid=$(lsof -nP -iTCP:8090 -sTCP:LISTEN -t | head -1)
biz_pid=$(lsof -nP -iTCP:3007 -sTCP:LISTEN -t | head -1)
echo "[srv] biz(pid=$biz_pid) $(ps -o %cpu=,rss=,time= -p "$biz_pid" 2>/dev/null | tr -s ' ') | gateway(pid=$gw_pid) $(ps -o %cpu=,rss=,time= -p "$gw_pid" 2>/dev/null | tr -s ' ')"
echo "[round] done $KEY"
