#!/usr/bin/env node
// S8 连接维度极限扫描(SOP V3 §6「阶段 2 后置:极限测试」的连接扫描实现)。
//
// 与 harness-gw.mjs 的区别:
//   · 只压"连接维持",不发 message.send(RATE=0 语义),避免把连接容量与消息吞吐混在一起;
//   · 一次登录/签发 token,连接跨级累积保持(10k→20k→…),不因每级重登而丢掉已建立的连接;
//   · 显式绑定本地端口(1024-65535 内自增,跳过服务占用端口),绕开 macOS 临时端口上限
//     (默认 49152-65535,仅 16384 个;不显式绑定时同机压测最多只能测到 ~16k 连接);
//   · 每级 ramp 后 hold ≥60s,按 SOP 判据采样(连接数/成功率/goroutine/RSS/CPU/压测端饱和)。
//
// token 说明:连接维护只依赖 gateway 的 HS256 验签(claim {id,username}),不经过 bcrypt 登录。
// 登录是独立的一次性脉冲维度(本环境实测 ~84 rps,见 26-11-15 报告),不应成为连接容量的瓶颈。
//
// 用法:
//   OUT_SUBDIR=26-12-06-最大并发容量 \
//   LEVELS=10000,20000,30000,40000,50000 CONNECT_RATE=300 HOLD_MS=60000 \
//   node s8-conn-scan.mjs
//
// 输出:
//   docs/监测设施/测试报告/<OUT_SUBDIR>/data/s8_conns_gateway.json
//   docs/监测设施/测试报告/<OUT_SUBDIR>/data/s8_conns_table.csv(逐级追加,崩溃也保留)
import WebSocket from 'ws';
import crypto from 'node:crypto';
import { execSync, spawn } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dir = dirname(fileURLToPath(import.meta.url));
const OUT_SUBDIR = process.env.OUT_SUBDIR;
if (!OUT_SUBDIR) {
  console.error('错误:必须显式设置 OUT_SUBDIR=<日期-主题>,避免污染历史归档');
  process.exit(1);
}
const OUT_DIR = join(__dir, '..', 'docs', '监测设施', '测试报告', OUT_SUBDIR, 'data');

const GW = process.env.GW || 'ws://127.0.0.1:8090/ws';
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const NCPU = parseInt(process.env.NCPU || '18', 10);
const LEVELS = (process.env.LEVELS || '10000,20000,30000,40000')
  .split(',').map((x) => parseInt(x, 10)).filter((x) => Number.isFinite(x) && x > 0)
  .sort((a, b) => a - b);
const CONNECT_RATE = parseInt(process.env.CONNECT_RATE || '300', 10); // 每秒新增连接数
const HOLD_MS = parseInt(process.env.HOLD_MS || '60000', 10);         // 每级稳态观察窗(SOP 要求 ≥60s)
const WARMUP_MS = parseInt(process.env.WARMUP_MS || '10000', 10);     // 丢弃前 10s(Prometheus 5s 抓取 + 建连余波)
const SAMPLE_MS = parseInt(process.env.SAMPLE_MS || '2000', 10);
const CONNECT_TIMEOUT_MS = parseInt(process.env.CONNECT_TIMEOUT_MS || '15000', 10);
const HEARTBEAT_MS = parseInt(process.env.HEARTBEAT_INTERVAL_MS || '25000', 10);
const LOCAL_ADDR = process.env.LOCAL_ADDR || '127.0.0.1';
const LOCAL_PORT_START = parseInt(process.env.LOCAL_PORT_START || '2000', 10);
const LOCAL_PORT_END = parseInt(process.env.LOCAL_PORT_END || '65000', 10);
const UID_BASE = parseInt(process.env.UID_BASE || '9000000', 10);
const DEVICE_TAG = process.env.DEVICE_TAG || `s8-${Date.now().toString(36)}`;

