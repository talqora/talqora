#!/usr/bin/env node
// 连接池隔离专项探针(方向 F):慢读注入 + 池指标采样。
//
// 为什么需要它:ab-run.mjs 只采样 harness 与 gateway/biz 的 RSS/goroutine,
// 不采 db_pool_* 与 pg_stat_activity,而"池隔离是否生效"的唯一直接证据就是
// db_pool_acquired{pool=read|write} 与 db_pool_acquire_wait_seconds_total 的增量。
//
// 两个注入模式(互斥,READ_RPS>0 优先):
//   READ_RPS=100   开环定频(按 1000/RATE 定时发,不等上一条返回)—— SOP §3 开环口径
//   READ_CONC=40   固定并发(常驻 N 个 in-flight 请求,形成稳定占用),用于把池真正占满
//
// 输出:docs/监测设施/测试报告/<OUT_SUBDIR>/data/<ROUND>_pool.json
//   含:注入侧延迟分位/状态码、1s 间隔的池与消息计数序列、pg_stat_activity 采样
//
// 用法:
//   OUT_SUBDIR=<日期-主题> ROUND=s12_pool_iso_r1 DURATION=40 READ_RPS=100 \
//     CONV=single_8_10 node perf/pool-probe.mjs
import { writeFileSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dir = dirname(fileURLToPath(import.meta.url));
const OUT_SUBDIR = process.env.OUT_SUBDIR;
const ROUND = process.env.ROUND;
if (!OUT_SUBDIR || !ROUND) {
  console.error('错误:必须显式设置 OUT_SUBDIR 与 ROUND,避免污染历史归档');
  process.exit(1);
}
const OUT_DIR = join(__dir, '..', 'docs', '监测设施', '测试报告', OUT_SUBDIR, 'data');

const BASE = process.env.BASE || 'http://localhost:3007';
const DURATION = parseInt(process.env.DURATION || '40', 10); // 总采样墙钟秒数(含注入)
const WARMUP = parseFloat(process.env.WARMUP || '3'); // 前 N 秒不注入(等 harness 登录/爬坡)
const TAIL = parseFloat(process.env.TAIL || '3'); // 结束前 N 秒停注入(对齐 SOP §7.2 收尾)
const READ_RPS = parseFloat(process.env.READ_RPS || '0');
const READ_CONC = parseInt(process.env.READ_CONC || '0', 10);
const CONV = process.env.CONV || 'single_8_10';
// 慢读注入默认取单页上限 200 条(all=1 逃生门已下线,见 biz/internal/api/chat_routes.go)。
const READ_PATH = process.env.READ_PATH || `/user/messages?conversationId=${CONV}&limit=200`;
const PASSWORD = process.env.BENCH_PASSWORD || 'bench_pw_123456';
const PG_CONTAINER = process.env.PG_CONTAINER || 'our-chat-postgres';
const PG_DB = process.env.PG_DB || 'our_chat';

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
function summarize(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return {
    count: s.length,
    p50: percentile(s, 50), p95: percentile(s, 95), p99: percentile(s, 99),
    min: s.length ? s[0] : null, max: s.length ? s[s.length - 1] : null,
  };
}
const round3 = (n) => (n == null ? null : Math.round(n * 1000) / 1000);

async function login() {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'bench_user_0', password: PASSWORD }),
  });
  const j = await r.json();
  if (!j?.success) throw new Error(`登录失败:${j?.message ?? r.status}`);
  return j.data.token;
}

// 直接解析 /metrics 文本(只取需要的行,避免拉全量 histogram).
const WANT = {
  db_pool_acquired: /^db_pool_acquired\{pool="(\w+)"\}\s+(\S+)/,
  db_pool_idle: /^db_pool_idle\{pool="(\w+)"\}\s+(\S+)/,
  db_pool_total: /^db_pool_total\{pool="(\w+)"\}\s+(\S+)/,
  db_pool_max: /^db_pool_max\{pool="(\w+)"\}\s+(\S+)/,
  db_pool_acquire_wait_seconds_total: /^db_pool_acquire_wait_seconds_total\{pool="(\w+)"\}\s+(\S+)/,
  db_pool_acquire_count_total: /^db_pool_acquire_count_total\{pool="(\w+)"\}\s+(\S+)/,
};
const SCALARS = [
  'server_message_in_total', 'server_message_out_total',
  'server_downlink_direct_total', 'server_downlink_fallback_total',
  'server_conversation_rate_limited_total',
  'go_goroutines', 'process_resident_memory_bytes',
  'db_query_duration_seconds_count', 'db_query_duration_seconds_sum',
];

async function scrapeBiz() {
  const res = await fetch(`${BASE}/metrics`);
  const text = await res.text();
  const out = { pool: {}, scalars: {} };
  for (const line of text.split('\n')) {
    for (const [k, re] of Object.entries(WANT)) {
      const m = line.match(re);
      if (m) {
        out.pool[k] = out.pool[k] || {};
        out.pool[k][m[1]] = Number(m[2]);
        continue;
      }
    }
    // db_query_duration_seconds{model="messages",operation="query"} 只取 messages 分线 + 总量
    if (line.startsWith('db_query_duration_seconds_count{model="messages"')) {
      out.scalars.dbq_messages_count = Number(line.split(' ').pop());
    } else if (line.startsWith('db_query_duration_seconds_sum{model="messages"')) {
      out.scalars.dbq_messages_sum = Number(line.split(' ').pop());
    }
    for (const s of SCALARS) {
      if (line.startsWith(s + ' ')) out.scalars[s] = Number(line.slice(s.length + 1));
    }
  }
  return out;
}

