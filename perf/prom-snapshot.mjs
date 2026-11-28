#!/usr/bin/env node
// Prometheus 区间快照(无 image-renderer 时的 Grafana 截图替代,见 SOP §5)
// 读取 data/<KEY>.json 的 startedAt/endedAt,对该轮时间窗做 query_range,
// 落 shots/<KEY>_panels.json(time+value 序列),覆盖 SOP §5 必截面板行。
//
// 用法:OUT_SUBDIR=<日期-主题> node perf/prom-snapshot.mjs <KEY>
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dir = dirname(fileURLToPath(import.meta.url));
const OUT_SUBDIR = process.env.OUT_SUBDIR;
const KEY = process.argv[2];
if (!OUT_SUBDIR || !KEY) {
  console.error('用法: OUT_SUBDIR=<日期-主题> node perf/prom-snapshot.mjs <KEY>');
  process.exit(1);
}
const ROOT = join(__dir, '..', 'docs', '监测设施', '测试报告', OUT_SUBDIR);
const PROM = process.env.PROM || 'http://localhost:9090';
const dataPath = join(ROOT, 'data', `${KEY}.json`);
if (!existsSync(dataPath)) {
  console.error(`缺少 ${dataPath}`);
  process.exit(1);
}
const run = JSON.parse(readFileSync(dataPath, 'utf8'));
const start = Math.floor(run.startedAt / 1000) - 30;
const end = Math.floor(run.endedAt / 1000) + 10;
const step = 5;

// 面板行 → 查询(SOP §5:连接面 / 上行链路 / 下行双通道 / Go 运行时 / 本项另加 DB 面)
const PANELS = {
  '连接面': {
    gateway_connections: 'gateway_connections{job="our-chat-gateway"}',
    server_ws_connections: 'server_ws_connections{job="our-chat-biz"}',
    gateway_handshakes_ok: 'rate(gateway_handshakes_total{result="ok"}[1m])',
    gateway_evicted: 'rate(gateway_evicted_total[1m])',
  },
  '上行链路': {
    uplink_ok_rps: 'rate(gateway_uplink_total{result="ok"}[1m])',
    uplink_upstream_error_rps: 'rate(gateway_uplink_total{result="upstream_error"}[1m])',
    uplink_p99_ms: '1000 * histogram_quantile(0.99, sum(rate(gateway_uplink_duration_seconds_bucket[1m])) by (le))',
    message_in_rps: 'rate(server_message_in_total{job="our-chat-biz"}[1m])',
    message_out_ok_rps: 'rate(server_message_out_total{job="our-chat-biz",result="ok"}[1m])',
    server_message_p99_ms: '1000 * histogram_quantile(0.99, sum(rate(server_message_duration_seconds_bucket[1m])) by (le))',
  },
  '下行双通道': {
    downlink_direct_rps: 'rate(server_downlink_direct_total{job="our-chat-biz"}[1m])',
    downlink_fallback_rps: 'rate(server_downlink_fallback_total{job="our-chat-biz"}[1m])',
    gateway_downlink_delivered_rps: 'rate(gateway_downlink_total{result="delivered"}[1m])',
    gateway_downlink_dropped_rps: 'rate(gateway_downlink_total{result="dropped"}[1m])',
  },
  'Go运行时': {
    goroutines_gateway: 'go_goroutines{job="our-chat-gateway"}',
    goroutines_biz: 'go_goroutines{job="our-chat-biz"}',
    gc_total_gateway: 'go_gc_duration_seconds_sum{job="our-chat-gateway"}',
  },
  'DB面': {
    pool_max_write: 'db_pool_max{pool="write"}',
    pool_max_read: 'db_pool_max{pool="read"}',
    pool_acquired_write: 'db_pool_acquired{pool="write"}',
    pool_acquired_read: 'db_pool_acquired{pool="read"}',
    pool_wait_rps_write: 'rate(db_pool_acquire_wait_seconds_total{pool="write"}[1m])',
    pool_wait_rps_read: 'rate(db_pool_acquire_wait_seconds_total{pool="read"}[1m])',
    pool_acquire_count_rps_write: 'rate(db_pool_acquire_count_total{pool="write"}[1m])',
    pool_acquire_count_rps_read: 'rate(db_pool_acquire_count_total{pool="read"}[1m])',
    db_messages_p99_ms: '1000 * histogram_quantile(0.99, sum(rate(db_query_duration_seconds_bucket{model="messages"}[1m])) by (le))',
    db_messages_rps: 'rate(db_query_duration_seconds_count{model="messages"}[1m])',
  },
};

async function range(query) {
  try {
    const url = `${PROM}/api/v1/query_range?` + new URLSearchParams({ query, start: String(start), end: String(end), step: String(step) });
    const r = await fetch(url);
    const j = await r.json();
    if (j.status !== 'success') return { error: j.error ?? 'query failed', series: [] };
    return {
      series: (j.data.result || []).map((s) => ({
        metric: s.metric,
        points: s.values.map(([t, v]) => [Number(t), v === 'NaN' ? null : Number(v)]),
      })),
    };
  } catch (e) {
    return { error: String(e), series: [] };
  }
}

async function main() {
  const out = { key: KEY, window: { start, end, step }, generatedAt: Date.now(), panels: {} };
  for (const [row, queries] of Object.entries(PANELS)) {
    out.panels[row] = {};
    for (const [name, q] of Object.entries(queries)) {
      const r = await range(q);
      out.panels[row][name] = { query: q, ...r };
    }
  }
  const dir = join(ROOT, 'shots');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${KEY}_panels.json`);
  writeFileSync(path, JSON.stringify(out, null, 1));
  const filled = Object.values(out.panels).flatMap((r) => Object.values(r)).filter((v) => v.series.length).length;
  const total = Object.values(out.panels).flatMap((r) => Object.values(r)).length;
  console.log(`[prom-snapshot] ${KEY} 窗口 ${start}..${end} 有数据 ${filled}/${total} 条查询 → ${path}`);
}
main().catch((e) => { console.error('[prom-snapshot] 失败:', e); process.exit(1); });