const STOP_CONN_OK = parseFloat(process.env.STOP_CONN_OK || '0.95');
const STOP_DROP_RATIO = parseFloat(process.env.STOP_DROP_RATIO || '0.95');
const STOP_CPU_PCT = parseFloat(process.env.STOP_CPU_PCT || '85');
const STOP_BENCH_CORES = parseFloat(process.env.STOP_BENCH_CORES || '0.7');
const STOP_BENCH_RSS_MB = parseInt(process.env.STOP_BENCH_RSS_MB || '8192', 10);

const PROM = process.env.PROM || 'http://localhost:9090';
const BIZ_PORT = parseInt(process.env.BIZ_PORT || '3007', 10);
const GW_PORT = parseInt(process.env.GW_PORT || '8090', 10);

// PID 只在启动时解析一次:高连接数下 lsof 扫描全部 socket 会变慢甚至失败,
// 每 2s 调一次会污染采样(实测 20k 连接时 lsof 已返回空,CPU/RSS 变成 null)。
const pids = {
  biz: process.env.BIZ_PID || null,
  gw: process.env.GW_PID || null,
};
function readPidFile(path) {
  try { return readFileSync(path, 'utf8').trim() || null; } catch { return null; }
}
function resolvePids() {
  pids.biz = pids.biz || pidOnPort(BIZ_PORT) || readPidFile(process.env.BIZ_PID_FILE || '/tmp/ourchat-biz.pid');
  pids.gw = pids.gw || pidOnPort(GW_PORT) || readPidFile(process.env.GW_PID_FILE || '/tmp/ourchat-gateway.pid');
}

// ---------------- 工具 ----------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64url = (s) => Buffer.from(s).toString('base64url');
function mintToken(uid) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    id: uid,
    username: `conn_${uid}`,
    exp: Math.floor(Date.now() / 1000) + 7 * 86400,
  }));
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}
function pidOnPort(port) {
  try {
    return execSync(`lsof -nP -iTCP:${port} -sTCP:LISTEN -t`, { encoding: 'utf8' }).trim().split('\n')[0] || null;
  } catch { return null; }
}
function parsePsTime(t) {
  if (!t) return null;
  const p = t.trim().split(':').map(Number);
  if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
  if (p.length === 2) return p[0] * 60 + p[1];
  return Number.isFinite(p[0]) ? p[0] : null;
}

// Node 进程持有 2 万 socket 后,execSync('ps') 会失败(实测 20k 连接时 RSS/CPU 全变 null)。
// 改由独立轻量 shell 每 2s 采样写文件,Node 只读文件——采样进程 fd 少,不受压测端影响。
const PS_FILE = `/tmp/s8-conns-ps-${process.pid}.log`;
let psHelper = null;
function startPsHelper() {
  writeFileSync(PS_FILE, '');
  const cmd = [
    `while true; do`,
    `  echo "$(ps -o rss= -p ${pids.biz} 2>/dev/null) $(ps -o time= -p ${pids.biz} 2>/dev/null) $(ps -o rss= -p ${pids.gw} 2>/dev/null) $(ps -o time= -p ${pids.gw} 2>/dev/null)" >> ${PS_FILE};`,
    `  sleep 2;`,
    `done`,
  ].join(' ');
  psHelper = spawn('sh', ['-c', cmd], { detached: true, stdio: 'ignore' });
  psHelper.unref();
}
function readPsSample() {
  try {
    const lines = readFileSync(PS_FILE, 'utf8').trim().split('\n').filter(Boolean);
    if (!lines.length) return null;
    const [bRss, bTime, gRss, gTime] = lines[lines.length - 1].trim().split(/\s+/);
    const bKb = Number(bRss);
    const gKb = Number(gRss);
    return {
      bizRssMB: bKb ? +(bKb / 1024).toFixed(1) : null,
      bizCpuSecPs: parsePsTime(bTime),
      gatewayRssMB: gKb ? +(gKb / 1024).toFixed(1) : null,
      gatewayCpuSec: parsePsTime(gTime),
    };
  } catch { return null; }
}
function stopPsHelper() {
  if (psHelper) {
    try { process.kill(-psHelper.pid, 'SIGTERM'); } catch { /* ignore */ }
    psHelper = null;
  }
}
async function promInstant(query) {
  try {
    const r = await fetch(`${PROM}/api/v1/query?` + new URLSearchParams({ query }));
    const j = await r.json();
    const v = j?.data?.result?.[0]?.value?.[1];
    return v == null ? null : Number(v);
  } catch { return null; }
}
function percentile(sorted, p) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}
function summarize(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return {
    n: s.length,
    p50: percentile(s, 50), p95: percentile(s, 95), p99: percentile(s, 99),
    min: s.length ? s[0] : null, max: s.length ? s[s.length - 1] : null,
  };
}
const fmt = (x) => (Number.isFinite(x) ? +x.toFixed(1) : null);

