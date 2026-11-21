#!/usr/bin/env python3
"""逐消息分段 trace 分析(读 DIAGTRACE_FILE 的 jsonl)。

回答三个问题:
  1. 一条消息内各段(leaf: pg:*/redis:*)的实际串行时长;
  2. 各段之间的"空隙"——即未被任何埋点覆盖的排队/调度/取连接时间;
  3. 跨消息的重叠(同时在飞的消息数),用于判断"聚合均值"是否被并发扭曲。

用法: python3 perf/diag-trace-analyze.py /tmp/trace_lua1.jsonl [label]
"""
import json
import sys
from collections import Counter, defaultdict

LEAF_PREFIX = ("pg:", "redis:")


def pct(xs, p):
    if not xs:
        return None
    s = sorted(xs)
    return s[min(len(s) - 1, int(p * len(s)))]


def load(path):
    msgs = []
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            m = json.loads(line)
            # 只收已完成的消息:Begin 后立刻入队,未完成时 e=0,会把均值拉成负数
            if m.get("ev") and m.get("e", 0) > m.get("s", 0):
                msgs.append(m)
    return msgs


def analyze(path, label):
    msgs = load(path)
    walls, leafsums, gapsums, nl = [], [], [], []
    per_name = defaultdict(list)
    grp_tot = {"PG": [], "Redis": []}
    gap_after = defaultdict(list)   # 某段结束到下一个 leaf 开始之间的空隙
    for m in msgs:
        wall = m["e"] - m["s"]
        walls.append(wall)
        ev = sorted(m["ev"], key=lambda x: x["s"])
        leaves = [e for e in ev if e["n"].startswith(LEAF_PREFIX)]
        if not leaves:
            continue
        nl.append(len(leaves))
        lsum = sum(e["e"] - e["s"] for e in leaves)
        leafsums.append(lsum)
        for e in leaves:
            per_name[e["n"]].append(e["e"] - e["s"])
        # 空隙:消息开始→第一个 leaf, leaf 之间, 最后一个 leaf→消息结束
        gaps = 0.0
        prev_end = m["s"]
        prev_name = "<start>"
        acc = {"PG": 0.0, "Redis": 0.0}
        for e in leaves:
            g0 = max(0.0, e["s"] - prev_end)
            grp = "Redis" if e["n"].startswith("redis:") else "PG"
            acc[grp] += (e["e"] - e["s"]) + g0   # 段时长 + 进入该段前的空隙(含取连接/调度)
            g = e["s"] - prev_end
            if g > 0:
                gaps += g
                gap_after[(prev_name, e["n"])].append(g)
            prev_end = e["e"]
            prev_name = e["n"]
        g = m["e"] - prev_end
        if g > 0:
            gaps += g
            gap_after[(prev_name, "<end>")].append(g)
        gapsums.append(gaps)
        grp_tot["PG"].append(acc["PG"])
        grp_tot["Redis"].append(acc["Redis"])

    # 并发度:扫描线
    iv = sorted([(m["s"], 1) for m in msgs] + [(m["e"], -1) for m in msgs])
    cur = 0
    peak = 0
    area = 0.0
    last_t = None
    for t, d in iv:
        if last_t is not None:
            area += cur * (t - last_t)
        cur += d
        peak = max(peak, cur)
        last_t = t
    span = (iv[-1][0] - iv[0][0]) / 1000.0 if iv else 0
    inflight = area / 1000.0 / span if span else 0

    print(f"\n===== {label} =====  ({len(msgs)} 条消息, 覆盖 {span:.1f}s)")
    print(f"每条消息墙钟   p50={pct(walls,0.5):.2f} p95={pct(walls,0.95):.2f} 均值={sum(walls)/len(walls):.2f} ms")
    print(f"leaf 段时长和  p50={pct(leafsums,0.5):.2f} p95={pct(leafsums,0.95):.2f} 均值={sum(leafsums)/len(leafsums):.2f} ms")
    print(f"段间空隙和     p50={pct(gapsums,0.5):.2f} p95={pct(gapsums,0.95):.2f} 均值={sum(gapsums)/len(gapsums):.2f} ms")
    print(f"leaf 段数/条   均值={sum(nl)/len(nl):.2f}  min={min(nl)} max={max(nl)}")
    print(f"覆盖度         leaf/(wall) = {100*sum(leafsums)/sum(walls):.1f}%   空隙/(wall) = {100*sum(gapsums)/sum(walls):.1f}%")
    print(f"并发          峰值在飞={peak} 条, 平均在飞={inflight:.1f} 条")
    for g in ("PG", "Redis"):
        v = grp_tot[g]
        print(f"{g:5s} 总成本     p50={pct(v,0.5):6.2f} p95={pct(v,0.95):6.2f} 均值={sum(v)/len(v):6.2f} ms  (段时长+段前空隙)")
    print(f"{'段名':22s}{'次数/条':>9s}{'p50':>9s}{'p95':>9s}{'均值':>9s}{'占比*':>8s}")
    tot = sum(sum(v) for v in per_name.values())
    for name, v in sorted(per_name.items(), key=lambda kv: -sum(kv[1])):
        print(f"{name:22s}{len(v)/len(msgs):9.2f}{pct(v,0.5):9.2f}{pct(v,0.95):9.2f}{sum(v)/len(v):9.2f}{100*sum(v)/tot:7.1f}%")
    print(f"  * 占比 = 该段总时长 / 所有 leaf 段总时长")
    print("-- 空隙分布(按 前段→后段 归类; 只列 次数/条 >= 0.5 的) --")
    print(f"{'gap 类型':40s}{'次数/条':>9s}{'p50':>8s}{'p90':>8s}{'p99':>8s}{'max':>9s}{'均值':>8s}")
    for (a, b), v in sorted(gap_after.items(), key=lambda kv: -sum(kv[1])):
        if len(v) / len(msgs) < 0.5:
            continue
        print(f"{a+' → '+b:40s}{len(v)/len(msgs):9.2f}{pct(v,0.5):8.2f}{pct(v,0.9):8.2f}{pct(v,0.99):8.2f}{max(v):9.2f}{sum(v)/len(v):8.2f}")
    # 主导空隙的直方图(1 ms 分桶, 用于判断"是否 goroutine 被调度走")
    top = max(gap_after.items(), key=lambda kv: sum(kv[1]))
    v = top[1]
    bins = [0] * 12
    for x in v:
        bins[min(11, int(x))] += 1
    print(f"-- 主导空隙 {top[0][0]} → {top[0][1]} 的分布(n={len(v)}) --")
    for i, c in enumerate(bins):
        label = f"{i}-{i+1}ms" if i < 11 else ">=11ms"
        print(f"  {label:>9s} {'#' * max(1, int(40 * c / len(v))):40s} {100*c/len(v):5.1f}%")
    gm = sorted(gapsums)
    print(f"-- 每条消息的空隙总和: p50={pct(gm,0.5):.2f} p90={pct(gm,0.9):.2f} p99={pct(gm,0.99):.2f} max={gm[-1]:.2f} ms --")
    return {
        "label": label, "n": len(msgs),
        "wall_p50": round(pct(walls, 0.5), 2), "wall_mean": round(sum(walls) / len(walls), 2),
        "leaf_p50": round(pct(leafsums, 0.5), 2), "leaf_mean": round(sum(leafsums) / len(leafsums), 2),
        "gap_p50": round(pct(gapsums, 0.5), 2), "gap_mean": round(sum(gapsums) / len(gapsums), 2),
        "leaf_per_msg": round(sum(nl) / len(nl), 2),
        "inflight_avg": round(inflight, 1), "inflight_peak": peak,
        "pg_p50": round(pct(grp_tot["PG"], 0.5), 2), "pg_mean": round(sum(grp_tot["PG"]) / len(grp_tot["PG"]), 2),
        "redis_p50": round(pct(grp_tot["Redis"], 0.5), 2), "redis_mean": round(sum(grp_tot["Redis"]) / len(grp_tot["Redis"]), 2),
        "names": {k: round(sum(v) / len(v), 2) for k, v in per_name.items()},
        "counts": {k: round(len(v) / len(msgs), 2) for k, v in per_name.items()},
    }


