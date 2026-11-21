#!/usr/bin/env python3
"""方向 F(读写池隔离)归档数据汇总。

从 data/<key>.json(ab-run/harness 统计)与 data/<key>_pool.json(池采样)算出:
  - 每轮 RTT 分位 / 发送 ack / 错误分类
  - 稳态窗内的池占用峰值、取连接等待增量与「每次取连接平均等待」
  - 注入侧成功率与延迟分位
把每轮的稳态窗定义为:server_message_in_total 速率 >= 峰值 50% 的首/末采样点,
再按 SOP §7.2 丢弃前 10s。

用法: python3 perf/pool-analyze.py <归档目录绝对路径> [key 前缀...]
"""
import json
import re
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

PROM = "http://localhost:9090"


def load(p):
    return json.loads(Path(p).read_text())


def prom(query, ts):
    """在指定时间戳做即时查询(秒)。"""
    url = f"{PROM}/api/v1/query?" + urllib.parse.urlencode({"query": query, "time": str(int(ts))})
    try:
        j = json.loads(urllib.request.urlopen(url, timeout=10).read())
        v = j["data"]["result"][0]["value"][1]
        return None if v == "NaN" else float(v)
    except Exception:
        return None


def steady_quantiles(ts_end, win=25):
    """稳态窗(以 ts_end 结尾的 win 秒)内 gateway_uplink / server_message 的分位(服务端口径)。"""
    q = {}
    for name, metric in (("uplink", "gateway_uplink_duration_seconds_bucket"),
                         ("server", "server_message_duration_seconds_bucket"),
                         ("read", 'http_request_duration_seconds_bucket{route="/user/messages"}'),
                         ("dbmsg", 'db_query_duration_seconds_bucket{model="messages"}')):
        for p in (0.5, 0.95, 0.99):
            expr = f"histogram_quantile({p}, sum(increase({metric}[{win}s])) by (le))"
            v = prom(expr, ts_end)
            q[f"{name}_p{int(p*100)}"] = None if v is None else round(v * 1000, 1)
    q["uplink_rps"] = round(prom("sum(increase(gateway_uplink_total[%ds]))" % win, ts_end) / win, 1) if prom("sum(increase(gateway_uplink_total[%ds]))" % win, ts_end) else None
    q["msg_in_rps"] = round(prom("sum(increase(server_message_in_total[%ds]))" % win, ts_end) / win, 1) if prom("sum(increase(server_message_in_total[%ds]))" % win, ts_end) else None
    return q


def steady_window(series):
    """返回 (i0, i1):message_in 速率 >= 峰值 50% 的连续区间,再跳过前 10s。"""
    pts = [(s["dtMs"], (s.get("scalars") or {}).get("server_message_in_total")) for s in series]
    pts = [(t, v) for t, v in pts if v is not None]
    if len(pts) < 4:
        return None
    rates = []
    for a, b in zip(pts, pts[1:]):
        dt = (b[0] - a[0]) / 1000
        rates.append((b[0], (b[1] - a[1]) / dt if dt > 0 else 0))
    peak = max(r for _, r in rates) or 1
    hot = [t for t, r in rates if r >= peak * 0.5]
    if not hot:
        return None
    t0, t1 = hot[0], hot[-1]
    t0_after = t0 + 10_000  # SOP §7.2 丢弃前 10s
    return (t0_after if t0_after < t1 else t0, t1, peak)


def pick(series, t, fn):
    """取离 t 最近(时间前缀)的采样。"""
    best = None
    for s in series:
        if s["dtMs"] <= t:
            best = s
    return fn(best) if best else None