function pgConns() {
  try {
    const q = `select count(*) from pg_stat_activity where datname='${PG_DB}'`;
    const v = execSync(`docker exec ${PG_CONTAINER} psql -U postgres -d ${PG_DB} -tAc "${q}"`, { encoding: 'utf8' }).trim();
    return Number(v);
  } catch { return null; }
}

async function main() {
  const token = await login();
  const auth = { Authorization: `Bearer ${token}` };
  const startedAt = Date.now();
  const endAt = startedAt + DURATION * 1000;

  const readLat = [];
  const statuses = new Map();
  let readSent = 0;
  let readOk = 0;
  let readErr = 0;
  let injecting = false;
  let bytesTotal = 0;

  async function oneRead() {
    readSent++;
    const t0 = Date.now();
    try {
      const res = await fetch(`${BASE}${READ_PATH}`, { headers: auth });
      const body = await res.text();
      const dt = Date.now() - t0;
      readLat.push(dt);
      bytesTotal += body.length;
      statuses.set(res.status, (statuses.get(res.status) || 0) + 1);
      if (res.status === 200) readOk++; else readErr++;
    } catch {
      readLat.push(Date.now() - t0);
      readErr++;
      statuses.set('error', (statuses.get('error') || 0) + 1);
    }
  }

  // ---- 注入器 ----
  let rpsTimer = null;
  const concWorkers = [];
  const injectStart = startedAt + WARMUP * 1000;
  const injectEnd = endAt - TAIL * 1000;

  const beginInject = () => {
    if (injecting || Date.now() >= injectEnd) return;
    injecting = true;
    if (READ_RPS > 0) {
      const period = 1000 / READ_RPS;
      rpsTimer = setInterval(() => {
        if (Date.now() >= injectEnd) return;
        oneRead(); // 开环:不 await
      }, period);
    } else if (READ_CONC > 0) {
      for (let i = 0; i < READ_CONC; i++) {
        concWorkers.push((async () => {
          while (Date.now() < injectEnd) await oneRead();
        })());
      }
    }
  };
  const stopTimer = setTimeout(beginInject, WARMUP * 1000);
  const endTimer = setTimeout(() => {
    if (rpsTimer) clearInterval(rpsTimer);
    injecting = false;
  }, injectEnd - startedAt);

  // ---- 采样器(1s 一次 biz /metrics;pg_stat_activity 每 2s) ----
  const series = [];
  let tick = 0;
  const sampler = setInterval(async () => {
    tick++;
    const t = Date.now();
    let snap = null;
    try { snap = await scrapeBiz(); } catch { /* 采不到就记 null */ }
    const pg = tick % 2 === 0 ? pgConns() : (series.length ? series[series.length - 1].pgConns : null);
    series.push({
      t,
      dtMs: t - startedAt,
      pool: snap?.pool ?? null,
      scalars: snap?.scalars ?? null,
      pgConns: pg,
      injecting,
    });
  }, 1000);

  // 立即采一帧基线(避免首点缺失)
  try {
    const snap = await scrapeBiz();
    series.push({ t: Date.now(), dtMs: Date.now() - startedAt, pool: snap.pool, scalars: snap.scalars, pgConns: pgConns(), injecting: false });
  } catch { /* ignore */ }

  // ---- 等待窗口结束 ----
  await new Promise((r) => setTimeout(r, Math.max(0, endAt - Date.now())));
  clearTimeout(stopTimer); clearTimeout(endTimer); clearInterval(sampler);
  if (rpsTimer) clearInterval(rpsTimer);
  injecting = false;
  await Promise.allSettled(concWorkers);
  const endedAt = Date.now();

  const sorted = summarize(readLat);
  // 压测端自身开销(SOP §8.4):注入器是本机的 node 进程,若它跑满一个核,
  // 消息侧 RTT 里就混入压测机调度延迟,该轮只能用于相对比较。
  const cpu = process.cpuUsage();
  const wallSec = (endedAt - startedAt) / 1000;
  const cpuSec = (cpu.user + cpu.system) / 1e6;
  const result = {
    label: ROUND,
    kind: 'pool_probe',
    params: { DURATION, WARMUP, TAIL, READ_RPS, READ_CONC, CONV, READ_PATH, BASE },
    startedAt, endedAt, windowSec: Math.round((endedAt - startedAt) / 1000),
    readInject: {
      mode: READ_RPS > 0 ? 'open-loop-rps' : (READ_CONC > 0 ? `closed-loop-conc-${READ_CONC}` : 'none'),
      sent: readSent, ok: readOk, err: readErr,
      rps: round3(readSent / ((endedAt - startedAt) / 1000)),
      statuses: Object.fromEntries(statuses),
      bytesTotal, avgBytes: readSent ? Math.round(bytesTotal / readSent) : null,
      latencyMs: { p50: sorted.p50, p95: sorted.p95, p99: sorted.p99, min: sorted.min, max: sorted.max, n: sorted.count },
    },
    probeSelfCpu: {
      wallSec: Math.round(wallSec),
      cpuSec: Math.round(cpuSec * 100) / 100,
      coresUsed: Math.round((cpuSec / Math.max(1, wallSec)) * 100) / 100,
    },
    series,
  };
  mkdirSync(OUT_DIR, { recursive: true });
  const path = join(OUT_DIR, `${ROUND}_pool.json`);
  writeFileSync(path, JSON.stringify(result, null, 2));
  console.log(`[pool-probe] ${ROUND} 注入=${result.readInject.mode} sent=${readSent} ok=${readOk} err=${readErr} rps=${result.readInject.rps} ` +
    `p50=${sorted.p50}ms p99=${sorted.p99}ms 采样点=${series.length} 探针CPU=${result.probeSelfCpu.coresUsed}核`);
  console.log(`[pool-probe] 已写 ${path}`);
}

main().catch((e) => { console.error('[pool-probe] 失败:', e); process.exit(1); });