// ---------------- 连接池状态 ----------------
const open = new Set();        // 已成功 open 的 socket
let attemptedTotal = 0;
let okTotal = 0;
let failedTotal = 0;
let droppedAfterOpen = 0;
let hbTimer = null;
// 全局单调连接号:每条连接只 +1。旧实现用 attemptedTotal + levelAttempted 双重相加,
// 会在级别之间产生重复 userId/deviceId → 网关 NewConn 按"同设备踢旧连接"关掉上一级连接。
let nextConnId = 0;

// 显式本地端口分配:同机压测时临时端口只有 16k,不够测到网关配额(50k)。
// 从 LOCAL_PORT_START 顺序取,跳过本机服务监听端口;bind EADDRINUSE 时换下一个。
const RESERVED_PORTS = new Set([
  3001, 3007, 3008, 3009, 3010, 3101, 3102, 4566, 5173, 5432, 6061, 6379,
  7880, 7881, 7882, 8090, 8091, 9000, 9090, 11434,
]);
// 随机起点:上一轮压测关闭的连接会在本地端口上留下 TIME_WAIT,
// 从固定 2000 起跑会一头撞进上一轮的端口块(实测导致 100% bind 失败)。
let portCursor = LOCAL_PORT_START + Math.floor(Math.random() * Math.max(1, LOCAL_PORT_END - LOCAL_PORT_START));
function allocPort() {
  for (let i = 0; i <= LOCAL_PORT_END - LOCAL_PORT_START; i++) {
    const p = portCursor;
    portCursor = portCursor >= LOCAL_PORT_END ? LOCAL_PORT_START : portCursor + 1;
    if (!RESERVED_PORTS.has(p)) return p;
  }
  return null;
}
function skipPorts(n) {
  portCursor += n;
  while (portCursor > LOCAL_PORT_END) portCursor = LOCAL_PORT_START + (portCursor - LOCAL_PORT_END - 1);
}

function connectOne(uid, seq, attempt = 0) {
  return new Promise((resolve) => {
    const localPort = allocPort();
    if (!localPort) {
      resolve({ ok: false, ms: null, why: 'no_local_port' });
      return;
    }
    const url = `${GW}?deviceId=${encodeURIComponent(`${DEVICE_TAG}-${seq}`)}&token=${encodeURIComponent(mintToken(uid))}`;
    const t0 = Date.now();
    let settled = false;
    let why = 'unknown';
    let ws;
    try {
      ws = new WebSocket(url, {
        localAddress: LOCAL_ADDR,
        localPort,
        handshakeTimeout: CONNECT_TIMEOUT_MS,
        perMessageDeflate: false,
      });
    } catch (e) {
      resolve({ ok: false, ms: null, why: `construct:${e.message}` });
      return;
    }
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!ok) {
        try { ws.close(); } catch { /* ignore */ }
        resolve({ ok: false, ms: null, why });
      } else {
        open.add(ws);
        resolve({ ok: true, ms: Date.now() - t0, why: '' });
      }
    };
    const timer = setTimeout(() => { why = 'timeout'; done(false); }, CONNECT_TIMEOUT_MS);
    ws.on('open', () => done(true));
    ws.on('unexpected-response', (_q, r) => { why = `http_${r.statusCode}`; done(false); });
    ws.on('error', (e) => { why = e.message || 'error'; });
    ws.on('close', () => { if (!settled) { why = why === 'unknown' ? 'close' : why; done(false); } });
  }).then((r) => {
    // 本地端口冲突:跳过一段端口再试(不算真正的握手失败)
    if (!r.ok && /EADDRINUSE|EACCES/.test(r.why || '') && attempt < 8) {
      skipPorts(997);
      return connectOne(uid, seq, attempt + 1);
    }
    return r;
  });
}

