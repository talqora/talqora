#!/usr/bin/env node
// 500 人满群扇出分级压测（trace-off）：固定 500 在线，逐级提高发送速率直到出现拐点/Cliff。
// 输入：BENCH_TOKENS_FILE（前 500 个用户为 group_9000011 成员，SQL 预置）。
// 用法示例：
//   BASE=https://tujiang.tech GW=wss://tujiang.tech/ws PROM=http://127.0.0.1:19090 \
//   BENCH_TOKENS_FILE=/tmp/lt_grade_tokens.json RATES=1,2,4,6,8 DURATION_MS=20000 \
//   node perf/media-group-fanout-graded.mjs
import WebSocket from 'ws';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadCachedBenchUsers } from './bench-token-cache.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = process.env.OUT_DIR || join(__dir, '..', 'docs', '监测设施', '服务器压测', process.env.OUT_SUBDIR || '26-12-28-生产媒体与群扇出补充压测', 'data');
const BASE = process.env.BASE || 'https://tujiang.tech';
const GW = process.env.GW || 'wss://tujiang.tech/ws';
const PROM = process.env.PROM || 'http://127.0.0.1:19090';
const GROUP_ID = parseInt(process.env.GROUP_ID || '9000011', 10);
const CONV = `group_${GROUP_ID}`;
const ONLINE = parseInt(process.env.ONLINE || '500', 10);
const RATES = (process.env.RATES || '1,2,4,6,8').split(',').map((x) => Number(x.trim())).filter((x) => x > 0);
const DURATION_MS = parseInt(process.env.DURATION_MS || '20000', 10);
const DRAIN_MS = parseInt(process.env.DRAIN_MS || '8000', 10);
const GAP_MS = parseInt(process.env.GAP_MS || '2000', 10);
const CONNECT_TIMEOUT = parseInt(process.env.CONNECT_TIMEOUT || '15000', 10);
const PROM_SETTLE_MS = parseInt(process.env.PROM_SETTLE_MS || '16000', 10);
const HEARTBEAT_MS = parseInt(process.env.HEARTBEAT_MS || '20000', 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const runId = `gg-${Date.now()}`;

function summarize(arr) {
  const a = arr.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return { count: 0, p50: null, p95: null, p99: null, min: null, max: null };
  const q = (p) => a[Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1))];
  return { count: a.length, p50: q(50), p95: q(95), p99: q(99), min: a[0], max: a[a.length - 1] };
}
async function promAt(query) {
  try {
    const r = await fetch(`${PROM}/api/v1/query?` + new URLSearchParams({ query }));
    const j = await r.json();
    const res = j?.data?.result || [];
    if (!res.length) return null;
    return res.reduce((s, x) => s + Number(x.value[1]), 0);
  } catch { return null; }
}
const PROM_METRICS = [
  'sum(server_message_in_total)',
  'sum(server_message_out_total{result="ok"})',
  'sum(server_downlink_direct_total)',
  'sum(server_downlink_fallback_total)',
  'sum(server_downlink_miss_total)',
  'sum(server_downlink_miss_failed_total)',
  'sum(server_downlink_miss_unknown_total)',
  'sum(gateway_uplink_total{result="ok"})',
  'sum(gateway_downlink_total{result="delivered"})',
  'sum(gateway_downlink_total{result="dropped"})',
  'sum(gateway_downlink_total{result="evicted"})',
  'sum(gateway_evicted_total)',
];
async function promSnapshot() {
  const out = {};
  for (const q of PROM_METRICS) out[q] = await promAt(q);
  return out;
}
function rawConnect(url) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const ws = new WebSocket(url);
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; try { ws.terminate(); } catch { /* ignore */ } reject(new Error('connect_timeout')); } }, CONNECT_TIMEOUT);
    ws.on('open', () => { if (done) return; done = true; clearTimeout(timer); resolve({ ws, ms: Date.now() - t0 }); });
    ws.on('unexpected-response', (_req, res) => { if (done) return; done = true; clearTimeout(timer); reject(Object.assign(new Error(`http_${res.statusCode}`), { status: res.statusCode })); });
    ws.on('error', (e) => { if (done) return; done = true; clearTimeout(timer); reject(e); });
    ws.on('close', (code) => { if (done) return; done = true; clearTimeout(timer); reject(new Error(`close_${code}`)); });
  });
}