if __name__ == "__main__":
    out = []
    for p in sys.argv[1:]:
        out.append(analyze(p, p.split("/")[-1]))
    if len(out) == 2:
        a, b = out
        print("\n===== 两臂对照(均值, ms) =====")
        print(f"{'段':22s}{a['label']:>22s}{b['label']:>22s}{'差值':>10s}")
        names = sorted(set(a["names"]) | set(b["names"]))
        for n in names:
            va, vb = a["names"].get(n), b["names"].get(n)
            d = None if (va is None or vb is None) else vb - va
            print(f"{n:22s}{(va if va is not None else 0):22.2f}{(vb if vb is not None else 0):22.2f}{(d if d is not None else float('nan')):10.2f}")
        print(f"{'leaf 段数/条':22s}{a['leaf_per_msg']:22.2f}{b['leaf_per_msg']:22.2f}{b['leaf_per_msg']-a['leaf_per_msg']:10.2f}")
        print(f"{'墙钟均值':22s}{a['wall_mean']:22.2f}{b['wall_mean']:22.2f}{b['wall_mean']-a['wall_mean']:10.2f}")
        print(f"{'空隙均值':22s}{a['gap_mean']:22.2f}{b['gap_mean']:22.2f}{b['gap_mean']-a['gap_mean']:10.2f}")
        print(f"{'PG 总成本(p50)':22s}{a['pg_p50']:22.2f}{b['pg_p50']:22.2f}{b['pg_p50']-a['pg_p50']:10.2f}")
        print(f"{'Redis 总成本(p50)':22s}{a['redis_p50']:22.2f}{b['redis_p50']:22.2f}{b['redis_p50']-a['redis_p50']:10.2f}")
    json.dump(out, open("/tmp/trace_summary.json", "w"), ensure_ascii=False, indent=1)
