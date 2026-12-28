#!/usr/bin/env python3
"""汇总一轮压测的 harness 结果与 Prometheus 窗口指标。

用法:
  python3 perf/suite-analyze.py <报告目录（含 data/）> [key ...]

输出:
  - 标准输出 Markdown 表
  - <报告目录>/data/_suite_metrics.json（逐 key 明细）
"""
from __future__ import annotations

import json
import math
import os
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

PROM = os.environ.get("PROM", "http://localhost:9090")


def prom(expr: str, t: float):
    url = f"{PROM}/api/v1/query?" + urllib.parse.urlencode({"query": expr, "time": f"{t:.3f}"})
    try:
        with urllib.request.urlopen(url, timeout=10) as r:
            j = json.load(r)
        if j.get("status") != "success":
            return None
        res = j["data"]["result"]
        if not res:
            return None
        vals = [x["value"][1] for x in res]
        if len(vals) == 1:
            v = vals[0]
            return None if v in ("NaN", "+Inf", "-Inf") else float(v)
        return sum(float(v) for v in vals if v not in ("NaN", "+Inf", "-Inf"))
    except Exception:
        return None


def r1(v, nd=2):
    return None if v is None else round(v, nd)


def pct(metric: str, p: float, win: int, t: float, extra: str = ""):
    expr = f"histogram_quantile({p}, sum(increase({metric}_bucket{extra}[{win}s])) by (le))"
    v = prom(expr, t)
    return None if v is None else round(v * 1000, 2)


def inc(expr: str, win: int, t: float, divisor: float | None = None):
    v = prom(f"sum(increase({expr}[{win}s]))", t)
    if v is None:
        return None
    return v / (divisor if divisor else 1)


