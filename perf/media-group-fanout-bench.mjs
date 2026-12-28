#!/usr/bin/env node
// 群扇出扩展压测：500 人大群全在线、在线/离线混合、6 群并发、@提及与多设备。
// 群/成员/会话由 SQL 预置（group_9000011: 500 人；group_9000012..9000017: 各 50 人）。
// 用法示例：
//   BASE=https://tujiang.tech GW=wss://tujiang.tech/ws PROM=http://127.0.0.1:19090 \
//   BENCH_TOKENS_FILE=/tmp/lt_media_tokens.json OUT_SUBDIR=26-12-28-生产媒体与群扇出补充压测 \
//   SCENARIOS=large_online,online_offline,multi_group,mention_multidevice node media-group-fanout-bench.mjs
import WebSocket from 'ws';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadCachedBenchUsers } from './bench-token-cache.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(__dir, '..', 'docs', '监测设施', '服务器压测', process.env.OUT_SUBDIR || '26-12-28-生产媒体与群扇出补充压测', 'data');
const BASE = process.env.BASE || 'http://localhost:3007';
const GW = process.env.GW || 'ws://localhost:8090/ws';
const PROM = process.env.PROM || 'http://localhost:9090';
const SCENARIOS = (process.env.SCENARIOS || 'large_online,online_offline,multi_group,mention_multidevice').split(',').map((x) => x.trim()).filter(Boolean);
const CONNECT_TIMEOUT = parseInt(process.env.CONNECT_TIMEOUT || '12000', 10);
const PROM_SETTLE_MS = parseInt(process.env.PROM_SETTLE_MS || '0', 10);
const LARGE_ROUNDS = parseInt(process.env.LARGE_ROUNDS || '10', 10);
const LARGE_INTERVAL = parseInt(process.env.LARGE_INTERVAL || '1200', 10);
const OFFLINE_ROUNDS = parseInt(process.env.OFFLINE_ROUNDS || '10', 10);
const OFFLINE_INTERVAL = parseInt(process.env.OFFLINE_INTERVAL || '800', 10);
const MULTI_ROUNDS = parseInt(process.env.MULTI_ROUNDS || '5', 10);
const MULTI_INTERVAL = parseInt(process.env.MULTI_INTERVAL || '500', 10);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function summarize(arr) {
  const a = arr.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return { count: 0, p50: null, p95: null, p99: null, min: null, max: null };
  const q = (p) => a[Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1))];
  return { count: a.length, p50: q(50), p95: q(95), p99: q(99), min: a[0], max: a[a.length - 1] };
}
async function promAt(query, timeSec) {
  try {
    const params = new URLSearchParams({ query });
    if (timeSec != null) params.set('time', String(timeSec));
    const r = await fetch(`${PROM}/api/v1/query?${params}`);
    const j = await r.json();
    const res = j?.data?.result || [];
    if (!res.length) return null;
    return res.reduce((s, x) => s + Number(x.value[1]), 0);
  } catch { return null; }
}
async function promGrouped(query, timeSec) {
  try {
    const params = new URLSearchParams({ query });
    if (timeSec != null) params.set('time', String(timeSec));
    const r = await fetch(`${PROM}/api/v1/query?${params}`);
    const j = await r.json();
    const out = {};
    for (const x of j?.data?.result || []) {
      const k = Object.entries(x.metric).filter(([k]) => k !== '__name__').map(([, v]) => v).join('|') || 'value';
      out[k] = Number(x.value[1]);
    }
    return out;
  } catch { return {}; }
}
const PROM_METRICS = [
  'sum(server_message_in_total)',
  'sum(server_message_out_total{result="ok"})',
  'sum(server_broadcast_recipients_count)',
  'sum(server_broadcast_recipients_sum)',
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
class Peer {
  constructor(ws, user, device, key, onFrame) {
    this.ws = ws; this.user = user; this.device = device; this.key = key; this.waiters = []; this.history = []; this.closed = false;
    ws.on('message', (d) => {
      let m; try { m = JSON.parse(String(d)); } catch { return; }
      if (onFrame) onFrame(this, m);
      for (let i = 0; i < this.waiters.length; i++) {
        const w = this.waiters[i];
        if (w.pred(m)) { this.waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(m); return; }
      }
      this.history.push(m);
      if (this.history.length > 40) this.history.shift();
    });
    ws.on('close', () => { this.closed = true; });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  next(pred, timeoutMs, label) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('ws_closed_before_wait'));
      for (let i = 0; i < this.history.length; i++) if (pred(this.history[i])) { const [m] = this.history.splice(i, 1); return resolve(m); }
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
async function connectAll(specs, onFrame, concurrency = 50) {
  const conns = []; const errors = {}; const times = [];
  const bump = (k) => { errors[k] = (errors[k] || 0) + 1; };
  let cursor = 0;
  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= specs.length) return;
      const s = specs[i];
      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const { ws, ms } = await rawConnect(`${GW}?deviceId=${encodeURIComponent(s.device)}&token=${encodeURIComponent(s.user.token)}`);
          times.push(ms);
          conns.push(new Peer(ws, s.user, s.device, s.key, onFrame));
          lastErr = null;
          break;
        } catch (e) { lastErr = e; await sleep(300); }
      }
      if (lastErr) bump(`connect:${lastErr.message || lastErr}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, specs.length) }, () => worker()));
  return { conns, errors, connectTimes: times };
}
async function waitUntil(fn, timeoutMs, poll = 50) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (fn()) return true; await sleep(poll); }
  return fn();
}

async function scenarioLargeOnline(users) {
  const groupId = 9000011;
  const conv = `group_${groupId}`;
  const prefix = `gf-big-${Date.now()}`;
  const scenario = { name: 'large_online', groupId, online: 500, offline: 0, rounds: LARGE_ROUNDS, intervalMs: LARGE_INTERVAL, startedAt: Date.now(), errors: {} };
  const onlineIdx = Array.from({ length: 500 }, (_, i) => i);
  const onlineSet = new Set(onlineIdx);
  const delivered = new Map(); // cid -> Map(idx -> count)
  const lastTs = new Map(); // cid -> Map(idx -> ts)
  const frames = { receiveMessage: 0, mention: 0, other: 0 };
  const onFrame = (conn, m) => {
    if (m.type === 'receiveMessage' && m.data?.conversationId === conv && String(m.data?.clientMsgId || '').startsWith(prefix)) {
      frames.receiveMessage++;
      const idx = conn.user.idx;
      const cid = m.data.clientMsgId;
      if (!delivered.has(cid)) { delivered.set(cid, new Map()); lastTs.set(cid, new Map()); }
      const dm = delivered.get(cid);
      dm.set(idx, (dm.get(idx) || 0) + 1);
      lastTs.get(cid).set(idx, Date.now());
    } else frames.other++;
  };
  const specs = onlineIdx.map((i) => ({ user: { ...users[i], idx: i }, device: `gf-big-${prefix}-${i}`, key: `u${i}` }));
  const { conns, errors, connectTimes } = await connectAll(specs, onFrame, 60);
  Object.assign(scenario.errors, errors);
  scenario.connected = conns.length;
  const byIdx = new Map(conns.map((c) => [c.user.idx, c]));
  const sender = byIdx.get(0);
  const ackMs = []; const sendAt = {}; const ackInfo = {};
  await sleep(1200);
  if (sender) {
    for (let r = 0; r < LARGE_ROUNDS; r++) {
      const cid = `${prefix}-${r}`;
      const t = Date.now(); sendAt[cid] = t;
      sender.send({ type: 'message.send', data: { clientMsgId: cid, conversationId: conv, content: `lt fanout large r${r}`, type: 'text' } });
      try {
        const ack = await sender.next((m) => m.type === 'message.ack' && m.data?.clientMsgId === cid, 8000, `ack_${r}`);
        ackMs.push(Date.now() - t); ackInfo[cid] = { seq: ack.data?.seq, serverMsgId: ack.data?.serverMsgId };
      } catch (e) { scenario.errors[`ack:${e.message || e}`] = (scenario.errors[`ack:${e.message || e}`] || 0) + 1; }
      await waitUntil(() => (delivered.get(cid)?.size || 0) >= onlineSet.size, 3000);
      const elapsed = Date.now() - t;
      if (elapsed < LARGE_INTERVAL) await sleep(LARGE_INTERVAL - elapsed);
    }
  }
  await sleep(1200);
  const rounds = [];
  let deliveredRounds = 0, missingTotal = 0, duplicates = 0;
  for (let r = 0; r < LARGE_ROUNDS; r++) {
    const cid = `${prefix}-${r}`;
    const dm = delivered.get(cid) || new Map();
    const tsMap = lastTs.get(cid) || new Map();
    const gotMembers = [...dm.keys()].filter((x) => dm.get(x) > 0);
    const dup = [...dm.values()].filter((v) => v > 1).length;
    duplicates += dup;
    const expected = onlineSet.size;
    const missing = expected - gotMembers.length;
    missingTotal += Math.max(0, missing);
    const times = [...tsMap.values()];
    const span = times.length ? Math.max(...times) - Math.min(...times) : null;
    const e2e = times.length ? Math.max(...times) - sendAt[cid] : null;
    const full = gotMembers.length >= expected;
    if (full) deliveredRounds++;
    rounds.push({ cid, expected, got: gotMembers.length, missing, duplicates: dup, senderReceived: gotMembers.includes(0), spanMs: span, e2eMs: e2e, ackMs: ackInfo[cid] ? null : null });
  }
  scenario.endedAt = Date.now();
  scenario.connectTimeMs = summarize(connectTimes);
  scenario.senderReceivedOwn = rounds.every((x) => x.senderReceived);
  scenario.deliveredRounds = deliveredRounds;
  scenario.missingTotal = missingTotal;
  scenario.duplicates = duplicates;
  scenario.fanoutSpanMs = summarize(rounds.map((x) => x.spanMs));
  scenario.fanoutE2EMs = summarize(rounds.map((x) => x.e2eMs));
  scenario.ackMs = summarize(ackMs);
  scenario.frames = frames;
  scenario.rounds = rounds;
  conns.forEach((c) => c.close());
  await sleep(500);
  return scenario;
}

async function scenarioOnlineOffline(users) {
  const groupId = 9000011, conv = `group_${groupId}`;
  const prefix = `gf-mix-${Date.now()}`;
  const onlineIdx = Array.from({ length: 100 }, (_, i) => i);
  const offlineIdx = Array.from({ length: 400 }, (_, i) => i + 100);
  const onlineSet = new Set(onlineIdx);
  const delivered = new Map(), lastTs = new Map();
  const frames = { receiveMessage: 0, other: 0 };
  const onFrame = (conn, m) => {
    if (m.type === 'receiveMessage' && m.data?.conversationId === conv && String(m.data?.clientMsgId || '').startsWith(prefix)) {
      frames.receiveMessage++;
      const cid = m.data.clientMsgId, idx = conn.user.idx;
      if (!delivered.has(cid)) { delivered.set(cid, new Map()); lastTs.set(cid, new Map()); }
      const dm = delivered.get(cid); dm.set(idx, (dm.get(idx) || 0) + 1); lastTs.get(cid).set(idx, Date.now());
    } else frames.other++;
  };
  const scenario = { name: 'online_offline', groupId, online: onlineIdx.length, offline: offlineIdx.length, rounds: OFFLINE_ROUNDS, intervalMs: OFFLINE_INTERVAL, startedAt: Date.now(), errors: {} };
  const specs = onlineIdx.map((i) => ({ user: { ...users[i], idx: i }, device: `gf-mix-${prefix}-${i}`, key: `u${i}` }));
  // 离线成员不建 WS，仅验证 REST 补拉与未误投
  const { conns, errors, connectTimes } = await connectAll(specs, onFrame, 60);
  Object.assign(scenario.errors, errors);
  scenario.connected = conns.length;
  const byIdx = new Map(conns.map((c) => [c.user.idx, c]));
  const sender = byIdx.get(0);
  const ackMs = []; const sendAt = {};
  await sleep(1200);
  if (sender) {
    for (let r = 0; r < OFFLINE_ROUNDS; r++) {
      const cid = `${prefix}-${r}`; const t = Date.now(); sendAt[cid] = t;
      sender.send({ type: 'message.send', data: { clientMsgId: cid, conversationId: conv, content: `lt fanout mix r${r}`, type: 'text' } });
      try { await sender.next((m) => m.type === 'message.ack' && m.data?.clientMsgId === cid, 8000, `ack_${r}`); ackMs.push(Date.now() - t); }
      catch (e) { scenario.errors[`ack:${e.message || e}`] = (scenario.errors[`ack:${e.message || e}`] || 0) + 1; }
      await waitUntil(() => (delivered.get(cid)?.size || 0) >= onlineSet.size, 3000);
      const elapsed = Date.now() - t;
      if (elapsed < OFFLINE_INTERVAL) await sleep(OFFLINE_INTERVAL - elapsed);
    }
  }
  await sleep(1000);
  const rounds = [];
  let deliveredRounds = 0, missingTotal = 0, duplicates = 0;
  for (let r = 0; r < OFFLINE_ROUNDS; r++) {
    const cid = `${prefix}-${r}`; const dm = delivered.get(cid) || new Map(); const tsMap = lastTs.get(cid) || new Map();
    const gotMembers = [...dm.keys()].filter((x) => dm.get(x) > 0);
    const dup = [...dm.values()].filter((v) => v > 1).length; duplicates += dup;
    const expected = onlineSet.size; const missing = expected - gotMembers.length; missingTotal += Math.max(0, missing);
    const times = [...tsMap.values()];
    const span = times.length ? Math.max(...times) - Math.min(...times) : null;
    const e2e = times.length ? Math.max(...times) - sendAt[cid] : null;
    if (gotMembers.length >= expected) deliveredRounds++;
    rounds.push({ expected, got: gotMembers.length, missing, duplicates: dup, senderReceived: gotMembers.includes(0), spanMs: span, e2eMs: e2e });
  }
  // 离线成员 REST 补拉
  const offlineUser = users[offlineIdx[0]];
  const tRest = Date.now();
  let restResult = { status: null, count: 0, hasAll: false, ms: null };
  try {
    const res = await fetch(`${BASE}/user/messages?conversationId=${conv}&limit=50`, { headers: { Authorization: `Bearer ${offlineUser.token}` } });
    const j = await res.json().catch(() => null);
    const list = Array.isArray(j?.data) ? j.data : [];
    const mine = list.filter((m) => String(m?.clientMsgId || '').startsWith(prefix));
    restResult = { status: res.status, count: mine.length, totalReturned: list.length, hasAll: mine.length >= OFFLINE_ROUNDS, ms: Date.now() - tRest };
  } catch (e) { restResult.error = String(e.message || e); }
  // 错误：被离线用户不应在在线连接集合中（结构上不存在）；检查 online delivered 无越界
  const outOfOnline = [...delivered.values()].some((dm) => [...dm.keys()].some((k) => !onlineSet.has(k)));
  scenario.endedAt = Date.now();
  scenario.connectTimeMs = summarize(connectTimes);
  scenario.deliveredRounds = deliveredRounds;
  scenario.missingTotal = missingTotal;
  scenario.duplicates = duplicates;
  scenario.fanoutSpanMs = summarize(rounds.map((x) => x.spanMs));
  scenario.fanoutE2EMs = summarize(rounds.map((x) => x.e2eMs));
  scenario.ackMs = summarize(ackMs);
  scenario.frames = frames;
  scenario.offlineRest = restResult;
  scenario.outOfOnlineDelivery = outOfOnline;
  scenario.rounds = rounds;
  conns.forEach((c) => c.close());
  await sleep(500);
  return scenario;
}

async function scenarioMultiGroup(users) {
  const prefix = `gf-multi-${Date.now()}`;
  const groups = [];
  for (let j = 0; j < 6; j++) {
    const gid = 9000012 + j;
    const members = [];
    for (let k = 0; k < 50; k++) {
      const idx = 500 + 50 * j + k;
      members.push({ ...users[idx], idx, gid, key: `g${j}-u${idx}` });
    }
    groups.push({ j, gid, conv: `group_${gid}`, members, delivered: new Map(), lastTs: new Map(), roundStats: [] });
  }
  const groupByUserIdx = new Map();
  groups.forEach((g) => g.members.forEach((m) => groupByUserIdx.set(m.idx, g)));
  const frames = { receiveMessage: 0, crossGroup: 0, other: 0 };
  const onFrame = (conn, m) => {
    if (m.type === 'receiveMessage' && String(m.data?.clientMsgId || '').startsWith(prefix)) {
      frames.receiveMessage++;
      const g = groupByUserIdx.get(conn.user.idx);
      if (!g || m.data.conversationId !== g.conv) { frames.crossGroup++; return; }
      const cid = m.data.clientMsgId;
      if (!g.delivered.has(cid)) { g.delivered.set(cid, new Map()); g.lastTs.set(cid, new Map()); }
      const dm = g.delivered.get(cid); dm.set(conn.user.idx, (dm.get(conn.user.idx) || 0) + 1); g.lastTs.get(cid).set(conn.user.idx, Date.now());
    } else frames.other++;
  };
  const scenario = { name: 'multi_group', groups: groups.length, membersPerGroup: 50, totalOnline: 300, rounds: MULTI_ROUNDS, intervalMs: MULTI_INTERVAL, startedAt: Date.now(), errors: {} };
  const specs = [];
  groups.forEach((g) => g.members.forEach((m) => specs.push({ user: m, device: `gf-multi-${prefix}-${g.j}-${m.idx}`, key: m.key })));
  const { conns, errors, connectTimes } = await connectAll(specs, onFrame, 60);
  Object.assign(scenario.errors, errors);
  scenario.connected = conns.length;
  const byIdx = new Map(conns.map((c) => [c.user.idx, c]));
  await sleep(1200);
  const sendAt = {};
  const sendPromises = [];
  for (let r = 0; r < MULTI_ROUNDS; r++) {
    for (const g of groups) {
      const sender = byIdx.get(g.members[0].idx);
      if (!sender) continue;
      const cid = `${prefix}-g${g.j}-r${r}`;
      sendAt[cid] = Date.now();
      sender.send({ type: 'message.send', data: { clientMsgId: cid, conversationId: g.conv, content: `lt multi g${g.j} r${r}`, type: 'text' } });
      sendPromises.push(sender.next((m) => m.type === 'message.ack' && m.data?.clientMsgId === cid, 8000, `ack_${cid}`).then((ack) => ({ cid, ok: true, seq: ack.data?.seq })).catch((e) => ({ cid, ok: false, err: String(e.message || e) })));
    }
    await waitUntil(() => groups.every((g) => {
      const cid = `${prefix}-g${g.j}-r${r}`;
      return (g.delivered.get(cid)?.size || 0) >= 50;
    }), 2500);
    if (MULTI_INTERVAL > 0) await sleep(MULTI_INTERVAL);
  }
  const acks = await Promise.all(sendPromises);
  await sleep(1000);
  let expectedTotal = 0, gotTotal = 0, missingTotal = 0, duplicates = 0, deliveredMessages = 0;
  for (const g of groups) {
    const perRound = [];
    for (let r = 0; r < MULTI_ROUNDS; r++) {
      const cid = `${prefix}-g${g.j}-r${r}`;
      const dm = g.delivered.get(cid) || new Map();
      const tsMap = g.lastTs.get(cid) || new Map();
      const got = [...dm.keys()].filter((x) => dm.get(x) > 0).length;
      const dup = [...dm.values()].filter((v) => v > 1).length;
      duplicates += dup; expectedTotal += 50; gotTotal += got; missingTotal += Math.max(0, 50 - got);
      if (got >= 50) deliveredMessages++;
      const times = [...tsMap.values()];
      perRound.push({ cid, got, missing: 50 - got, duplicates: dup, spanMs: times.length ? Math.max(...times) - Math.min(...times) : null, e2eMs: times.length ? Math.max(...times) - sendAt[cid] : null });
    }
    g.roundStats = perRound;
  }
  scenario.endedAt = Date.now();
  scenario.connectTimeMs = summarize(connectTimes);
  scenario.deliveredMessages = deliveredMessages;
  scenario.expectedMessages = MULTI_ROUNDS * 6;
  scenario.expectedDeliveries = expectedTotal;
  scenario.gotDeliveries = gotTotal;
  scenario.missingTotal = missingTotal;
  scenario.duplicates = duplicates;
  scenario.frames = frames;
  scenario.ackFail = acks.filter((x) => !x.ok).length;
  scenario.fanoutSpanMs = summarize(groups.flatMap((g) => g.roundStats.map((x) => x.spanMs)));
  scenario.fanoutE2EMs = summarize(groups.flatMap((g) => g.roundStats.map((x) => x.e2eMs)));
  scenario.groups = groups.map((g) => ({ gid: g.gid, emitted: MULTI_ROUNDS, delivered: g.roundStats.filter((x) => x.missing === 0).length }));
  conns.forEach((c) => c.close());
  await sleep(500);
  return scenario;
}

async function scenarioMentionMultiDevice(users) {
  const groupId = 9000011, conv = `group_${groupId}`;
  const prefix = `gf-mention-${Date.now()}`;
  const onlineIdx = Array.from({ length: 20 }, (_, i) => i); // 0..19
  const mentioned = [users[20].id, users[18].id, users[0].id]; // 20 离线，18 在线，0 在线且双设备；mentions 字段必须是用户 ID
  const mentionedIdx = [20, 18, 0];
  const recv = new Map(); const mentions = []; const frames = { receiveMessage: 0, mention: 0, other: 0 };
  const onFrame = (conn, m) => {
    if (m.type === 'receiveMessage' && m.data?.conversationId === conv && String(m.data?.clientMsgId || '').startsWith(prefix)) {
      frames.receiveMessage++;
      const cid = m.data.clientMsgId;
      if (!recv.has(cid)) recv.set(cid, []);
      recv.get(cid).push({ key: conn.key, idx: conn.user.idx, device: conn.device, ts: Date.now(), mentions: m.data?.mentions });
    } else if (m.type === 'mention' && m.data?.conversationId === conv) {
      frames.mention++;
      mentions.push({ key: conn.key, idx: conn.user.idx, device: conn.device, seq: m.data?.seq, serverMsgId: m.data?.serverMsgId, ts: Date.now() });
    } else frames.other++;
  };
  const specs = [];
  for (const i of onlineIdx) {
    specs.push({ user: { ...users[i], idx: i }, device: `gf-mention-${prefix}-u${i}`, key: `u${i}` });
    if (i === 0) specs.push({ user: { ...users[0], idx: 0 }, device: `gf-mention-${prefix}-u0-b`, key: `u0-b` });
  }
  const scenario = { name: 'mention_multidevice', groupId, onlineUsers: 20, onlineConnections: specs.length, mentioned, mentionedIdx, offlineUser: 20, startedAt: Date.now(), errors: {} };
  const { conns, errors, connectTimes } = await connectAll(specs, onFrame, 30);
  Object.assign(scenario.errors, errors);
  scenario.connected = conns.length;
  const byKey = new Map(conns.map((c) => [c.key, c]));
  const sender = byKey.get('u1');
  await sleep(1200);
  const cid = `${prefix}-0`;
  const t0 = Date.now();
  let ack = null, ackLatencyMs = null;
  if (sender) {
    sender.send({ type: 'message.send', data: { clientMsgId: cid, conversationId: conv, content: 'lt mention multi-device probe', type: 'text', mentions: mentioned } });
    try { ack = await sender.next((m) => m.type === 'message.ack' && m.data?.clientMsgId === cid, 8000, 'mention_ack'); ackLatencyMs = Date.now() - t0; }
    catch (e) { scenario.errors[`ack:${e.message || e}`] = 1; }
  }
  await waitUntil(() => (recv.get(cid)?.length || 0) >= onlineIdx.length, 3000);
  await sleep(1200);
  const rlist = recv.get(cid) || [];
  const recvKeys = new Set(rlist.map((x) => x.key));
  const recvIdxs = new Set(rlist.map((x) => x.idx));
  const mentionKeys = new Set(mentions.filter((x) => x.seq === ack?.data?.seq).map((x) => x.key));
  const mentionIdxs = new Set(mentions.filter((x) => x.seq === ack?.data?.seq).map((x) => x.idx));
  const offlineUser = users[20];
  let offlineMessages = { status: null, hasContent: false, count: 0 };
  try {
    const res = await fetch(`${BASE}/user/messages?conversationId=${conv}&limit=50`, { headers: { Authorization: `Bearer ${offlineUser.token}` } });
    const j = await res.json().catch(() => null);
    const list = Array.isArray(j?.data) ? j.data : [];
    const mine = list.filter((m) => m?.clientMsgId === cid);
    offlineMessages = { status: res.status, count: mine.length, hasContent: mine.some((m) => m?.content === 'lt mention multi-device probe') };
  } catch (e) { offlineMessages.error = String(e.message || e); }
  let offlineMentions = { status: null, list: null };
  try {
    const res = await fetch(`${BASE}/user/mentions`, { headers: { Authorization: `Bearer ${offlineUser.token}` } });
    const j = await res.json().catch(() => null);
    offlineMentions = { status: res.status, data: j?.data ?? j };
  } catch (e) { offlineMentions.error = String(e.message || e); }
  scenario.endedAt = Date.now();
  scenario.connectTimeMs = summarize(connectTimes);
  scenario.ackSeq = ack?.data?.seq; scenario.serverMsgId = ack?.data?.serverMsgId; scenario.ackMs = ackLatencyMs;
  scenario.receiveMessage = {
    frames: rlist.length, distinctUsers: recvIdxs.size, distinctConns: recvKeys.size,
    user0DevicesReceived: ['u0', 'u0-b'].filter((k) => recvKeys.has(k)),
    allOnlineUsersReceived: onlineIdx.every((i) => recvIdxs.has(i)),
    deliverE2EMs: rlist.length ? Math.max(...rlist.map((x) => x.ts)) - t0 : null,
  };
  scenario.mentionFrames = {
    total: mentions.length, seqMatched: mentions.filter((x) => x.seq === ack?.data?.seq).length,
    distinctUsers: [...mentionIdxs].sort((a, b) => a - b),
    connKeys: [...mentionKeys].sort(),
    user0DevicesMentioned: ['u0', 'u0-b'].filter((k) => mentionKeys.has(k)),
    offline20GotMention: mentionIdxs.has(20),
    nonMentioned2GotMention: mentionIdxs.has(2),
  };
  scenario.offlineRestMessages = offlineMessages;
  scenario.offlineMentionsApi = offlineMentions;
  scenario.frames = frames;
  scenario.ok = scenario.receiveMessage.allOnlineUsersReceived && scenario.receiveMessage.user0DevicesReceived.length === 2 &&
    mentionKeys.has('u18') && mentionKeys.has('u0') && !mentionKeys.has('u2') && !mentionIdxs.has(20) &&
    offlineMessages.hasContent;
  conns.forEach((c) => c.close());
  await sleep(500);
  return scenario;
}

async function main() {
  const users = loadCachedBenchUsers(1000);
  if (!users) throw new Error('需要 BENCH_TOKENS_FILE(1000 用户)');
  const result = { label: 'media_group_fanout_bench', scenariosRequested: SCENARIOS, params: { BASE, GW, SCENARIOS, LARGE_ROUNDS, LARGE_INTERVAL, OFFLINE_ROUNDS, OFFLINE_INTERVAL, MULTI_ROUNDS, MULTI_INTERVAL }, startedAt: Date.now(), scenarios: {}, promDeltas: {} };
  for (const s of SCENARIOS) {
    console.log(`[group-fanout] 开始场景 ${s} ...`);
    // 当前瞬时值（等上一场景的 Prom 抓取已稳定）：建连阶段不改变消息/下行计数器，可在场景前采样
    const beforeSnap = {};
    for (const q of PROM_METRICS) beforeSnap[q] = await promAt(q);
    if (s === 'large_online') result.scenarios[s] = await scenarioLargeOnline(users);
    else if (s === 'online_offline') result.scenarios[s] = await scenarioOnlineOffline(users);
    else if (s === 'multi_group') result.scenarios[s] = await scenarioMultiGroup(users);
    else if (s === 'mention_multidevice') result.scenarios[s] = await scenarioMentionMultiDevice(users);
    else { console.log('未知场景', s); continue; }
    const r = result.scenarios[s];
    // 每个场景后等待 Prom 抓取（生产 15s），避免相邻场景计数串窗
    if (PROM_SETTLE_MS > 0) await sleep(PROM_SETTLE_MS);
    const deltas = {};
    for (const q of PROM_METRICS) {
      const b = await promAt(q);
      deltas[q] = beforeSnap[q] != null && b != null ? +(b - beforeSnap[q]).toFixed(2) : null;
    }
    result.promDeltas[s] = deltas;
    console.log(`[group-fanout] ${s} 完成 connected=${r.connected} delivered=${r.deliveredRounds ?? r.deliveredMessages ?? (r.ok ? 'ok' : 'fail')}${Array.isArray(r.rounds) ? '/' + r.rounds.length : ''} missing=${r.missingTotal ?? ''} errors=${JSON.stringify(r.errors)}`);
    console.log(`    promDelta=${JSON.stringify(deltas)}`);
  }
  result.endedAt = Date.now();
  mkdirSync(OUT_DIR, { recursive: true });
  const path = join(OUT_DIR, process.env.OUT_FILE || 'media_group_fanout_bench.json');
  writeFileSync(path, JSON.stringify(result, null, 2));
  console.log('\n========== 群扇出扩展结果 ==========');
  for (const [name, sc] of Object.entries(result.scenarios)) {
    if (name === 'mention_multidevice') {
      console.log(`  ${name}: ok=${sc.ok} recvUsers=${sc.receiveMessage.distinctUsers}/${sc.onlineUsers} user0Devices=${sc.receiveMessage.user0DevicesReceived.length}/2 mentionUsers=${JSON.stringify(sc.mentionFrames.distinctUsers)} offlineRest=${JSON.stringify(sc.offlineRestMessages)}`);
    } else {
      console.log(`  ${name}: connected=${sc.connected} deliveredRounds=${sc.deliveredRounds}/${sc.rounds} missing=${sc.missingTotal} dup=${sc.duplicates} span p95=${sc.fanoutSpanMs?.p95}ms e2e p95=${sc.fanoutE2EMs?.p95}ms errors=${JSON.stringify(sc.errors)}`);
    }
    console.log(`    promDelta=${JSON.stringify(result.promDeltas[name])}`);
  }
  console.log(`已写 ${path}`);
}
main().catch((e) => { console.error('[group-fanout] 失败:', e); process.exit(1); });
