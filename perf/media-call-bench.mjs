#!/usr/bin/env node
// 音视频 1v1 通话（信令 + REST 状态 + TURN 凭据）压测/功能回归脚本。
// 对齐前端 useCall.ts / call.proto 的信令信封；媒体面真实 P2P/TURN 验证见 webrtc-p2p-e2e.mjs。
// 用法示例：
//   BASE=https://tujiang.tech GW=wss://tujiang.tech/ws PROM=http://127.0.0.1:19090 \
//   BENCH_TOKENS_FILE=/tmp/lt_media_tokens.json OUT_SUBDIR=26-12-28-生产媒体与群扇出补充压测 \
//   MODE=all PAIRS=100 USER_OFFSET=800 INCLUDE_TIMEOUT=1 node media-call-bench.mjs
import WebSocket from 'ws';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { loadCachedBenchUsers } from './bench-token-cache.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(__dir, '..', 'docs', '监测设施', '服务器压测', process.env.OUT_SUBDIR || '26-12-28-生产媒体与群扇出补充压测', 'data');
const BASE = process.env.BASE || 'http://localhost:3007';
const GW = process.env.GW || 'ws://localhost:8090/ws';
const PROM = process.env.PROM || 'http://localhost:9090';
const MODE = process.env.MODE || 'all';
const CALL_TYPE = process.env.CALL_TYPE || 'video';
const PAIRS = parseInt(process.env.PAIRS || '100', 10);
const USER_OFFSET = parseInt(process.env.USER_OFFSET || '800', 10);
const ROUNDS = parseInt(process.env.ROUNDS || '1', 10);
const HOLD_MS = parseInt(process.env.HOLD_MS || '1000', 10);
const PROM_SETTLE_MS = parseInt(process.env.PROM_SETTLE_MS || '0', 10);
const CONNECT_RATE = parseInt(process.env.CONNECT_RATE || '100', 10);
const INCLUDE_TIMEOUT = process.env.INCLUDE_TIMEOUT === '1';
const CONNECT_TIMEOUT = parseInt(process.env.CONNECT_TIMEOUT || '10000', 10);
const STEP_TIMEOUT = parseInt(process.env.STEP_TIMEOUT || '8000', 10);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function percentile(sortedArr, p) {
  if (!sortedArr.length) return null;
  const idx = Math.min(sortedArr.length - 1, Math.max(0, Math.ceil((p / 100) * sortedArr.length) - 1));
  return sortedArr[idx];
}
function summarize(arr) {
  const a = arr.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return { count: 0, p50: null, p95: null, p99: null, min: null, max: null };
  return { count: a.length, p50: percentile(a, 50), p95: percentile(a, 95), p99: percentile(a, 99), min: a[0], max: a[a.length - 1] };
}
async function prom(query) {
  try {
    const r = await fetch(`${PROM}/api/v1/query?` + new URLSearchParams({ query }));
    const j = await r.json();
    const v = j?.data?.result?.[0]?.value?.[1];
    return v == null ? null : Number(v);
  } catch { return null; }
}
async function promVector(query) {
  try {
    const r = await fetch(`${PROM}/api/v1/query?` + new URLSearchParams({ query }));
    const j = await r.json();
    return Object.fromEntries((j?.data?.result || []).map((x) => [Object.values(x.metric).join('|') || 'value', Number(x.value[1])]));
  } catch { return {}; }
}
async function promCallEvents() {
  const r = await promVector('sum(server_call_events_total) by (event)');
  const out = {};
  for (const [k, v] of Object.entries(r)) {
    const ev = k.split('|').find((x) => x && !/^(our-chat-biz|biz|[0-9.]+:[0-9]+)$/.test(x)) || k;
    out[ev] = v;
  }
  return r;
}
async function api(path, token) {
  const res = await fetch(`${BASE}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  let json = null;
  try { json = await res.json(); } catch { /* ignore */ }
  return { status: res.status, json };
}
const userObj = (u) => ({ id: u.id, username: u.username, nickname: u.username, avatar: '' });
const makeCallId = (a, b) => `call_${Math.min(a.id, b.id)}_${Math.max(a.id, b.id)}_${Date.now()}_${randomBytes(3).toString('hex')}`;
const makeOffer = (tag) => ({ type: 'offer', sdp: `v=0\r\no=${tag} 1 1 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n` });
const makeAnswer = (tag) => ({ type: 'answer', sdp: `v=0\r\no=${tag} 1 1 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n` });

class Peer {
  constructor(ws, user, device) {
    this.ws = ws;
    this.user = user;
    this.device = device;
    this.waiters = [];
    this.history = [];
    this.closed = false;
    ws.on('message', (d) => {
      let m;
      try { m = JSON.parse(String(d)); } catch { return; }
      for (let i = 0; i < this.waiters.length; i++) {
        const w = this.waiters[i];
        if (w.pred(m)) {
          this.waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(m);
          return;
        }
      }
      this.history.push(m);
      if (this.history.length > 80) this.history.shift();
    });
    // 应用心跳续约 presence TTL(60s)，避免长测中连接存活但被判离线
    const hb = setInterval(() => {
      if (this.closed) return;
      try { this.ws.send(JSON.stringify({ type: 'heartbeat', data: { lastDseq: 0 } })); } catch { /* ignore */ }
    }, parseInt(process.env.HEARTBEAT_MS || '20000', 10));
    ws.on('close', () => { clearInterval(hb); this.closed = true; });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  next(pred, timeoutMs, label) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('ws_closed_before_wait'));
      for (let i = 0; i < this.history.length; i++) {
        if (pred(this.history[i])) {
          const [m] = this.history.splice(i, 1);
          return resolve(m);
        }
      }
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`timeout_wait:${label}`));
      }, timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

function rawConnect(url, timeoutMs = CONNECT_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const ws = new WebSocket(url);
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; try { ws.terminate(); } catch { /* ignore */ } reject(new Error('connect_timeout')); } }, timeoutMs);
    ws.on('open', () => { if (done) return; done = true; clearTimeout(timer); resolve({ ws, ms: Date.now() - t0 }); });
    ws.on('unexpected-response', (_req, res) => { if (done) return; done = true; clearTimeout(timer); reject(Object.assign(new Error(`http_${res.statusCode}`), { status: res.statusCode })); });
    ws.on('error', (e) => { if (done) return; done = true; clearTimeout(timer); reject(e); });
    ws.on('close', (code) => { if (done) return; done = true; clearTimeout(timer); reject(new Error(`close_${code}`)); });
  });
}
async function connectPeer(user, device) {
  const url = `${GW}?deviceId=${encodeURIComponent(device)}&token=${encodeURIComponent(user.token)}`;
  const { ws, ms } = await rawConnect(url);
  const p = new Peer(ws, user, device);
  p.connectMs = ms;
  return p;
}

// 单通完整信令生命周期（可设置 holdMs 在 connected 态停留）
async function runCallPair(a, b, opts = {}) {
  const { holdMs = 0, callType = CALL_TYPE, doIce = true, doRejoinCheck = false, deviceSuffix = 'x' } = opts;
  const rec = { ok: false, callId: makeCallId(a, b), stages: {}, errors: [] };
  let peers = [];
  const tStart = Date.now();
  try {
    const pA = await connectPeer(a, `call-${deviceSuffix}-a-${a.id}`);
    const pB = await connectPeer(b, `call-${deviceSuffix}-b-${b.id}`);
    peers = [pA, pB];
    rec.stages.connectA = pA.connectMs;
    rec.stages.connectB = pB.connectMs;
    const callId = rec.callId;
    const t0 = Date.now();
    pA.send({ type: 'call:start', data: { callId, from: userObj(a), to: userObj(b), offer: makeOffer('caller'), callType } });
    const startFrame = await pB.next((m) => m.type === 'call:start' && m.data?.callId === callId, STEP_TIMEOUT, 'callee_call:start');
    rec.stages.startToCallee = Date.now() - t0;
    rec.peerStart = { callType: startFrame.data?.callType, hasOffer: !!startFrame.data?.offer };
    const t1 = Date.now();
    pB.send({ type: 'call:accept', data: { callId, from: b.id, to: a.id, answer: makeAnswer('callee') } });
    await pA.next((m) => m.type === 'call:accept' && m.data?.callId === callId, STEP_TIMEOUT, 'caller_call:accept');
    rec.stages.acceptToCaller = Date.now() - t1;
    if (doIce) {
      const t2 = Date.now();
      pA.send({ type: 'call:ice', data: { callId, candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 1234 typ host', sdpMid: '0', sdpMLineIndex: 0 } } });
      await pB.next((m) => m.type === 'call:ice' && m.data?.callId === callId, STEP_TIMEOUT, 'callee_call:ice');
      rec.stages.iceAToB = Date.now() - t2;
      const t3 = Date.now();
      pB.send({ type: 'call:ice', data: { callId, candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 1234 typ host', sdpMid: '0', sdpMLineIndex: 0 } } });
      await pA.next((m) => m.type === 'call:ice' && m.data?.callId === callId, STEP_TIMEOUT, 'caller_call:ice');
      rec.stages.iceBToA = Date.now() - t3;
    }
    // REST active 校验（双方）
    const actA = await api('/call/active', a.token);
    const actB = await api('/call/active', b.token);
    rec.active = { a: actA.json?.data?.call, b: actB.json?.data?.call };
    rec.activeOk = actA.json?.data?.call?.callId === callId && actB.json?.data?.call?.callId === callId &&
      actA.json?.data?.call?.myRole === 'caller' && actB.json?.data?.call?.myRole === 'callee';
    if (holdMs > 0) await sleep(holdMs);
    const tEnd = Date.now();
    pA.send({ type: 'call:end', data: { callId } });
    await pB.next((m) => m.type === 'call:end' && m.data?.callId === callId, STEP_TIMEOUT, 'callee_call:end');
    rec.stages.endToCallee = Date.now() - tEnd;
    await sleep(250);
    const afterA = await api('/call/active', a.token);
    const afterB = await api('/call/active', b.token);
    rec.activeAfterNull = afterA.json?.data?.call === null && afterB.json?.data?.call === null;
    rec.totalMs = Date.now() - tStart;
    rec.ok = rec.activeOk && rec.activeAfterNull;
  } catch (e) {
    rec.errors.push(String(e.message || e));
  } finally {
    for (const p of peers) p.close();
  }
  return rec;
}

async function matrixTests(users) {
  const out = {};
  const pick = (i) => users[USER_OFFSET + i];
  // 1) normal video
  out.normal_video = await runCallPair(pick(0), pick(1), { callType: 'video', deviceSuffix: 'mv' });
  await sleep(200);
  // 2) normal voice
  out.normal_voice = await runCallPair(pick(0), pick(2), { callType: 'voice', deviceSuffix: 'ma' });
  await sleep(200);
  // 3) reject
  {
    const a = pick(0), b = pick(3);
    const rec = { ok: false, callId: makeCallId(a, b), errors: [] };
    let pA, pB;
    try {
      pA = await connectPeer(a, `call-rej-a-${a.id}`);
      pB = await connectPeer(b, `call-rej-b-${b.id}`);
      const callId = rec.callId;
      pA.send({ type: 'call:start', data: { callId, from: userObj(a), to: userObj(b), offer: makeOffer('x'), callType: 'video' } });
      await pB.next((m) => m.type === 'call:start' && m.data?.callId === callId, STEP_TIMEOUT, 'callee_start');
      const t = Date.now();
      pB.send({ type: 'call:reject', data: { callId } });
      await pA.next((m) => m.type === 'call:reject' && m.data?.callId === callId, STEP_TIMEOUT, 'caller_reject');
      rec.rejectToCaller = Date.now() - t;
      await sleep(200);
      rec.activeAfterNull = (await api('/call/active', a.token)).json?.data?.call === null;
      rec.ok = rec.activeAfterNull;
    } catch (e) { rec.errors.push(String(e.message || e)); } finally { pA?.close(); pB?.close(); }
    out.reject = rec;
    await sleep(200);
  }
  // 4) busy
  {
    const a = pick(0), b = pick(4), c = pick(5);
    const rec = { ok: false, errors: [] };
    let pA, pB, pC;
    try {
      pA = await connectPeer(a, `call-busy-a-${a.id}`);
      pB = await connectPeer(b, `call-busy-b-${b.id}`);
      pC = await connectPeer(c, `call-busy-c-${c.id}`);
      const callId = makeCallId(a, b);
      pA.send({ type: 'call:start', data: { callId, from: userObj(a), to: userObj(b), offer: makeOffer('a'), callType: 'video' } });
      await pB.next((m) => m.type === 'call:start' && m.data?.callId === callId, STEP_TIMEOUT, 'busy_b_start');
      const t = Date.now();
      pC.send({ type: 'call:start', data: { callId: makeCallId(c, b), from: userObj(c), to: userObj(b), offer: makeOffer('c'), callType: 'voice' } });
      const busy = await pC.next((m) => (m.type === 'call:busy' || m.type === 'call:error' || m.type === 'message.error') && (m.data?.callId === undefined || m.data?.callId?.includes(`_${b.id}_`) || m.type === 'call:busy'), STEP_TIMEOUT, 'busy_response');
      rec.busyType = busy.type; rec.busyMs = Date.now() - t;
      rec.peerStillRing = (await api('/call/active', a.token)).json?.data?.call?.callId === callId;
      pA.send({ type: 'call:end', data: { callId } });
      await pB.next((m) => m.type === 'call:end' && m.data?.callId === callId, STEP_TIMEOUT, 'busy_a_end');
      rec.busyHandled = busy.type === 'call:busy';
      rec.ok = rec.busyHandled && rec.peerStillRing;
    } catch (e) { rec.errors.push(String(e.message || e)); } finally { pA?.close(); pB?.close(); pC?.close(); }
    out.busy = rec;
    await sleep(200);
  }
  // 5) rejoin grace
  {
    const a = pick(0), b = pick(6);
    const rec = { ok: false, errors: [] };
    let pA, pB, pA2;
    try {
      pA = await connectPeer(a, `call-rej-c-a-${a.id}`);
      pB = await connectPeer(b, `call-rej-c-b-${b.id}`);
      const callId = makeCallId(a, b);
      pA.send({ type: 'call:start', data: { callId, from: userObj(a), to: userObj(b), offer: makeOffer('a'), callType: 'video' } });
      await pB.next((m) => m.type === 'call:start' && m.data?.callId === callId, STEP_TIMEOUT, 'rejoin_b_start');
      pB.send({ type: 'call:accept', data: { callId, from: b.id, to: a.id, answer: makeAnswer('b') } });
      await pA.next((m) => m.type === 'call:accept' && m.data?.callId === callId, STEP_TIMEOUT, 'rejoin_a_accept');
      await sleep(200);
      const tDisc = Date.now();
      pA.close();
      const peerReconn = await pB.next((m) => m.type === 'call:peer-reconnecting' && m.data?.callId === callId, STEP_TIMEOUT, 'peer_reconnecting');
      rec.peerReconnectingMs = Date.now() - tDisc;
      await sleep(300);
      pA2 = await connectPeer(a, `call-rej-c-a2-${a.id}`);
      const tRe = Date.now();
      pA2.send({ type: 'call:rejoin', data: { callId, from: userObj(a), to: userObj(b), offer: makeOffer('a2'), relay: true } });
      const rejoinFrame = await pB.next((m) => m.type === 'call:rejoin' && m.data?.callId === callId, STEP_TIMEOUT, 'peer_rejoin');
      rec.rejoinToPeerMs = Date.now() - tRe;
      rec.rejoinRelayForwarded = rejoinFrame.data?.relay === true;
      pA2.send({ type: 'call:end', data: { callId } });
      await pB.next((m) => m.type === 'call:end' && m.data?.callId === callId, STEP_TIMEOUT, 'rejoin_end');
      await sleep(200);
      rec.activeAfterNull = (await api('/call/active', a.token)).json?.data?.call === null;
      rec.ok = rec.rejoinRelayForwarded && rec.activeAfterNull && peerReconn.type === 'call:peer-reconnecting';
    } catch (e) { rec.errors.push(String(e.message || e)); } finally { pA?.close(); pB?.close(); pA2?.close(); }
    out.rejoin_grace = rec;
    await sleep(200);
  }
  // 6) unauthorized WS
  {
    const rec = { ok: false };
    try {
      await rawConnect(`${GW}?deviceId=call-unauth&token=invalid.token.value`, 5000);
      rec.error = 'unexpected_connect_success';
    } catch (e) {
      rec.status = e.status ?? null; rec.error = String(e.message || e);
      rec.ok = e.status === 401 || String(e.message).includes('401');
    }
    out.unauthorized_ws = rec;
  }
  // 7) TURN credentials
  {
    const a = pick(0);
    const t = await api('/api/turn-credentials', a.token);
    const data = t.json || {};
    const servers = Array.isArray(data.iceServers) ? data.iceServers : [];
    const turn = servers.find((s) => Array.isArray(s.urls) && s.urls.some((u) => String(u).startsWith('turn')));
    const rec = {
      ok: t.status === 200 && servers.length >= 2 && !!turn && typeof turn.username === 'string' && /^\d+:\d+$/.test(turn.username?.split(':')?.[0] + ':' + turn.username?.split(':')?.[1]),
      status: t.status, ttl: data.ttl,
      iceServers: servers.map((s) => ({ urls: s.urls, hasCredential: !!s.credential, usernameShape: s.username ? s.username.replace(/^(\d+):(\d+)$/, '<expiry>:<userId>') : null })),
      credentialLength: turn?.credential ? String(turn.credential).length : 0,
    };
    out.turn_credentials = rec;
  }
  // 8) ring timeout + missed queue (30s)
  if (INCLUDE_TIMEOUT) {
    const a = pick(7), b = pick(8);
    const rec = { ok: false, errors: [] };
    let pA, pB;
    try {
      pA = await connectPeer(a, `call-rto-a-${a.id}`);
      pB = await connectPeer(b, `call-rto-b-${b.id}`);
      const callId = makeCallId(a, b);
      const t0 = Date.now();
      pA.send({ type: 'call:start', data: { callId, from: userObj(a), to: userObj(b), offer: makeOffer('rto'), callType: 'voice' } });
      await pB.next((m) => m.type === 'call:start' && m.data?.callId === callId, STEP_TIMEOUT, 'rto_b_start');
      const endFrame = await pB.next((m) => m.type === 'call:end' && m.data?.callId === callId, 40000, 'rto_b_end');
      rec.timeoutMs = Date.now() - t0;
      rec.endReason = endFrame.data?.reason;
      const missedFrame = await pB.next((m) => m.type === 'call:missed' && (m.data?.callId === callId || m.data?.callId === callId), 3000, 'rto_b_missed');
      rec.gotMissedFrame = !!missedFrame;
      await sleep(200);
      const missedApi = await api('/call/missed', b.token);
      const list = Array.isArray(missedApi.json?.data?.missed) ? missedApi.json.data.missed : [];
      rec.missedApiHasCall = list.some((x) => x?.callId === callId);
      rec.activeAfterNull = (await api('/call/active', a.token)).json?.data?.call === null;
      rec.ok = rec.endReason === 'timeout' && rec.gotMissedFrame && rec.missedApiHasCall && rec.activeAfterNull && rec.timeoutMs >= 25000;
    } catch (e) { rec.errors.push(String(e.message || e)); } finally { pA?.close(); pB?.close(); }
    out.ring_timeout_missed = rec;
    await sleep(200);
  }
  return out;
}

async function connectLoadPeers(pairs) {
  // 先建连所有两端，按 CONNECT_RATE 限速；失败单列
  const flat = [];
  for (let i = 0; i < pairs.length; i++) {
    flat.push({ idx: i, side: 'a', user: pairs[i][0], device: `call-load-${i}-a` });
    flat.push({ idx: i, side: 'b', user: pairs[i][1], device: `call-load-${i}-b` });
  }
  const connected = new Array(pairs.length).fill(null).map(() => ({ a: null, b: null }));
  const errors = {};
  const bump = (k) => { errors[k] = (errors[k] || 0) + 1; };
  let cursor = 0;
  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= flat.length) return;
      const item = flat[i];
      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const p = await connectPeer(item.user, item.device);
          p.role = item.side;
          connected[item.idx][item.side] = p;
          lastErr = null;
          break;
        } catch (e) { lastErr = e; await sleep(300); }
      }
      if (lastErr) bump(`connect:${lastErr.message || lastErr}`);
    }
  }
  const workers = Array.from({ length: Math.min(50, flat.length) }, () => worker());
  await Promise.all(workers);
  return { connected, errors };
}

async function loadTest(users) {
  const pairs = [];
  for (let i = 0; i < PAIRS; i++) {
    const a = users[USER_OFFSET + 2 * i];
    const b = users[USER_OFFSET + 2 * i + 1];
    if (!a || !b) throw new Error(`tokens 不足: 需要 ${USER_OFFSET + 2 * PAIRS}`);
    pairs.push([a, b]);
  }
  const startedAt = Date.now();
  const beforeEvents = await promCallEvents();
  const beforeActive = await prom('server_active_calls');
  const { connected, errors: connectErrors } = await connectLoadPeers(pairs);
  // 等网关完成 presence.Register + hub.Start，避免客户端 open 快于服务端注册导致首批 call:start 定向路由落空
  await sleep(parseInt(process.env.POST_CONNECT_WAIT_MS || '1200', 10));
  const tFlowStart = Date.now();
  const errs = { ...connectErrors };
  const bump = (k) => { errs[k] = (errs[k] || 0) + 1; };
  const stage = { startToCallee: [], acceptToCaller: [], iceAToB: [], iceBToA: [], endToCallee: [], lifecycleMs: [] };
  let okPairs = 0, failedPairs = 0, activeOkCount = 0, activeNullAfter = 0;
  let peakActiveProm = null;
  let tConnected = null, tFlowEnd = null;
  for (let round = 0; round < ROUNDS; round++) {
    const jobs = [];
    for (let i = 0; i < pairs.length; i++) {
      const pA = connected[i].a, pB = connected[i].b;
      if (!pA || !pB) { failedPairs++; continue; }
      jobs.push((async () => {
        const a = pairs[i][0], b = pairs[i][1];
        const callId = makeCallId(a, b);
        const rec = { ok: false };
        const tLife = Date.now();
        try {
          const t0 = Date.now();
          pA.send({ type: 'call:start', data: { callId, from: userObj(a), to: userObj(b), offer: makeOffer('load'), callType: CALL_TYPE } });
          await pB.next((m) => m.type === 'call:start' && m.data?.callId === callId, STEP_TIMEOUT, 'load_callee_start');
          stage.startToCallee.push(Date.now() - t0);
          const t1 = Date.now();
          pB.send({ type: 'call:accept', data: { callId, from: b.id, to: a.id, answer: makeAnswer('load') } });
          await pA.next((m) => m.type === 'call:accept' && m.data?.callId === callId, STEP_TIMEOUT, 'load_caller_accept');
          stage.acceptToCaller.push(Date.now() - t1);
          const t2 = Date.now();
          pA.send({ type: 'call:ice', data: { callId, candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 1234 typ host', sdpMid: '0', sdpMLineIndex: 0 } } });
          await pB.next((m) => m.type === 'call:ice' && m.data?.callId === callId, STEP_TIMEOUT, 'load_ice_ab');
          stage.iceAToB.push(Date.now() - t2);
          const t3 = Date.now();
          pB.send({ type: 'call:ice', data: { callId, candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 1234 typ host', sdpMid: '0', sdpMLineIndex: 0 } } });
          await pA.next((m) => m.type === 'call:ice' && m.data?.callId === callId, STEP_TIMEOUT, 'load_ice_ba');
          stage.iceBToA.push(Date.now() - t3);
          // 留存 connected 态，用于 active_calls 指标核对
          pA.__activeCallId = callId;
          rec.connected = true;
        } catch (e) {
          bump(`flow:${e.message || e}`);
          rec.error = String(e.message || e);
        }
        return { i, rec, callId, pA, pB, a, b, tLife };
      })());
    }
    const held = await Promise.all(jobs);
    const connectedPairs = held.filter((x) => x.rec.connected);
    tConnected = Date.now();
    if (HOLD_MS > 0) await sleep(HOLD_MS);
    // active_calls 可能受 Prometheus 15s 抓取延迟影响；长 HOLD 轮可得到有效采样
    peakActiveProm = await prom('server_active_calls');
    // 校验 active 数量（仅抽样首对与末对 REST，避免额外 HTTP 压力）
    if (connectedPairs.length) {
      const sample = [connectedPairs[0], connectedPairs[connectedPairs.length - 1]].filter(Boolean);
      for (const s of sample) {
        const act = await api('/call/active', s.a.token);
        if (act.json?.data?.call?.callId === s.callId) activeOkCount++;
      }
    }
    // 结束所有 connected 调用
    const ends = connectedPairs.map(async (s) => {
      const callId = s.callId;
      try {
        const tEnd = Date.now();
        s.pA.send({ type: 'call:end', data: { callId } });
        await s.pB.next((m) => m.type === 'call:end' && m.data?.callId === callId, STEP_TIMEOUT, 'load_callee_end');
        stage.endToCallee.push(Date.now() - tEnd);
        await sleep(100);
        const after = await api('/call/active', s.a.token);
        if (after.json?.data?.call === null) activeNullAfter++;
        s.rec.ok = true;
        okPairs++;
        stage.lifecycleMs.push(Date.now() - s.tLife);
      } catch (e) {
        bump(`end:${e.message || e}`);
        failedPairs++;
      }
    });
    await Promise.all(ends);
    tFlowEnd = Date.now();
  }
  await sleep(600);
  if (PROM_SETTLE_MS > 0) await sleep(PROM_SETTLE_MS);
  const afterEvents = await promCallEvents();
  const afterActive = await prom('server_active_calls');
  for (const pair of connected) {
    for (const p of Object.values(pair)) {
      if (p && typeof p.close === 'function') p.close();
    }
  }
  const eventsDelta = {};
  for (const k of new Set([...Object.keys(beforeEvents), ...Object.keys(afterEvents)])) {
    eventsDelta[k] = (afterEvents[k] ?? 0) - (beforeEvents[k] ?? 0);
  }
  const result = {
    params: { PAIRS, USER_OFFSET, ROUNDS, HOLD_MS, PROM_SETTLE_MS, CALL_TYPE, STEP_TIMEOUT },
    startedAt, endedAt: Date.now(),
    timeline: { tFlowStart, tConnected, tFlowEnd },
    okPairs, failedPairs, activeOkSamples: activeOkCount, activeNullAfter,
    peakActiveProm, beforeActive, afterActive,
    errors: errs,
    stagesMs: Object.fromEntries(Object.entries(stage).map(([k, v]) => [k, summarize(v)])),
    callEventsBefore: beforeEvents, callEventsAfter: afterEvents, callEventsDelta: eventsDelta,
  };
  return result;
}

async function main() {
  const users = loadCachedBenchUsers(USER_OFFSET + Math.max(2 * PAIRS, 12));
  if (!users) throw new Error('需要 BENCH_TOKENS_FILE');
  const result = {
    label: 'media_call_bench', mode: MODE,
    params: { BASE, GW, MODE, CALL_TYPE, PAIRS, USER_OFFSET, ROUNDS, HOLD_MS, CONNECT_RATE, INCLUDE_TIMEOUT },
    startedAt: Date.now(),
  };
  const promBefore = { activeCalls: await prom('server_active_calls'), callEvents: await promCallEvents() };
  if (MODE === 'matrix' || MODE === 'all') {
    result.matrix = await matrixTests(users);
  }
  if (MODE === 'load' || MODE === 'all') {
    result.load = await loadTest(users);
  }
  result.promBefore = promBefore;
  result.promAfter = { activeCalls: await prom('server_active_calls'), callEvents: await promCallEvents() };
  result.endedAt = Date.now();
  mkdirSync(OUT_DIR, { recursive: true });
  const path = join(OUT_DIR, process.env.OUT_FILE || 'media_call_bench.json');
  writeFileSync(path, JSON.stringify(result, null, 2));
  console.log('\n========== 1v1 通话信令结果 ==========');
  if (result.matrix) {
    for (const [k, v] of Object.entries(result.matrix)) {
      console.log(`  ${k}: ok=${v.ok}${v.errors?.length ? ' errors=' + JSON.stringify(v.errors) : ''}${v.busyType ? ' busyType=' + v.busyType : ''}${v.rejoinToPeerMs ? ' rejoinMs=' + v.rejoinToPeerMs : ''}${v.timeoutMs ? ' timeoutMs=' + v.timeoutMs : ''}`);
    }
  }
  if (result.load) {
    console.log(`  load: pairs=${PAIRS} ok=${result.load.okPairs} failed=${result.load.failedPairs} errors=${JSON.stringify(result.load.errors)}`);
    console.log(`  stages: startToCallee=${JSON.stringify(result.load.stagesMs.startToCallee)} acceptToCaller=${JSON.stringify(result.load.stagesMs.acceptToCaller)} endToCallee=${JSON.stringify(result.load.stagesMs.endToCallee)} lifecycle=${JSON.stringify(result.load.stagesMs.lifecycleMs)}`);
    console.log(`  activeCalls: before=${result.load.beforeActive} peak=${result.load.peakActiveProm} after=${result.load.afterActive} activeOkSamples=${result.load.activeOkSamples} activeNullAfter=${result.load.activeNullAfter}`);
    console.log(`  callEventsDelta=${JSON.stringify(result.load.callEventsDelta)}`);
  }
  console.log(`已写 ${path}`);
}
main().catch((e) => { console.error('[media-call] 失败:', e); process.exit(1); });
