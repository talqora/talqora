#!/usr/bin/env node
// MULTI-02 双网关跨副本下行探针：A 连 GW1、B 连 GW2，双向发送消息，
// 验证 ack、对端 receiveMessage（direct/fallback/backplane）与端到端延迟。
// 用法: OUT_SUBDIR=26-12-25-全面压测 GW1=ws://localhost:8090/ws GW2=ws://localhost:8091/ws node perf/multi-gateway-probe.mjs
import WebSocket from 'ws';
import crypto from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dir = dirname(fileURLToPath(import.meta.url));
const OUT_SUBDIR = process.env.OUT_SUBDIR;
if (!OUT_SUBDIR) { console.error('必须设置 OUT_SUBDIR'); process.exit(1); }
const OUT_DIR = join(__dir, '..', 'docs', '监测设施', '测试报告', OUT_SUBDIR, 'data');
const BASE = process.env.BASE || 'http://localhost:3007';
const GW1 = process.env.GW1 || 'ws://localhost:8090/ws';
const GW2 = process.env.GW2 || 'ws://localhost:8091/ws';
const PASSWORD = process.env.BENCH_PASSWORD || 'bench_pw_123456';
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
function connect(gw, user, device) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${gw}?deviceId=${encodeURIComponent(device)}&token=${encodeURIComponent(user.token)}`, { perMessageDeflate: false });
    const t = setTimeout(() => reject(new Error('connect timeout')), 10000);
    ws.on('open', () => { clearTimeout(t); resolve(ws); });
    ws.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}
// 简易版本：分别监听，直接等待 ack + peer receive
function expectFrame(ws, pred, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const timer = setTimeout(() => { ws.off('message', h); resolve(null); }, timeoutMs);
    const h = (d) => {
      try {
        const m = JSON.parse(String(d));
        if (pred(m)) { clearTimeout(timer); ws.off('message', h); resolve({ msg: m, ms: Date.now() - t0 }); }
      } catch {}
    };
    ws.on('message', h);
  });
}

const a = await loginOrRegister(0);
const b = await loginOrRegister(1);
const conv = `single_${Math.min(a.id, b.id)}_${Math.max(a.id, b.id)}`;
const wsA = await connect(GW1, a, `mg-a-${Date.now()}`);
const wsB = await connect(GW2, b, `mg-b-${Date.now()}`);
const results = {};
for (const [dir, from, peer] of [['a2b', wsA, wsB], ['b2a', wsB, wsA]]) {
  const cid = `mg-${dir}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const pAck = expectFrame(from, (m) => (m.type === 'message.ack' || m.type === 'message.error') && m.data?.clientMsgId === cid);
  const pRecv = expectFrame(peer, (m) => m.type === 'receiveMessage' && m.data?.clientMsgId === cid);
  from.send(JSON.stringify({
    type: 'message.send',
    data: { clientMsgId: cid, conversationId: conv, content: `multi-gateway ${dir}`, type: 'text' },
  }));
  const [ack, recv] = await Promise.all([pAck, pRecv]);
  results[dir] = { ackType: ack?.msg?.type ?? null, ackMs: ack?.ms ?? null, recv: !!recv, recvMs: recv?.ms ?? null, error: ack?.msg?.type === 'message.error' ? ack.msg : null };
}
const out = { label: 'multi_gateway_probe', params: { GW1, GW2, conversationId: conv }, startedAt: Date.now(), ...results };
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(join(OUT_DIR, 'multi_gateway_probe.json'), JSON.stringify(out, null, 2));
console.log('[multi-gateway]', JSON.stringify(out));
try { wsA.close(); wsB.close(); } catch {}
setTimeout(() => process.exit(0), 300);
