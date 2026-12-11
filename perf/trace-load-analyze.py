#!/usr/bin/env python3
"""从 Tempo 抽样分析压测期间的消息 trace。

用途：压测结束后，按时间窗查 `gateway.message.send`，统计 trace 完整率、
缺失 span、错误数，以及各阶段耗时分布。它不依赖客户端日志里的 trace_id，
所以不会因为 harness 没落 trace_id 而无法分析。

用法：
  python3 perf/trace-load-analyze.py \
    --start 1796970000 --end 1796970300 --limit 300 \
    --out docs/监测设施/测试报告/26-12-11-trace压测/data/trace_sample.json

时间参数是 Unix 秒；--start/--end 取压测 data JSON 的 startedAt/endedAt/1000。
"""
from __future__ import annotations

import argparse
import base64
import json
import math
import sys
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from statistics import median
from concurrent.futures import ThreadPoolExecutor, as_completed

def hex_trace_id(value: str) -> str:
    """Tempo span 里的 traceId 是 base64；报告/URL 用 hex。"""
    try:
        return base64.b64decode(value).hex()
    except Exception:
        return value


DEFAULT_QUERY = '{ resource.service.name = "our-chat-gateway" && name = "gateway.message.send" }'

# 一条正常单聊消息 trace 应当出现的核心 span。
# 其中 idempotency.check / downlink.send 会因命中去重、fallback 等路径略有差异，
# 因此完整率只以 CORE_REQUIRED 为准，其余作为“可选 span”单独统计。
CORE_REQUIRED = [
    "gateway.message.send",
    "gateway.message.forward",
    "biz.uplink",
    "biz.members",
    "biz.persist_message",
    "db.pool.acquire",
    "db.query",
    "biz.fanout",
    "gateway.downlink",
    "gateway.message.ack",
]
OPTIONAL = [
    "biz.alloc_seq",
    "biz.idempotency.check",
    "biz.idempotency.mark",
    "biz.downlink.fanout",
    "biz.downlink.send",
    "gateway.downlink.write",
]


def percentile(xs: list[float], p: float) -> float | None:
    if not xs:
        return None
    s = sorted(xs)
    idx = min(len(s) - 1, max(0, int(round(p * (len(s) - 1)))))
    return round(s[idx], 3)


def summarize(xs: list[float]) -> dict:
    if not xs:
        return {"n": 0, "p50": None, "p95": None, "p99": None, "min": None, "max": None}
    return {
        "n": len(xs),
        "p50": percentile(xs, 0.50),
        "p95": percentile(xs, 0.95),
        "p99": percentile(xs, 0.99),
        "min": round(min(xs), 3),
        "max": round(max(xs), 3),
    }


def get_json(url: str, timeout: int = 20) -> dict:
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as response:
        return json.loads(response.read().decode())


def fetch_trace(base: str, trace_id: str) -> tuple[str, dict | None, str | None]:
    try:
        return trace_id, get_json(f"{base.rstrip('/')}/api/traces/{trace_id}"), None
    except Exception as exc:  # noqa: BLE001 - CLI 需要把单个 trace 失败计为样本失败
        return trace_id, None, str(exc)


def parse_spans(trace: dict) -> list[dict]:
    spans: list[dict] = []
    for batch in trace.get("batches", []):
        resource = {
            item.get("key"): (item.get("value") or {}).get("stringValue")
            for item in (batch.get("resource") or {}).get("attributes", [])
        }
        service = resource.get("service.name")
        for scope in batch.get("scopeSpans", []):
            for span in scope.get("spans", []):
                start = int(span.get("startTimeUnixNano", "0"))
                end = int(span.get("endTimeUnixNano", "0"))
                spans.append(
                    {
                        "trace_id": span.get("traceId"),
                        "span_id": span.get("spanId"),
                        "parent_id": span.get("parentSpanId"),
                        "name": span.get("name"),
                        "service": service,
                        "start_ns": start,
                        "end_ns": end,
                        "duration_ms": (end - start) / 1e6 if end > start else 0.0,
                        "status": (span.get("status") or {}).get("code"),
                        "links": len(span.get("links") or []),
                    }
                )
    return spans