// 单条全局心跳,避免 5 万条连接各建一个 timer。
// HEARTBEAT_INTERVAL_MS=0 → 关闭应用层心跳,仅靠服务端 24s 协议 ping(pong 续读截止)保活,
// 用于把"连接维持"与"presence 续约写"两个成本分开测量。
function startHeartbeat() {
  if (HEARTBEAT_MS <= 0) {
    console.log('[s8-conns] HEARTBEAT_INTERVAL_MS<=0:关闭应用层心跳(仅协议 ping/pong 保活)');
    return;
  }
  hbTimer = setInterval(() => {
    const frame = JSON.stringify({ type: 'heartbeat' });
    for (const ws of open) {
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.send(frame); } catch { /* ignore */ }
      }
    }
  }, HEARTBEAT_MS);
}

// ---------------- 采样 ----------------
async function takeSample(prev) {
  const [gwConn, gor, bizPromCpu] = await Promise.all([
    promInstant('gateway_connections'),
    promInstant('go_goroutines{job="our-chat-gateway"}'),
    promInstant('process_cpu_seconds_total{job="our-chat-biz"}'),
  ]);
  const now = process.hrtime.bigint();
  const wallMs = prev ? Number(now - prev.t) / 1e6 : 0;
  const cpu = process.cpuUsage(prev?.cpu);
  const benchCores = prev && wallMs > 0 ? (cpu.user + cpu.system) / 1000 / wallMs : 0;

  // ps 采样由独立 shell 进程写文件(见 startPsHelper),这里只读最近一行。
  const ps = readPsSample();
  const atMs = Date.now();

  return {
    t: now,
    cpu: process.cpuUsage(),
    at: atMs,
    gatewayConn: gwConn,
    goroutines: gor,
    bizRssMB: ps?.bizRssMB ?? null,
    gatewayRssMB: ps?.gatewayRssMB ?? null,
    bizCpuSec: bizPromCpu,
    bizCpuSecPs: ps?.bizCpuSecPs ?? null,
    gatewayCpuSec: ps?.gatewayCpuSec ?? null,
    benchCores: +benchCores.toFixed(3),
    benchRssMB: +(process.memoryUsage().rss / 1048576).toFixed(1),
    open: open.size,
    bizPid: pids.biz,
    gwPid: pids.gw,
  };
}