async function main() {
  const users = loadCachedBenchUsers(ONLINE);
  if (!users) throw new Error('需要 BENCH_TOKENS_FILE');
  const result = {
    label: 'media_group_fanout_graded',
    params: { BASE, GW, GROUP_ID, ONLINE, RATES, DURATION_MS, DRAIN_MS, GAP_MS, runId },
    startedAt: Date.now(),
    levels: [],
  };
  let closedCount = 0;
  let frameBytes = 0;
  const closedByClient = new Map();
  // cid -> Map(idx -> {count, firstTs, lastTs})
  const received = new Map();
  const sentAt = new Map();
  const acks = new Map();
  const onFrame = (conn, m, rawLen) => {
    if (m.type === 'receiveMessage' && m.data?.conversationId === CONV && String(m.data?.clientMsgId || '').startsWith(runId)) {
      frameBytes += rawLen;
      const cid = m.data.clientMsgId;
      const ts = Date.now();
      if (!received.has(cid)) received.set(cid, new Map());
      const dm = received.get(cid);
      const cur = dm.get(conn.idx) || { count: 0, firstTs: ts, lastTs: ts };
      cur.count += 1; cur.lastTs = ts;
      dm.set(conn.idx, cur);
    } else if (m.type === 'message.ack' && m.data?.clientMsgId && String(m.data.clientMsgId).startsWith(runId)) {
      acks.set(m.data.clientMsgId, { ts: Date.now(), seq: m.data.seq, serverMsgId: m.data.serverMsgId, err: m.data.error });
    }
  };
  const specs = users.map((u, i) => ({ user: { ...u, idx: i }, device: `gg-${runId}-${i}`, key: `u${i}` }));
  const conns = [];
  const connectTimes = [];
  const connectErrors = {};
  let cursor = 0;
  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= specs.length) return;
      const s = specs[i];
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const { ws, ms } = await rawConnect(`${GW}?deviceId=${encodeURIComponent(s.device)}&token=${encodeURIComponent(s.user.token)}`);
          connectTimes.push(ms);
          const c = {
            idx: i, user: s.user, device: s.device, closed: false,
            send(obj) { this.ws.send(JSON.stringify(obj)); },
            close() { try { this.ws.close(); } catch { /* ignore */ } },
          };
          c.ws = ws;
          ws.on('message', (d) => {
            let m; try { m = JSON.parse(String(d)); } catch { return; }
            onFrame(c, m, Buffer.byteLength(String(d)));
          });
          // 心跳续约网关 presence TTL(60s)，对齐 web wsClient.ts 的 25s；否则长测中连接虽在但会被判离线导致扇出目标消失
          const hb = setInterval(() => {
            if (c.closed) return;
            try { ws.send(JSON.stringify({ type: 'heartbeat', data: { lastDseq: 0 } })); } catch { /* ignore */ }
          }, HEARTBEAT_MS);
          ws.on('close', () => { clearInterval(hb); c.closed = true; closedCount++; closedByClient.set(i, (closedByClient.get(i) || 0) + 1); });
          conns.push(c);
          lastErr = null;
          break;
        } catch (e) { lastErr = e; await sleep(300); }
      }
      if (lastErr) { const k = `connect:${lastErr.message || lastErr}`; connectErrors[k] = (connectErrors[k] || 0) + 1; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(60, specs.length) }, () => worker()));
  result.connected = conns.length;
  result.connectErrors = connectErrors;
  result.connectTimeMs = summarize(connectTimes);
  console.log(`[grade-fanout] connected=${conns.length}/${ONLINE} connect p95=${result.connectTimeMs.p95}ms errors=${JSON.stringify(connectErrors)}`);
  const sender = conns.find((c) => c.idx === 0);
  await sleep(1500);
  result.promBefore = await promSnapshot();

  for (let li = 0; li < RATES.length; li++) {
    const rate = RATES[li];
    const intervalMs = 1000 / rate;
    const total = Math.max(1, Math.round((DURATION_MS / 1000) * rate));
    const levelPrefix = `${runId}-L${li}`;
    const cids = [];
    const lvlSentAt = new Map();
    const closedBefore = closedCount;
    const bytesBefore = frameBytes;
    const tStart = Date.now();
    let sendErr = 0;
    for (let i = 0; i < total; i++) {
      const targetAt = tStart + i * intervalMs;
      const wait = targetAt - Date.now();
      if (wait > 0) await sleep(wait);
      const cid = `${levelPrefix}-${i}`;
      const t = Date.now();
      sentAt.set(cid, t); lvlSentAt.set(cid, t); cids.push(cid);
      try {
        sender.send({ type: 'message.send', data: { clientMsgId: cid, conversationId: CONV, content: `lt grade fanout L${li} r${i}`, type: 'text' } });
      } catch (e) { sendErr++; }
    }
    const tSendEnd = Date.now();
    const offeredDurationMs = tSendEnd - tStart;
    // 等待收齐或 drain 超时
    const expectedTotal = total * ONLINE;
    const gotTotal = () => cids.reduce((s, cid) => {
      const dm = received.get(cid);
      if (!dm) return s;
      let c = 0; for (const v of dm.values()) c += v.count > 0 ? 1 : 0;
      return s + c;
    }, 0);
    const drainStart = Date.now();
    while (Date.now() - drainStart < DRAIN_MS && gotTotal() < expectedTotal) await sleep(100);
    const tEnd = Date.now();
    // 汇总本档
    const perMsg = [];
    const allLat = [];
    const ackLat = [];
    let missingTotal = 0, dupTotal = 0, deliveredTotal = 0, missingAck = 0, senderOwn = true, ackErrors = 0;
    for (const cid of cids) {
      const dm = received.get(cid) || new Map();
      let got = 0, dup = 0, maxLat = null;
      for (const [idx, v] of dm) {
        if (v.count > 0) {
          got++; deliveredTotal++;
          if (v.count > 1) { dup += v.count - 1; dupTotal += v.count - 1; }
          const lat = v.lastTs - sentAt.get(cid);
          allLat.push(lat);
          if (maxLat == null || lat > maxLat) maxLat = lat;
        }
      }
      const missing = Math.max(0, ONLINE - got);
      missingTotal += missing;
      if (!dm.has(0)) senderOwn = false;
      const a = acks.get(cid);
      if (!a) missingAck++;
      else {
        if (a.err) ackErrors++;
        ackLat.push(a.ts - sentAt.get(cid));
      }
      perMsg.push({ cid, got, missing, dup, e2eMaxMs: maxLat });
    }
    const level = {
      level: li + 1,
      targetRateMsgPerSec: rate,
      messages: total,
      intervalMs: +intervalMs.toFixed(2),
      sendWindowMs: offeredDurationMs,
      achievedRateMsgPerSec: +(total / (offeredDurationMs / 1000)).toFixed(2),
      tStart, tSendEnd, tEnd, drainMs: tEnd - tSendEnd,
      expectedDeliveries: expectedTotal,
      deliveredDeliveries: deliveredTotal,
      missingTotal,
      duplicateDeliveries: dupTotal,
      missingAcks: missingAck,
      ackErrors,
      senderReceivedOwnAll: senderOwn,
      sendErrors: sendErr,
      closedClientsDuringLevel: closedCount - closedBefore,
      receiveFrameBytes: frameBytes - bytesBefore,
      e2ePerDeliveryMs: summarize(allLat),
      e2ePerMessageMaxMs: summarize(perMsg.map((x) => x.e2eMaxMs)),
      ackMs: summarize(ackLat),
      openClientsAtEnd: conns.filter((c) => !c.closed).length,
    };
    result.levels.push(level);
    console.log(`[grade-fanout] L${li + 1} ${rate} msg/s msgs=${total} achieved=${level.achievedRateMsgPerSec} delivered=${deliveredTotal}/${expectedTotal} missing=${missingTotal} dup=${dupTotal} ackP95=${level.ackMs.p95}ms e2eP95=${level.e2ePerDeliveryMs.p95}ms e2eMaxP95=${level.e2ePerMessageMaxMs.p95}ms closed=${level.closedClientsDuringLevel} open=${level.openClientsAtEnd}`);
    if (GAP_MS > 0) await sleep(GAP_MS);
  }
  if (PROM_SETTLE_MS > 0) await sleep(PROM_SETTLE_MS);
  result.promAfter = await promSnapshot();
  const deltas = {};
  for (const q of PROM_METRICS) {
    const b = result.promBefore[q] ?? 0, a = result.promAfter[q];
    deltas[q] = a != null ? +(a - b).toFixed(2) : null;
  }
  result.promDeltas = deltas;
  result.endedAt = Date.now();
  result.closedTotal = closedCount;
  result.receiveFrameBytesTotal = frameBytes;
  conns.forEach((c) => c.close());
  await sleep(500);
  mkdirSync(OUT_DIR, { recursive: true });
  const path = join(OUT_DIR, process.env.OUT_FILE || 'media_group_fanout_graded.json');
  writeFileSync(path, JSON.stringify(result, null, 2));
  console.log(`[grade-fanout] done promDeltas=${JSON.stringify(deltas)} -> ${path}`);
  process.exit(0);
}
main().catch((e) => { console.error('[grade-fanout] 失败:', e); process.exit(1); });