def analyze(root, keys):
    root = Path(root)
    rows = []
    for key in keys:
        hf = root / "data" / f"{key}.json"
        # 池采样文件与轮次文件同 base:<key>_gateway_rN.json ↔ <key>_pool_rN.json
        m = re.match(r"^(?P<base>.+)_gateway(?P<suf>_r\d+)?$", key)
        pf = root / "data" / (f"{m['base']}_pool{m['suf'] or ''}.json" if m else f"{key}_pool.json")
        if not hf.exists():
            print(f"!! 缺 {hf}")
            continue
        h = load(hf)
        p = load(pf) if pf.exists() else None
        row = {"key": key, "params": h["params"], "harness": h["harness"], "resource": h["resource"]}
        if p:
            w = steady_window(p["series"])
            row["read"] = p["readInject"]
            if w:
                t0, t1, peak = w
                g = lambda s, path: (s or {}).get("pool", {}).get(path, {})
                def val(s, metric, pool):
                    return (g(s, metric) or {}).get(pool)
                wA = val(pick(p["series"], t1, lambda s: s), "db_pool_acquire_wait_seconds_total", "write")
                wB = val(pick(p["series"], t0, lambda s: s), "db_pool_acquire_wait_seconds_total", "write")
                cA = val(pick(p["series"], t1, lambda s: s), "db_pool_acquire_count_total", "write")
                cB = val(pick(p["series"], t0, lambda s: s), "db_pool_acquire_count_total", "write")
                rA = val(pick(p["series"], t1, lambda s: s), "db_pool_acquire_wait_seconds_total", "read")
                rB = val(pick(p["series"], t0, lambda s: s), "db_pool_acquire_wait_seconds_total", "read")
                rcA = val(pick(p["series"], t1, lambda s: s), "db_pool_acquire_count_total", "read")
                rcB = val(pick(p["series"], t0, lambda s: s), "db_pool_acquire_count_total", "read")
                def peak_of(metric, pool):
                    vs = [ (s.get("pool") or {}).get(metric, {}).get(pool) for s in p["series"] if t0 <= s["dtMs"] <= t1]
                    vs = [v for v in vs if v is not None]
                    return max(vs) if vs else None
                pg = [s.get("pgConns") for s in p["series"] if t0 <= s["dtMs"] <= t1 and s.get("pgConns")]
                row["steady"] = {
                    "msgRatePeak": round(peak, 1),
                    "winSec": round((t1 - t0) / 1000, 1),
                    "writeAcquiredPeak": peak_of("db_pool_acquired", "write"),
                    "readAcquiredPeak": peak_of("db_pool_acquired", "read"),
                    "pgConnsPeak": max(pg) if pg else None,
                    "writeWaitDeltaSec": round((wA or 0) - (wB or 0), 3),
                    "writeAcquireDelta": (cA or 0) - (cB or 0),
                    "writeAvgWaitMs": round(1000 * ((wA or 0) - (wB or 0)) / max(1, (cA or 0) - (cB or 0)), 3),
                    "readWaitDeltaSec": round((rA or 0) - (rB or 0), 3),
                    "readAcquireDelta": (rcA or 0) - (rcB or 0),
                    # 对照臂没有独立读池(也就没有 pool="read" 序列),不能记成 0,记 None
                    "readAvgWaitMs": (round(1000 * ((rA or 0) - (rB or 0)) / max(1, (rcA or 0) - (rcB or 0)), 3)
                                      if rA is not None and (rcA or 0) > (rcB or 0) else None),
                }
                # 服务端口径的稳态窗分位(排除 harness 统计里的建仓/爬坡瞬时),
                # 锚点取稳态窗末尾的绝对时间戳,窗口 25s(消息稳态段只有 ~20s)
                ts_end = (h["startedAt"] + t1) / 1000
                row["steadyServer"] = steady_quantiles(ts_end, 25)
        rows.append(row)
    return rows


def main():
    root = sys.argv[1]
    keys = sys.argv[2:]
    if not keys:
        # 排除池采样文件(<key>_pool.json / <key>_pool_rN.json)与本脚本自身的产物
        keys = sorted(p.name[:-5] for p in Path(root, "data").glob("*_gateway_r*.json"))
    rows = analyze(root, keys)
    print("| key | n | p50 | p95 | p99 | p999 | max | sent/ack | err | wAcq峰 | rAcq峰 | pgConn峰 | wAvgWait(ms) | rAvgWait(ms) | read rps | read p99 | 服务端uplink p50/p95/p99 |")
    print("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|")
    for r in rows:
        h = r["harness"]; rt = h.get("rttMs") or {}
        s = r.get("steady") or {}
        rd = r.get("read") or {}
        rl = rd.get("latencyMs") or {}
        sv = r.get("steadyServer") or {}
        print(f"| {r['key']} | {rt.get('n')} | {rt.get('p50')} | {rt.get('p95')} | {rt.get('p99')} | {rt.get('p999')} | "
              f"{rt.get('max')} | {h['sent']}/{h['ack']} | {h.get('errors')} | {s.get('writeAcquiredPeak')} | "
              f"{s.get('readAcquiredPeak')} | {s.get('pgConnsPeak')} | {s.get('writeAvgWaitMs')} | {s.get('readAvgWaitMs')} | "
              f"{rd.get('rps')} | {rl.get('p99')} | {sv.get('uplink_p50')}/{sv.get('uplink_p95')}/{sv.get('uplink_p99')} | {sv.get('read_p50')}/{sv.get('read_p99')} |")
    out = Path(root, "data", "_pool_analysis.json")
    out.write_text(json.dumps(rows, ensure_ascii=False, indent=1))
    print(f"\n明细已写 {out}")


if __name__ == "__main__":
    main()