def analyze_key(root: Path, key: str):
    p = root / "data" / f"{key}.json"
    d = json.loads(p.read_text())
    h = d.get("harness") or {}
    res = d.get("resource") or {}
    st = d["startedAt"] / 1000.0
    ed = d["endedAt"] / 1000.0
    dur = max(1, round(ed - st))
    win = max(5, min(30, dur - 5))
    t = ed

    def rate(expr):
        return inc(expr, win, t, win)

    errs = h.get("errors") or {}
    err_total = sum(v for v in errs.values() if isinstance(v, (int, float)))
    sent = h.get("sent") or 0
    ack = h.get("ack") or 0
    # Prometheus window aggregates
    m = {
        "key": key,
        "params": d.get("params"),
        "harness": {
            "sent": sent,
            "ack": ack,
            "retriesSent": h.get("retriesSent"),
            "errorsTotal": err_total,
            "errorRate": round(err_total / sent, 6) if sent else None,
            "errors": errs,
            "rttMs": h.get("rttMs"),
            "connectMs": h.get("connectMs"),
            "connected": h.get("connectedCount"),
            "attempted": h.get("attempted"),
            "rps": round(sent / d["params"]["DURATION"], 1) if d.get("params", {}).get("DURATION") else None,
        },
        "resource": res,
        "prom": {
            "winSec": win,
            "msgInRps": r1(rate("server_message_in_total")),
            "msgOutOkRps": r1(rate('server_message_out_total{result="ok"}')),
            "msgOutErrRps": r1(rate('server_message_out_total{result="error"}')),
            "rejectedRps": r1(rate("server_message_rejected_total")),
            "rateLimitedRps": r1(rate("server_conversation_rate_limited_total")),
            "uplinkOkRps": r1(rate('gateway_uplink_total{result="ok"}')),
            "uplinkRejectedRps": r1(rate('gateway_uplink_total{result="rejected_biz"}')),
            "uplinkErrRps": r1(rate('gateway_uplink_total{result="upstream_error"}')),
            "uplinkP50": pct("gateway_uplink_duration_seconds", 0.50, win, t),
            "uplinkP95": pct("gateway_uplink_duration_seconds", 0.95, win, t),
            "uplinkP99": pct("gateway_uplink_duration_seconds", 0.99, win, t),
            "serverMsgP50": pct("server_message_duration_seconds", 0.50, win, t),
            "serverMsgP95": pct("server_message_duration_seconds", 0.95, win, t),
            "serverMsgP99": pct("server_message_duration_seconds", 0.99, win, t),
            "downlinkDeliveredRps": r1(rate('gateway_downlink_total{result="delivered"}')),
            "downlinkDroppedRps": r1(rate('gateway_downlink_total{result="dropped"}')),
            "downlinkEvictedRps": r1(rate('gateway_downlink_total{result="evicted"}')),
            "directRps": r1(rate("server_downlink_direct_total")),
            "fallbackRps": r1(rate("server_downlink_fallback_total")),
            "missFailedRps": r1(rate("server_downlink_miss_failed_total")),
            "dbP95": pct("db_query_duration_seconds", 0.95, win, t),
            "dbP99": pct("db_query_duration_seconds", 0.99, win, t),
            "dbAcqP95": pct("db_pool_acquire_duration_seconds", 0.95, win, t, '{pool="write"}'),
            "dbAcqAvgWaitMs": (
                round(1000 * (prom(f'sum(increase(db_pool_acquire_wait_seconds_total{{pool="write"}}[{win}s]))', t) or 0)
                      / max(1e-9, (prom(f'sum(increase(db_pool_acquire_count_total{{pool="write"}}[{win}s]))', t) or 0)), 3)
                if (prom(f'sum(increase(db_pool_acquire_count_total{{pool="write"}}[{win}s]))', t) or 0) > 0 else None
            ),
            "dbPoolWriteMax": prom(f'max_over_time(db_pool_acquired{{pool="write"}}[{win}s])', t),
            "dbPoolWriteIdleMin": prom(f'min_over_time(db_pool_idle{{pool="write"}}[{win}s])', t),
            "redisP99": pct("redis_cmd_duration_seconds", 0.99, win, t),
            "redisErrRps": r1(rate("redis_errors_total")),
            "msgInCount": inc("server_message_in_total", win, t),
            "dbMsgPerMsgMs": None,
            "redisPerMsgMs": None,
            "presenceRegOk": r1(rate('gateway_presence_operations_total{op="register",result="ok"}')),
            "presenceRegErr": r1(rate('gateway_presence_operations_total{op="register",result="error"}')),
            "presenceRefOk": r1(rate('gateway_presence_operations_total{op="refresh",result="ok"}')),
            "presenceRefErr": r1(rate('gateway_presence_operations_total{op="refresh",result="error"}')),
            "presenceRemoveOk": r1(rate('gateway_presence_operations_total{op="remove",result="ok"}')),
            "presenceRemoveErr": r1(rate('gateway_presence_operations_total{op="remove",result="error"}')),
            "presenceP95": pct("gateway_presence_duration_seconds", 0.95, win, t),
            "gwRedisTimeoutsDelta": (
                (prom(f'max_over_time(gateway_redis_pool_timeouts[{win}s])', t) or 0)
                - (prom(f'min_over_time(gateway_redis_pool_timeouts[{win}s])', t) or 0)
            ),
            "gwRedisPoolMax": prom(f'max_over_time(gateway_redis_pool_conns{{state="total"}}[{win}s])', t),
            "collectorAccepted": inc("otelcol_receiver_accepted_spans", win, t),
            "collectorRefused": inc("otelcol_receiver_refused_spans", win, t),
            "processorDropped": inc("otelcol_processor_dropped_spans", win, t),
            "exporterSendFailed": inc("otelcol_exporter_send_failed_spans", win, t),
            "gatewayConnMax": prom(f'max_over_time(gateway_connections[{win}s])', t),
            "httpP95": pct("http_request_duration_seconds", 0.95, win, t),
        },
    }
    msg_n = m["prom"].get("msgInCount") or 0
    if msg_n > 0:
        dsum = inc('db_query_duration_seconds_sum{model="messages"}', win, t)
        rsum = inc("redis_cmd_duration_seconds_sum", win, t)
        m["prom"]["dbMsgPerMsgMs"] = r1(dsum / msg_n * 1000, 2) if dsum is not None else None
        m["prom"]["redisPerMsgMs"] = r1(rsum / msg_n * 1000, 2) if rsum is not None else None
    return m


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    root = Path(sys.argv[1])
    keys = sys.argv[2:]
    if not keys:
        keys = sorted(p.stem for p in (root / "data").glob("*.json") if not p.name.startswith("_") and "_pool" not in p.name)
    rows = []
    for k in keys:
        if not (root / "data" / f"{k}.json").exists():
            print(f"!! 缺 {root}/data/{k}.json")
            continue
        try:
            raw = json.loads((root / "data" / f"{k}.json").read_text())
            if "startedAt" not in raw or "harness" not in raw:
                continue  # 专项/连接扫描等非标准 JSON 由其它脚本分析
            rows.append(analyze_key(root, k))
        except Exception as e:
            print(f"!! {k} 分析失败: {e}")
    (root / "data").mkdir(parents=True, exist_ok=True)
    out = root / "data" / "_suite_metrics.json"
    out.write_text(json.dumps(rows, ensure_ascii=False, indent=1))
    print(f"\n明细已写 {out}\n")
    print("| key | conns×rate | sent/ack | err | p50/p95/p99 | prom uplink p95/p99 | db p95/p99 | db acq p95/avg | redis p99 | presence ok/err | collector refused |")
    print("|---|---|---|---|---|---|---|---|---|---|---|")
    for r in rows:
        h, p = r["harness"], r["prom"]
        pr = r.get("params") or {}
        rt = h.get("rttMs") or {}
        lat = f"{rt.get('p50')}/{rt.get('p95')}/{rt.get('p99')}"
        print(f"| {r['key']} | {pr.get('CONNS')}×{pr.get('RATE')} | {h['sent']}/{h['ack']} | {h['errorsTotal']} | {lat} | "
              f"{p['uplinkP95']}/{p['uplinkP99']} | {p['dbP95']}/{p['dbP99']} | {p['dbAcqP95']}/{p['dbAcqAvgWaitMs']} | "
              f"{p['redisP99']} | {p['presenceRegOk']}/{p['presenceRegErr']} | {p['collectorRefused']} |")


if __name__ == "__main__":
    main()
