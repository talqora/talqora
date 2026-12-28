#!/usr/bin/env node
// SLOW-01 慢消费者探针：接收端连接暂停读取，发送端向同一会话突发大消息，
// 验证 gateway sendBuffer(256) 打满后逐出慢连接并递增 gateway_evicted_total。
// 用法: OUT_SUBDIR=26-12-25-全面压测 node perf/slow-consumer-probe.mjs
import WebSocket from 'ws';
import crypto from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { loadCachedBenchUsers } from './bench-token-cache.mjs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dir = dirname(fileURLToPath(import.meta.url));
const OUT_SUBDIR = process.env.OUT_SUBDIR;
if (!OUT_SUBDIR) { console.error('必须设置 OUT_SUBDIR'); process.exit(1); }
const OUT_DIR = join(__dir, '..', 'docs', '监测设施', '测试报告', OUT_SUBDIR, 'data');
const BASE = process.env.BASE || 'http://localhost:3007';
const GW = process.env.GW || 'ws://localhost:8090/ws';
const PASSWORD = process.env.BENCH_PASSWORD || 'bench_pw_123456';
const N = parseInt(process.env.SLOW_N || '400', 10);
const SIZE = parseInt(process.env.SLOW_SIZE || '16384', 10);
const INTERVAL_MS = parseInt(process.env.SLOW_INTERVAL_MS || '3', 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(path, body) {
  const r = await fetch(`${BASE}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null) };
}
async function loginOrRegister(i) {
  const username = `bench_user_${i}`;
  const email = `${username}@bench.local`;
  let r = await post('/api/login', { username, password: PASSWORD });
  if (!r.json?.success) {
    await post('/api/register', { username, email, password: PASSWORD });
    r = await post('/api/login', { username, password: PASSWORD });
  }
  if (!r.json?.success) throw new Error(`login failed ${username}`);
  return { id: Number(r.json.data.id), token: r.json.data.token };
}
function connect(user, device) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${GW}?deviceId=${encodeURIComponent(device)}&token=${encodeURIComponent(user.token)}`, { perMessageDeflate: false });
    const t = setTimeout(() => reject(new Error('connect timeout')), 10000);
    ws.on('open', () => { clearTimeout(t); resolve(ws); });
    ws.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}
async function prom(q) {
  try {
    const r = await fetch(`${process.env.PROM || 'http://localhost:9090'}/api/v1/query?` + new URLSearchParams({ query: q }));
    const j = await r.json();
    const v = j?.data?.result?.[0]?.value?.[1];
    return v == null ? null : Number(v);
  } catch { return null; }
}

let a, b;
if (process.env.BENCH_TOKENS_FILE) {
  const cached = loadCachedBenchUsers(2);
  a = cached[0];
  b = cached[1];
} else {
  a = await loginOrRegister(0);
  b = await loginOrRegister(1);
}
const conv = `single_${Math.min(a.id, b.id)}_${Math.max(a.id, b.id)}`;
const wsA = await connect(a, `slow-recv-${Date.now()}`);
const wsB = await connect(b, `slow-send-${Date.now()}`);
let closed = false, closeAt = null;
wsA.on('close', () => { closed = true; closeAt = Date.now(); });
// 暂停读取：Node ws 的底层 socket 不再消费对端数据，gateway writeLoop 会被 socket 反压阻塞
try { wsA._socket.pause(); } catch {}

let ackB = 0, errB = 0;
wsB.on('message', (d) => {
  try {
    const m = JSON.parse(String(d));
    if (m.type === 'message.ack') ackB++;
    else if (m.type === 'message.error') errB++;
  } catch {}
});
const evictedBefore = await prom('sum(gateway_evicted_total)');
const startedAt = Date.now();
const payload = 'x'.repeat(SIZE);
for (let i = 0; i < N; i++) {
  if (wsB.readyState === WebSocket.OPEN) {
    wsB.send(JSON.stringify({
      type: 'message.send',
      data: { clientMsgId: `slow-${Date.now()}-${i}-${crypto.randomBytes(4).toString('hex')}`, conversationId: conv, content: payload, type: 'text' },
    }));
  }
  if (INTERVAL_MS > 0) await sleep(INTERVAL_MS);
}
await sleep(6000);
// 恢复读取以观察对端 FIN/close（暂停期间 TCP 不会消费 FIN）
try { wsA._socket.resume(); } catch {}
await sleep(500);
const evictedAfter = await prom('sum(gateway_evicted_total)');
const result = {
  label: 'slow_consumer_probe',
  params: { N, SIZE, INTERVAL_MS, conversationId: conv },
  startedAt, endedAt: Date.now(),
  sent: N, ackB, errB,
  receiverClosed: closed,
  receiverReadyState: wsA.readyState,
  evictedBefore, evictedAfter,
  evictedDelta: evictedBefore != null && evictedAfter != null ? evictedAfter - evictedBefore : null,
  gatewayConnections: await prom('gateway_connections'),
};
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(join(OUT_DIR, 'slow_consumer_probe.json'), JSON.stringify(result, null, 2));
console.log(`[slow-consumer] sent=${N} ackB=${ackB} errB=${errB} receiverClosed=${closed} evictedΔ=${result.evictedDelta}`);
try { wsA.close(); } catch {}
try { wsB.close(); } catch {}
setTimeout(() => process.exit(0), 300);