// ---------------- 主流程 ----------------
async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  resolvePids();
  if (!pids.biz || !pids.gw) {
    console.error(`错误:无法解析被压进程 PID(biz=${pids.biz}, gw=${pids.gw});用 BIZ_PID/GW_PID 显式指定`);
    process.exit(1);
  }
  const csv = join(OUT_DIR, 's8_conns_table.csv');
  writeFileSync(csv,
    'level,target,heldBefore,attempted,ok,fail,successRate,connectP50,connectP95,connectP99,heldAfter,' +
    'gatewayConnEnd,gatewayConnMin,goroutinesMax,bizRssMB,gatewayRssMB,bizCpuCores,gatewayCpuCores,srvCpuPct,' +
    'benchCpuCores,benchRssMB,droppedAfterOpen,triggers\n');

  console.log(`[s8-conns] GW=${GW} LEVELS=${LEVELS.join(',')} RATE=${CONNECT_RATE}/s HOLD=${HOLD_MS}ms ` +
    `LOCAL=${LOCAL_ADDR}:${LOCAL_PORT_START}-${LOCAL_PORT_END} NCPU=${NCPU}`);
  console.log(`[s8-conns] gateway 配额=${await promInstant('gateway_connections') === null ? '?' : '见 /metrics'} ` +
    `(GATEWAY_MAX_CONNS 以进程 env 为准)`);

  startHeartbeat();
  startPsHelper();
  const startedAt = Date.now();
  const levels = [];
  let stopReason = null;
  let levelNo = 0;

  for (const target of LEVELS) {
    levelNo++;
    const heldBefore = open.size;
    if (target <= heldBefore) {
      console.log(`[s8-conns] 跳过级别 ${target}(当前已持有 ${heldBefore})`);
      continue;
    }
    const toOpen = target - heldBefore;
    const t0 = Date.now();
    console.log(`\n[s8-conns] ── 级别 ${levelNo}: ${heldBefore} → ${target}(+${toOpen})──`);

    // ramp:每 100ms 一批,批大小 = CONNECT_RATE/10,避免 backlog(128)被瞬时洪峰打爆
    const batchSize = Math.max(1, Math.round(CONNECT_RATE / 10));
    let levelAttempted = 0;
    let levelOk = 0;
    let levelFail = 0;
    const levelTimes = [];
    const failReasons = new Map();
    while (levelAttempted < toOpen) {
      const batchStart = Date.now();
      const n = Math.min(batchSize, toOpen - levelAttempted);
      const batch = [];
      for (let i = 0; i < n; i++) {
        const seq = nextConnId++;
        batch.push(connectOne(UID_BASE + seq, seq));
      }
      const res = await Promise.all(batch);
      levelAttempted += n;
      for (const r of res) {
        if (r.ok) { levelOk++; levelTimes.push(r.ms); } else {
          levelFail++;
          const why = (r.why || 'unknown').replace(/\s+/g, ' ').slice(0, 80);
          failReasons.set(why, (failReasons.get(why) || 0) + 1);
        }
      }
      attemptedTotal += n;
      okTotal += res.filter((r) => r.ok).length;
      failedTotal += res.filter((r) => !r.ok).length;
      const elapsed = Date.now() - batchStart;
      if (elapsed < 100) await sleep(100 - elapsed);
      if ((levelAttempted % Math.max(batchSize * 10, 1)) === 0) {
        process.stdout.write(`\r[s8-conns]   已尝试 ${levelAttempted}/${toOpen},成功 ${levelOk},失败 ${levelFail},持有 ${open.size}`);
      }
    }
    process.stdout.write('\n');

    const rampMs = Date.now() - t0;
    const connectMs = summarize(levelTimes);
    const successRate = levelAttempted ? levelOk / levelAttempted : 0;
    console.log(`[s8-conns]   ramp 完成: ${levelOk}/${levelAttempted} (${(successRate * 100).toFixed(1)}%), ` +
      `耗时 ${(rampMs / 1000).toFixed(1)}s, p50=${fmt(connectMs.p50)}ms p95=${fmt(connectMs.p95)}ms p99=${fmt(connectMs.p99)}ms, ` +
      `当前持有 ${open.size}`);
    if (failReasons.size) {
      const top = [...failReasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
      console.log(`[s8-conns]   失败原因 top${top.length}: ${top.map(([k, v]) => `${k} ×${v}`).join(' | ')}`);
    }

    // 稳态观察窗
    const heldAtHoldStart = open.size;
    const samples = [];
    let prev = await takeSample(null);
    const holdStart = Date.now();
    while (Date.now() - holdStart < HOLD_MS) {
      await sleep(SAMPLE_MS);
      prev = await takeSample(prev);
      samples.push(prev);
      process.stdout.write(`\r[s8-conns]   hold ${((Date.now() - holdStart) / 1000).toFixed(0)}s/${HOLD_MS / 1000}s ` +
        `gwConn=${prev.gatewayConn ?? '?'} open=${prev.open} gor=${prev.goroutines ?? '?'} ` +
        `bizCpu=${fmt(prev.bizCpuSec)}s gwCpu=${fmt(prev.gatewayCpuSec)}s ` +
        `bench=${prev.benchCores}c rss=${prev.benchRssMB}MB   `);
    }
    process.stdout.write('\n');

    // 稳态统计:CPU 用累计量差值(短窗口不用 rate/increase,SOP §7.2);
    // 丢弃前 WARMUP_MS(Prometheus 5s 抓取滞后 + 建连余波),否则 min 会读到 ramp 期的旧值。
    const steadyFrom = holdStart + Math.min(WARMUP_MS, Math.floor(HOLD_MS / 2));
    const steady = samples.filter((s) => s.at >= steadyFrom);
    const use = steady.length >= 2 ? steady : samples;
    const first = use[0] || prev;
    const last = use[use.length - 1] || prev;
    const steadySec = Math.max(1, (last.at - first.at) / 1000);
    const bizCores = first.bizCpuSec != null && last.bizCpuSec != null
      ? (last.bizCpuSec - first.bizCpuSec) / steadySec
      : (first.bizCpuSecPs != null && last.bizCpuSecPs != null
        ? (last.bizCpuSecPs - first.bizCpuSecPs) / steadySec : null);
    const gwCores = first.gatewayCpuSec != null && last.gatewayCpuSec != null
      ? (last.gatewayCpuSec - first.gatewayCpuSec) / steadySec : null;
    const srvCores = (bizCores ?? 0) + (gwCores ?? 0);
    const srvCpuPct = srvCores / NCPU * 100;
    const gwConns = use.map((s) => s.gatewayConn).filter((x) => x != null);
    const gors = use.map((s) => s.goroutines).filter((x) => x != null);
    const bizRss = use.map((s) => s.bizRssMB).filter((x) => x != null);
    const gwRss = use.map((s) => s.gatewayRssMB).filter((x) => x != null);
    const benchCpuMax = Math.max(0, ...use.map((s) => s.benchCores));
    const benchRssMax = Math.max(0, ...use.map((s) => s.benchRssMB));
    const gwConnMin = gwConns.length ? Math.min(...gwConns) : null;
    const gwConnEnd = gwConns.length ? gwConns[gwConns.length - 1] : null;
    const gorMax = gors.length ? Math.max(...gors) : null;

    // 判据(记录"哪条先触发")
    const triggers = [];
    if (successRate < STOP_CONN_OK) triggers.push(`connOk=${(successRate * 100).toFixed(1)}%`);
    if (heldAtHoldStart > 0 && open.size < heldAtHoldStart * STOP_DROP_RATIO) {
      triggers.push(`heldDrop=${open.size}/${heldAtHoldStart}`);
    }
    if (gwConnEnd != null && heldAtHoldStart > 0 && gwConnEnd < heldAtHoldStart * STOP_DROP_RATIO) {
      triggers.push(`gwConnDrop=${gwConnEnd}/${heldAtHoldStart}`);
    }
    if (srvCpuPct > STOP_CPU_PCT) triggers.push(`srvCpu=${srvCpuPct.toFixed(0)}%`);
    if (benchCpuMax > STOP_BENCH_CORES) triggers.push(`benchCpu=${benchCpuMax.toFixed(2)}c(本级作废)`);
    if (benchRssMax > STOP_BENCH_RSS_MB) triggers.push(`benchRss=${benchRssMax}MB`);

    const row = {
      level: levelNo,
      target,
      heldBefore,
      attempted: levelAttempted,
      ok: levelOk,
      fail: levelFail,
      successRate: +successRate.toFixed(4),
      rampSec: +(rampMs / 1000).toFixed(1),
      connectMs,
      heldAfter: open.size,
      holdSec: +(steadySec).toFixed(1),
      gatewayConnEnd: gwConnEnd,
      gatewayConnMin: gwConnMin,
      goroutinesMax: gorMax,
      bizRssMB: bizRss.length ? Math.max(...bizRss) : null,
      gatewayRssMB: gwRss.length ? Math.max(...gwRss) : null,
      bizCpuCores: fmt(bizCores),
      gatewayCpuCores: fmt(gwCores),
      srvCpuPct: +srvCpuPct.toFixed(1),
      benchCpuCores: +benchCpuMax.toFixed(3),
      benchRssMB: benchRssMax,
      droppedAfterOpen,
      triggers,
      samples: samples.map((s) => ({
        at: s.at,
        gatewayConn: s.gatewayConn,
        open: s.open,
        goroutines: s.goroutines,
        bizRssMB: s.bizRssMB,
        gatewayRssMB: s.gatewayRssMB,
        bizCpuSec: s.bizCpuSec,
        gatewayCpuSec: s.gatewayCpuSec,
        benchCores: s.benchCores,
        benchRssMB: s.benchRssMB,
      })),
    };
    levels.push(row);

    appendFileSync(csv, [
      row.level, row.target, row.heldBefore, row.attempted, row.ok, row.fail, row.successRate,
      fmt(row.connectMs.p50) ?? '', fmt(row.connectMs.p95) ?? '', fmt(row.connectMs.p99) ?? '', row.heldAfter,
      row.gatewayConnEnd ?? '', row.gatewayConnMin ?? '', row.goroutinesMax ?? '',
      row.bizRssMB ?? '', row.gatewayRssMB ?? '',
      row.bizCpuCores ?? '', row.gatewayCpuCores ?? '', row.srvCpuPct,
      row.benchCpuCores, row.benchRssMB, row.droppedAfterOpen, row.triggers.join('|') || '-',
    ].join(',') + '\n');

    console.log(`[s8-conns]   稳态: gwConn=${gwConnEnd} (min ${gwConnMin}) gor=${gorMax} ` +
      `bizRSS=${row.bizRssMB}MB gwRSS=${row.gatewayRssMB}MB ` +
      `bizCPU=${row.bizCpuCores}c gwCPU=${row.gatewayCpuCores}c 合计 ${row.srvCpuPct}% NCPU ` +
      `bench=${row.benchCpuCores}c/${row.benchRssMB}MB 断开=${droppedAfterOpen}`);
    if (triggers.length) {
      console.log(`[s8-conns]   >>> 停止判据触发:${triggers.join('|')}`);
      stopReason = triggers.join('|');
      break;
    }
    if (levelNo < LEVELS.length) {
      console.log('[s8-conns]   级别间稳定 8s...');
      await sleep(8000);
    }
  }

  const endedAt = Date.now();
  const maxHeld = levels.length ? Math.max(...levels.map((l) => l.heldAfter)) : 0;
  const result = {
    label: 's8_conns_gateway',
    params: {
      GW, LEVELS, CONNECT_RATE, HOLD_MS, SAMPLE_MS, LOCAL_ADDR, LOCAL_PORT_START, LOCAL_PORT_END, NCPU,
      BIZ_PID: pids.biz, GW_PID: pids.gw,
      STOP_CONN_OK, STOP_DROP_RATIO, STOP_CPU_PCT, STOP_BENCH_CORES, STOP_BENCH_RSS_MB,
      token: 'HS256 预签发(id/username,7d),跳过 bcrypt 登录',
      sourcePort: '显式绑定本地端口,绕开 macOS 16k 临时端口上限',
    },
    startedAt, endedAt,
    stopReason,
    levels,
    summary: {
      maxHeld,
      totalAttempted: attemptedTotal,
      totalOk: okTotal,
      totalFailed: failedTotal,
      droppedAfterOpen,
      lastLevelTriggers: levels.length ? levels[levels.length - 1].triggers : [],
    },
  };

  // 收尾:关闭全部连接
  console.log(`\n[s8-conns] 收尾:关闭 ${open.size} 条连接...`);
  for (const ws of open) {
    try { ws.close(); } catch { /* ignore */ }
  }
  if (hbTimer) clearInterval(hbTimer);
  stopPsHelper();
  await sleep(2000);

  const path = join(OUT_DIR, 's8_conns_gateway.json');
  writeFileSync(path, JSON.stringify(result, null, 2));
  console.log(`[s8-conns] 结束:${stopReason || '跑完全部级别'}`);
  console.log(`[s8-conns] 最大持有连接 = ${maxHeld}(尝试 ${attemptedTotal},成功 ${okTotal},失败 ${failedTotal})`);
  console.log(`[s8-conns] 已写 ${path}`);
  console.log(`[s8-conns] 拐点表 ${csv}`);
}

main().catch((e) => {
  console.error('[s8-conns] 失败:', e);
  process.exit(1);
});