def analyze_trace(trace: dict) -> dict:
    spans = parse_spans(trace)
    names = {s["name"] for s in spans}
    missing = [n for n in CORE_REQUIRED if n not in names]
    optional_present = [n for n in OPTIONAL if n in names]
    errors = [s["name"] for s in spans if s["status"] == "STATUS_CODE_ERROR"]

    # self time：本 span 时长减去直接子 span 时长。
    # 这是业务链路归因的关键：否则 biz.uplink 会把 persist/db/redis 重复算进去。
    children: dict[str, float] = defaultdict(float)
    for span in spans:
        parent = span.get("parent_id")
        if parent:
            children[parent] += span["duration_ms"]
    self_by_name: dict[str, float] = {}
    for span in spans:
        self_ms = max(0.0, span["duration_ms"] - children.get(span["span_id"], 0.0))
        # 同一 span 名可能因重试出现多次；归因时累加，保持“这条 trace 的总成本”。
        self_by_name[span["name"]] = self_by_name.get(span["name"], 0.0) + self_ms
        span["self_ms"] = self_ms

    root = next((s for s in spans if s["name"] == "gateway.message.send"), None)
    biz = next((s for s in spans if s["name"] == "biz.uplink"), None)
    return {
        "span_count": len(spans),
        "complete": not missing,
        "missing": missing,
        "optional_present": optional_present,
        "errors": errors,
        "root_ms": root["duration_ms"] if root else None,
        "biz_uplink_ms": biz["duration_ms"] if biz else None,
        "root_minus_biz_ms": (root["duration_ms"] - biz["duration_ms"]) if root and biz else None,
        "self_ms": {name: round(value, 3) for name, value in self_by_name.items()},
        "spans": [
            {
                "trace_id": s.get("trace_id"),
                "name": s["name"],
                "service": s["service"],
                "duration_ms": round(s["duration_ms"], 3),
                "self_ms": round(s["self_ms"], 3),
                "status": s["status"],
                "parent_id": s["parent_id"],
            }
            for s in sorted(spans, key=lambda x: x["start_ns"])
        ],
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--tempo", default="http://localhost:3200")
    parser.add_argument("--query", default=DEFAULT_QUERY)
    parser.add_argument("--start", type=float, required=True)
    parser.add_argument("--end", type=float, required=True)
    parser.add_argument("--limit", type=int, default=300)
    parser.add_argument("--slices", type=int, default=1, help="把时间窗切成 N 段分别搜索，减少只取到窗口尾部样本的偏差")
    parser.add_argument("--out", required=True)
    parser.add_argument("--workers", type=int, default=8)
    args = parser.parse_args()

    slices = max(1, args.slices)
    per_slice = max(1, math.ceil(args.limit / slices))
    trace_ids: list[str] = []
    seen: set[str] = set()
    search_windows = []
    for i in range(slices):
        lo = args.start + (args.end - args.start) * i / slices
        hi = args.start + (args.end - args.start) * (i + 1) / slices
        params = urllib.parse.urlencode(
            {"q": args.query, "start": int(lo), "end": int(hi), "limit": per_slice}
        )
        search = get_json(f"{args.tempo.rstrip('/')}/api/search?{params}")
        items = search.get("traces", [])
        search_windows.append({"start": int(lo), "end": int(hi), "returned": len(items)})
        for item in items:
            tid = item.get("traceID") or item.get("traceId")
            if tid and tid not in seen:
                seen.add(tid)
                trace_ids.append(tid)
                if len(trace_ids) >= args.limit:
                    break
        if len(trace_ids) >= args.limit:
            break

    parsed = []
    failures = {}
    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futures = [pool.submit(fetch_trace, args.tempo, tid) for tid in trace_ids]
        for future in as_completed(futures):
            tid, trace, error = future.result()
            if trace is None:
                failures[tid] = error or "unknown"
            else:
                parsed.append(analyze_trace(trace))

    stage_ms: dict[str, list[float]] = defaultdict(list)
    stage_self_ms: dict[str, list[float]] = defaultdict(list)
    trace_self: list[dict] = []
    complete = 0
    with_errors = 0
    incomplete_ids: list[str] = []
    missing_counts: Counter[str] = Counter()
    optional_counts: Counter[str] = Counter()
    root_ms, biz_ms, gap_ms, span_counts = [], [], [], []
    for item in parsed:
        span_counts.append(item["span_count"])
        if item["complete"]:
            complete += 1
        else:
            # 保留 ID 以便回查：是 Tempo 抓取不完整，还是服务端确实只发了根 span。
            tid = next((x for x in trace_ids if x not in incomplete_ids), None)
            # 不能可靠映射：用 trace 里任意 span 的 trace_id；analyze_trace 返回了 spans，但未存 trace_id。
            # 这里只记录数量，详细 ID 由下面的 sample 通过 raw 查询补。
            if len(incomplete_ids) < 20:
                # trace_id 在 spans 的 trace_id 字段中（第一个 span）
                spans = item.get("spans") or []
                if spans:
                    incomplete_ids.append(hex_trace_id(spans[0].get("trace_id", "")))
        if item["errors"]:
            with_errors += 1
        for name in item["missing"]:
            missing_counts[name] += 1
        for name in item["optional_present"]:
            optional_counts[name] += 1
        if item["root_ms"] is not None:
            root_ms.append(item["root_ms"])
        if item["biz_uplink_ms"] is not None:
            biz_ms.append(item["biz_uplink_ms"])
        if item["root_minus_biz_ms"] is not None:
            gap_ms.append(item["root_minus_biz_ms"])
        for span in item["spans"]:
            stage_ms[span["name"]].append(span["duration_ms"])
        for name, value in item["self_ms"].items():
            stage_self_ms[name].append(value)
        trace_self.append({"root_ms": item["root_ms"] or 0.0, "self_ms": item["self_ms"]})

    total = len(parsed)
    complete_parsed = [item for item in parsed if item["complete"]]
    analyzed = len(complete_parsed)
    # 业务阶段统计只使用完整 trace；不完整 trace 只进入数据质量统计。
    root_ms = [item["root_ms"] for item in complete_parsed if item["root_ms"] is not None]
    biz_ms = [item["biz_uplink_ms"] for item in complete_parsed if item["biz_uplink_ms"] is not None]
    gap_ms = [item["root_minus_biz_ms"] for item in complete_parsed if item["root_minus_biz_ms"] is not None]
    stage_ms = defaultdict(list)
    stage_self_ms = defaultdict(list)
    trace_self = []
    for item in complete_parsed:
        for span in item["spans"]:
            stage_ms[span["name"]].append(span["duration_ms"])
        for name, value in item["self_ms"].items():
            stage_self_ms[name].append(value)
        trace_self.append({"root_ms": item["root_ms"] or 0.0, "self_ms": item["self_ms"]})
    root_p50 = percentile(root_ms, 0.50)
    root_p95 = percentile(root_ms, 0.95)
    fast = [t for t in trace_self if root_p50 is not None and t["root_ms"] <= root_p50]
    slow = [t for t in trace_self if root_p95 is not None and t["root_ms"] >= root_p95]

    def stage_median(group: list[dict], name: str) -> float:
        vals = [t["self_ms"].get(name, 0.0) for t in group]
        return round(median(vals), 3) if vals else 0.0

    slow_fast = []
    for name in sorted(stage_self_ms):
        f = stage_median(fast, name)
        s = stage_median(slow, name)
        slow_fast.append({"stage": name, "fast_median_ms": f, "slow_median_ms": s, "delta_ms": round(s - f, 3)})
    slow_fast.sort(key=lambda x: x["delta_ms"], reverse=True)

    # 根延迟构成：fast 组各段 self time / root（中位数），用于回答“平时花在哪”。
    share = []
    if fast:
        for name in sorted(stage_self_ms):
            vals = []
            for t in fast:
                if t["root_ms"] > 0:
                    vals.append(t["self_ms"].get(name, 0.0) / t["root_ms"])
            if vals:
                share.append({"stage": name, "median_share_of_root": round(median(vals), 4)})
        share.sort(key=lambda x: x["median_share_of_root"], reverse=True)

    result = {
        "window": {"start": args.start, "end": args.end, "query": args.query, "slices": slices},
        "tempo_traces_returned": len(trace_ids),
        "search_windows": search_windows,
        "fetched": total,
        "analyzed_complete": analyzed,
        "fetch_failures": failures,
        "trace_complete_rate": round(complete / total, 4) if total else None,
        "trace_error_rate": round(with_errors / total, 4) if total else None,
        "missing_counts": dict(missing_counts.most_common()),
        "incomplete_trace_ids": incomplete_ids,
        "optional_span_counts": dict(optional_counts.most_common()),
        "span_count": summarize([float(x) for x in span_counts]),
        "root_ms": summarize(root_ms),
        "biz_uplink_ms": summarize(biz_ms),
        "root_minus_biz_ms": summarize(gap_ms),
        "stage_ms": {name: summarize(vals) for name, vals in sorted(stage_ms.items())},
        "stage_self_ms": {name: summarize(vals) for name, vals in sorted(stage_self_ms.items())},
        "stage_share_of_root_fast": share,
        "slow_fast": slow_fast,
        "slow_fast_basis": {
            "fast": f"root <= p50 ({root_p50} ms)",
            "slow": f"root >= p95 ({root_p95} ms)",
            "fast_n": len(fast), "slow_n": len(slow),
        },
        "sample_trace_ids": trace_ids[:10],
        "note": "stage_self_ms 已扣除直接子 span；stage_ms 是包含时间，仅用于对照。p99 需要至少 1000 个样本；limit < 1000 时 stage p99 仅作参考。",
    }
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(result, fh, ensure_ascii=False, indent=2)
    print(json.dumps({k: result[k] for k in (
        "tempo_traces_returned", "fetched", "trace_complete_rate",
        "trace_error_rate", "missing_counts", "root_ms",
        "stage_share_of_root_fast", "slow_fast",
    )}, ensure_ascii=False, indent=2))
    print(f"[trace-analyze] 已写 {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
