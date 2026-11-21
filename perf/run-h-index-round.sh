#!/usr/bin/env bash
# 方向 H(索引瘦身)单轮编排:消息负载 + 池/消息指标采样 + PG 插入计数增量 + Prometheus 区间快照
#
# 与 run-f-pool-round.sh 的差别:本项不注入读,但要额外记录
#   - pg_stat_user_tables 的 n_tup_ins 增量(直接证明"落库了多少行")
#   - 该轮开始时的 messages 索引清单(证明臂的索引数)
#
# 用法: bash perf/run-h-index-round.sh <KEY> [CONNS] [RATE] [DURATION] [RAMP]
set -u
SUB=${OUT_SUBDIR:-26-11-21-索引瘦身优化}
KEY=${1:?需要 KEY}
CONNS=${2:-100}; RATE=${3:-45}; DUR=${4:-20}; RAMP=${5:-8}; PROBE_DUR=${6:-45}
PG="docker exec our-chat-postgres psql -U postgres -d our_chat -tAc"

cd "$(dirname "$0")"
export OUT_SUBDIR=$SUB

tup_ins() { $PG "select coalesce(sum(n_tup_ins),0) from pg_stat_user_tables where relname like 'messages_%';" | tr -d ' '; }
idx_list() { $PG "select string_agg(indexname, ',' order by indexname) from pg_indexes where tablename='messages';" | tr -d ' '; }
# WAL 字节数:每条 INSERT 都要给每个索引写 WAL 页,索引越多 → 每行 WAL 越多。
# 这是"索引维护成本"的机械证据,不受延迟排队干扰。
wal() { $PG "select pg_current_wal_lsn();" | tr -d ' '; }
# checkpoint 计数:本机 max_wal_size=1GB、checkpoint_timeout=5min,4500 msg/s 下 20s 就产 ~400MB WAL,
# checkpoint 会在轮内发生,导致 full-page write 放大 —— 这是 WAL/行 波动的主因,必须逐轮记录。
ckpt() { $PG "select checkpoints_timed + checkpoints_req from pg_stat_bgwriter;"; }

BEFORE=$(tup_ins)
LSN0=$(wal)
CK0=$(ckpt)
IDX=$(idx_list)
echo "[round] KEY=$KEY CONNS=$CONNS RATE=$RATE DUR=$DUR RAMP=$RAMP 索引=$IDX n_tup_ins(before)=$BEFORE"

ROUND=$KEY DURATION=$PROBE_DUR READ_RPS=0 READ_CONC=0 \
  node pool-probe.mjs > /tmp/pool-probe-$KEY.log 2>&1 &
PROBE_PID=$!
sleep 1.5

OUT_SUBDIR=$SUB node ab-run.mjs gateway "$KEY" "$CONNS" "$RATE" "$DUR" "$RAMP" 2>&1 | tail -5

wait $PROBE_PID
AFTER=$(tup_ins)
LSN1=$(wal)
CK1=$(ckpt)
WALBYTES=$($PG "select pg_wal_lsn_diff('$LSN1','$LSN0')::bigint;" | tr -d ' ')
biz_pid=$(lsof -nP -iTCP:3007 -sTCP:LISTEN -t | head -1)
ROWS=$((AFTER-BEFORE)); [ "$ROWS" -le 0 ] && ROWS=1
echo "[round] n_tup_ins: $BEFORE -> $AFTER (Δ=$((AFTER-BEFORE))) WAL=${WALBYTES}B ($((WALBYTES/ROWS))B/行) | ckpt=$((CK1-CK0)) | biz(pid=$biz_pid) $(ps -o %cpu=,rss=,time= -p "$biz_pid" 2>/dev/null | tr -s ' ')"

node prom-snapshot.mjs "$KEY"

# 落盘本轮 PG 侧证据
python3 - "$SUB" "$KEY" "$BEFORE" "$AFTER" "$IDX" "$WALBYTES" "$LSN0" "$LSN1" "$((CK1-CK0))" <<'PY'
import json, sys, datetime
from pathlib import Path
sub, key, before, after, idx, walbytes, lsn0, lsn1, ckpt = sys.argv[1:10]
out = Path(__file__).resolve().parent.parent / 'docs' / '监测设施' / '测试报告' / sub / 'data'
out.mkdir(parents=True, exist_ok=True)
doc = {
    'key': key,
    'capturedAt': datetime.datetime.now().isoformat(timespec='seconds'),
    'indexesOnMessagesParent': [s for s in idx.split(',') if s],
    'indexCount': len([s for s in idx.split(',') if s]),
    'nTupInsBefore': int(before),
    'nTupInsAfter': int(after),
    'nTupInsDelta': int(after) - int(before),
    'walBytes': int(walbytes),
    'walBytesPerRow': round(int(walbytes) / max(1, int(after) - int(before)), 1),
    'walLsnBefore': lsn0,
    'walLsnAfter': lsn1,
    'checkpointsInRound': int(ckpt),
}
(out / f'{key}_pgtup.json').write_text(json.dumps(doc, ensure_ascii=False, indent=1))
print(f"[round] pgtup -> {key}_pgtup.json 索引数={doc['indexCount']} Δtup_ins={doc['nTupInsDelta']} WAL/行={doc['walBytesPerRow']}B")
PY
echo "[round] done $KEY"
