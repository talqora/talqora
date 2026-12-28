#!/usr/bin/env node
// 多人会议（LiveKit 控制面：conf:* 信令、容量上限、并发建房/入会/结束）压测与功能回归。
// 真实 LiveKit 媒体面（WebRTC 发布/订阅）见 livekit-conference-e2e.mjs。
// 用法示例：
//   BASE=https://tujiang.tech GW=wss://tujiang.tech/ws PROM=http://127.0.0.1:19090 \
//   BENCH_TOKENS_FILE=/tmp/lt_media_tokens.json OUT_SUBDIR=26-12-28-生产媒体与群扇出补充压测 \
//   MODE=all ROOMS=6 PER_ROOM=16 node media-conference-bench.mjs
import WebSocket from 'ws';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { loadCachedBenchUsers } from './bench-token-cache.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(__dir, '..', 'docs', '监测设施', '服务器压测', process.env.OUT_SUBDIR || '26-12-28-生产媒体与群扇出补充压测', 'data');
const BASE = process.env.BASE || 'http://localhost:3007';
const GW = process.env.GW || 'ws://localhost:8090/ws';
const PROM = process.env.PROM || 'http://localhost:9090';
const MODE = process.env.MODE || 'all';
const ROOMS = parseInt(process.env.ROOMS || '6', 10);
const PER_ROOM = parseInt(process.env.PER_ROOM || '16', 10);
const HOLD_MS = parseInt(process.env.HOLD_MS || '1200', 10);
const PROM_SETTLE_MS = parseInt(process.env.PROM_SETTLE_MS || '0', 10);
const STEP_TIMEOUT = parseInt(process.env.STEP_TIMEOUT || '8000', 10);
const CONNECT_TIMEOUT = parseInt(process.env.CONNECT_TIMEOUT || '10000', 10);
const LK_KEY = process.env.LIVEKIT_API_KEY || '';
const LK_SECRET = process.env.LIVEKIT_API_SECRET || '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const userObj = (u) => ({ id: u.id, username: u.username, nickname: u.username, avatar: '' });
const groupId = (j) => 9000012 + j;
const groupUsers = (users, j) => users.slice(500 + 50 * j, 500 + 50 * j + 50);
const b64url = (b) => Buffer.from(b).toString('base64url');
function decodeJwt(token) {
  try {
    const [h, p] = token.split('.');
    return JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  } catch { return null; }
}
function summarize(arr) {
  const a = arr.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return { count: 0, p50: null, p95: null, p99: null, min: null, max: null };
  const q = (p) => a[Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1))];
  return { count: a.length, p50: q(50), p95: q(95), p99: q(99), min: a[0], max: a[a.length - 1] };
}
async function prom(query) {
  try {
    const r = await fetch(`${PROM}/api/v1/query?` + new URLSearchParams({ query }));
    const j = await r.json();
    const v = j?.data?.result?.[0]?.value?.[1];
    return v == null ? null : Number(v);
  } catch { return null; }
}
async function promVec(query) {
  try {
    const r = await fetch(`${PROM}/api/v1/query?` + new URLSearchParams({ query }));
    const j = await r.json();
    const out = {};
    for (const x of j?.data?.result || []) {
      const k = Object.entries(x.metric).filter(([kk]) => kk !== '__name__').map(([, v]) => v).join('|') || 'value';
      out[k] = Number(x.value[1]);
    }
    return out;
  } catch { return {}; }
}
async function callEvents() { return promVec('sum(server_call_events_total) by (event)'); }
function livekitAdminToken() {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iss: LK_KEY, nbf: now - 10, exp: now + 120, video: { roomAdmin: true, roomList: true, roomCreate: true, roomDelete: true } }));
  const sig = createHmac('sha256', LK_SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}
async function livekitRooms() {
  if (!LK_KEY || !LK_SECRET) return null;
  try {
    const r = await fetch(`${BASE}/livekit/twirp/livekit.RoomService/ListRooms`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${livekitAdminToken()}` }, body: '{}' });
    const j = await r.json().catch(() => null);
    return { status: r.status, rooms: (j?.rooms || []).map((x) => ({ sid: x.sid, name: x.name, numParticipants: x.numParticipants, numPublishers: x.numPublishers })) };
  } catch (e) { return { error: String(e.message || e) }; }
}
async function resetRoom(roomId) {
  if (!LK_KEY || !LK_SECRET || !roomId) return;
  try {
    await fetch(`${BASE}/livekit/twirp/livekit.RoomService/DeleteRoom`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${livekitAdminToken()}` }, body: JSON.stringify({ room: roomId }) });
  } catch { /* ignore */ }
}

class Peer {
  constructor(ws, user, device) {
    this.ws = ws; this.user = user; this.device = device; this.waiters = []; this.history = []; this.closed = false; this.all = [];
    ws.on('message', (d) => {
      let m; try { m = JSON.parse(String(d)); } catch { return; }
      this.all.push(m);
      for (let i = 0; i < this.waiters.length; i++) {
        const w = this.waiters[i];
        if (w.pred(m)) { this.waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(m); return; }
      }
      this.history.push(m);
      if (this.history.length > 400) this.history.shift();
    });
    ws.on('close', () => { this.closed = true; });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  next(pred, timeoutMs, label) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('ws_closed_before_wait'));
      for (let i = 0; i < this.history.length; i++) {
        if (pred(this.history[i])) { const [m] = this.history.splice(i, 1); return resolve(m); }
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
async function connectPeer(user, device) {
  const { ws, ms } = await rawConnect(`${GW}?deviceId=${encodeURIComponent(device)}&token=${encodeURIComponent(user.token)}`);
  const p = new Peer(ws, user, device); p.connectMs = ms; return p;
}

async function matrixTests(users) {
  const out = {};
  const g0 = groupUsers(users, 0);
  // 1) lifecycle video + token claims + nonmember + query/media-state/invite/end
  {
    const rec = { ok: false, errors: [] };
    let host, m1, non, extra;
    try {
      host = await connectPeer(g0[0], `cf-life-host-${g0[0].id}`);
      m1 = await connectPeer(g0[1], `cf-life-m1-${g0[1].id}`);
      non = await connectPeer(users[800], `cf-life-non-${users[800].id}`);
      const t0 = Date.now();
      host.send({ type: 'conf:start', data: { conversationId: `group_${groupId(0)}`, mediaType: 'video', user: userObj(g0[0]) } });
      const started = await host.next((m) => m.type === 'conf:started', STEP_TIMEOUT, 'host_conf_started');
      rec.startMs = Date.now() - t0;
      const d = started.data || {};
      const roomId = d.roomId; rec.roomId = roomId;
      const claims = decodeJwt(d.token || '');
      rec.token = {
        present: !!d.token, livekitUrl: d.livekitUrl,
        iss: claims?.iss, sub: claims?.sub, name: claims?.name,
        expMinusNbf: claims ? claims.exp - claims.nbf : null,
        video: claims?.video,
        validGrants: claims?.video?.roomJoin === true && claims?.video?.room === roomId && claims?.video?.canPublish === true && claims?.video?.canSubscribe === true && claims?.video?.canPublishData === true,
        identityMatches: claims?.sub === String(g0[0].id),
      };
      rec.selfParticipant = d.participants?.length === 1 && d.participants[0]?.user?.id === g0[0].id;
      // nonmember join / start
      non.send({ type: 'conf:join', data: { roomId, user: userObj(users[800]) } });
      const nonErr = await non.next((m) => m.type === 'conf:error', STEP_TIMEOUT, 'nonmember_join_error');
      rec.nonmemberJoinRejected = String(nonErr.message || '').includes('不在该群聊');
      non.send({ type: 'conf:start', data: { conversationId: `group_${groupId(0)}`, mediaType: 'video', user: userObj(users[800]) } });
      const nonErr2 = await non.next((m) => m.type === 'conf:error', STEP_TIMEOUT, 'nonmember_start_error');
      rec.nonmemberStartRejected = String(nonErr2.message || '').includes('不在该群聊');
      // member join
      m1.send({ type: 'conf:join', data: { roomId, user: userObj(g0[1]) } });
      const joined = await m1.next((m) => m.type === 'conf:joined', STEP_TIMEOUT, 'm1_conf_joined');
      rec.memberJoinMs = joined && joined.data ? null : null;
      rec.joinedParticipants = joined.data?.participants?.length;
      rec.joinTokenIdentityMatches = decodeJwt(joined.data?.token || '')?.sub === String(g0[1].id);
      const peerJoined = await host.next((m) => m.type === 'conf:peer-joined' && m.data?.roomId === roomId, STEP_TIMEOUT, 'host_peer_joined');
      rec.peerJoined = peerJoined.data?.participants?.length === 2;
      // query
      m1.send({ type: 'conf:query', data: { conversationId: `group_${groupId(0)}` } });
      const qs = await m1.next((m) => m.type === 'conf:room-state' && m.data?.active === true && m.data?.roomId === roomId && m.data?.participantCount === 2, STEP_TIMEOUT, 'conf_query');
      rec.queryActive = qs.data?.participantCount === 2 && qs.data?.hostId === g0[0].id && qs.data?.mediaType === 'video';
      // media-state
      m1.send({ type: 'conf:media-state', data: { roomId, audioMuted: true, videoOff: true } });
      const ps = await host.next((m) => m.type === 'conf:peer-state' && m.data?.roomId === roomId, STEP_TIMEOUT, 'peer_state');
      rec.mediaStateRelayed = ps.data?.userId === g0[1].id && ps.data?.audioMuted === true && ps.data?.videoOff === true;
      // invite -> broadcast room-state; 204 no response; verify host receives broadcast room-state
      host.send({ type: 'conf:invite', data: { roomId, userIds: [g0[1].id] } });
      await sleep(250);
      // second start same group by extra member -> conf:exists
      extra = await connectPeer(g0[2], `cf-life-extra-${g0[2].id}`);
      extra.send({ type: 'conf:start', data: { conversationId: `group_${groupId(0)}`, mediaType: 'video', user: userObj(g0[2]) } });
      const exists = await extra.next((m) => m.type === 'conf:exists', STEP_TIMEOUT, 'conf_exists');
      rec.secondStartExists = exists.data?.roomId === roomId;
      // non-host end rejected
      m1.send({ type: 'conf:end', data: { roomId } });
      const endErr = await m1.next((m) => m.type === 'conf:error' && String(m.message || '').includes('主持人'), STEP_TIMEOUT, 'nonhost_end_error');
      rec.nonHostEndRejected = true;
      // host end -> member receives conf:ended
      host.send({ type: 'conf:end', data: { roomId } });
      const ended = await m1.next((m) => m.type === 'conf:ended' && m.data?.roomId === roomId, STEP_TIMEOUT, 'conf_ended');
      rec.endedReason = ended.data?.reason || ended.data?.event || 'ended';
      // query after end inactive
      extra.send({ type: 'conf:query', data: { conversationId: `group_${groupId(0)}` } });
      const qAfter = await extra.next((m) => m.type === 'conf:room-state' && m.data?.conversationId === `group_${groupId(0)}` && m.data?.active === false, STEP_TIMEOUT, 'conf_query_after');
      rec.queryAfterInactive = qAfter.data?.active === false;
      rec.ok = rec.token.validGrants && rec.token.identityMatches && rec.selfParticipant && rec.nonmemberJoinRejected && rec.nonmemberStartRejected && rec.joinedParticipants === 2 && rec.peerJoined && rec.queryActive && rec.mediaStateRelayed && rec.secondStartExists && rec.nonHostEndRejected && rec.queryAfterInactive;
    } catch (e) { rec.errors.push(String(e.message || e)); } finally { host?.close(); m1?.close(); non?.close(); extra?.close(); }
    out.lifecycle_video = rec;
    await sleep(300);
  }
  // 2) video capacity 16 / 17th full -> leave -> join succeeds
  {
    const g = groupUsers(users, 1); // group 9000013 users 550..599
    const rec = { ok: false, errors: [] };
    const peers = [];
    try {
      const host = await connectPeer(g[0], `cf-capv-host-${g[0].id}`); peers.push(host);
      host.send({ type: 'conf:start', data: { conversationId: `group_${groupId(1)}`, mediaType: 'video', user: userObj(g[0]) } });
      const started = await host.next((m) => m.type === 'conf:started', STEP_TIMEOUT, 'vid_host');
      const roomId = started.data.roomId; rec.roomId = roomId;
      const joinFrames = [];
      for (let i = 1; i <= 15; i++) {
        const p = await connectPeer(g[i], `cf-capv-${i}-${g[i].id}`); peers.push(p);
        joinFrames.push(p);
      }
      // 15 concurrent joins -> total 16
      const joins = joinFrames.map(async (p, idx) => {
        const u = g[idx + 1];
        const t = Date.now();
        p.send({ type: 'conf:join', data: { roomId, user: userObj(u) } });
        const f = await p.next((m) => m.type === 'conf:joined' || m.type === 'conf:error', STEP_TIMEOUT, `capv_join_${idx}`);
        return { type: f.type, ms: Date.now() - t, msg: f.message };
      });
      const res16 = await Promise.all(joins);
      rec.joined16 = res16.filter((x) => x.type === 'conf:joined').length;
      rec.fullAt16 = res16.filter((x) => x.type === 'conf:error' && String(x.msg || '').includes('人数已满')).length;
      // 17th
      const p17 = await connectPeer(g[16], `cf-capv-17-${g[16].id}`); peers.push(p17);
      p17.send({ type: 'conf:join', data: { roomId, user: userObj(g[16]) } });
      const r17 = await p17.next((m) => m.type === 'conf:joined' || m.type === 'conf:error', STEP_TIMEOUT, 'capv_17');
      rec.seventeenthRejected = r17.type === 'conf:error' && String(r17.message || '').includes('人数已满');
      // one leaves (user g[1]) -> wait peer-left/host state; then 17th join succeeds
      joinFrames[0].send({ type: 'conf:leave', data: { roomId } });
      await sleep(400);
      p17.send({ type: 'conf:join', data: { roomId, user: userObj(g[16]) } });
      const r17b = await p17.next((m) => m.type === 'conf:joined' || m.type === 'conf:error', STEP_TIMEOUT, 'capv_17_after_leave');
      rec.seventeenthJoinedAfterLeave = r17b.type === 'conf:joined' && r17b.data?.participants?.length === 16;
      host.send({ type: 'conf:end', data: { roomId } });
      await sleep(500);
      rec.ok = rec.joined16 === 15 && rec.fullAt16 === 0 && rec.seventeenthRejected && rec.seventeenthJoinedAfterLeave;
    } catch (e) { rec.errors.push(String(e.message || e)); } finally { peers.forEach((p) => p.close()); }
    out.video_capacity = rec;
    await sleep(300);
  }
  // 3) voice capacity 30 / 31st full
  {
    const g = groupUsers(users, 2); // group 9000014 users 600..649
    const rec = { ok: false, errors: [] };
    const peers = [];
    try {
      const host = await connectPeer(g[0], `cf-capo-host-${g[0].id}`); peers.push(host);
      host.send({ type: 'conf:start', data: { conversationId: `group_${groupId(2)}`, mediaType: 'voice', user: userObj(g[0]) } });
      const started = await host.next((m) => m.type === 'conf:started', STEP_TIMEOUT, 'voice_host');
      const roomId = started.data.roomId; rec.roomId = roomId;
      const joinPeers = [];
      for (let i = 1; i <= 29; i++) { const p = await connectPeer(g[i], `cf-capo-${i}-${g[i].id}`); peers.push(p); joinPeers.push(p); }
      const joins = joinPeers.map(async (p, idx) => {
        p.send({ type: 'conf:join', data: { roomId, user: userObj(g[idx + 1]) } });
        const f = await p.next((m) => m.type === 'conf:joined' || m.type === 'conf:error', STEP_TIMEOUT, `capo_join_${idx}`);
        return { type: f.type, msg: f.message };
      });
      const r30 = await Promise.all(joins);
      rec.joined30 = r30.filter((x) => x.type === 'conf:joined').length;
      rec.fullAt30 = r30.filter((x) => x.type === 'conf:error' && String(x.msg || '').includes('人数已满')).length;
      const p31 = await connectPeer(g[30], `cf-capo-31-${g[30].id}`); peers.push(p31);
      p31.send({ type: 'conf:join', data: { roomId, user: userObj(g[30]) } });
      const r31 = await p31.next((m) => m.type === 'conf:joined' || m.type === 'conf:error', STEP_TIMEOUT, 'capo_31');
      rec.thirtyFirstRejected = r31.type === 'conf:error' && String(r31.message || '').includes('人数已满');
      host.send({ type: 'conf:end', data: { roomId } });
      await sleep(500);
      rec.ok = rec.joined30 === 29 && rec.fullAt30 === 0 && rec.thirtyFirstRejected;
    } catch (e) { rec.errors.push(String(e.message || e)); } finally { peers.forEach((p) => p.close()); }
    out.voice_capacity = rec;
    await sleep(300);
  }
  // 4) concurrent same-group start race -> 1 started, 4 exists
  {
    const g = groupUsers(users, 3); // 9000015
    const rec = { ok: false, errors: [] };
    const peers = [];
    try {
      for (let i = 0; i < 5; i++) { const p = await connectPeer(g[i], `cf-race-${i}-${g[i].id}`); peers.push(p); }
      const results = await Promise.all(peers.map(async (p, i) => {
        p.send({ type: 'conf:start', data: { conversationId: `group_${groupId(3)}`, mediaType: 'video', user: userObj(g[i]) } });
        const f = await p.next((m) => m.type === 'conf:started' || m.type === 'conf:exists' || m.type === 'conf:error', STEP_TIMEOUT, `race_${i}`);
        return { type: f.type, roomId: f.data?.roomId, hostId: f.data?.hostId, msg: f.message };
      }));
      rec.started = results.filter((x) => x.type === 'conf:started').length;
      rec.exists = results.filter((x) => x.type === 'conf:exists').length;
      rec.error = results.filter((x) => x.type === 'conf:error').length;
      const roomId = results.find((x) => x.type === 'conf:started')?.roomId;
      rec.uniqueRoomIds = new Set(results.filter((x) => x.roomId).map((x) => x.roomId)).size;
      const winnerIdx = results.findIndex((x) => x.type === 'conf:started');
      if (winnerIdx >= 0) {
        peers[winnerIdx].send({ type: 'conf:end', data: { roomId } });
        await sleep(400);
      }
      rec.ok = rec.started === 1 && rec.exists === 4 && rec.error === 0 && rec.uniqueRoomIds === 1;
    } catch (e) { rec.errors.push(String(e.message || e)); } finally { peers.forEach((p) => p.close()); }
    out.start_race = rec;
    await sleep(300);
  }
  // 5) call/conference mutual exclusion
  {
    const a = users[504], b = users[801], h = users[502], m = users[503]; // 504 in group 9000012; 801 非群成员
    const rec = { ok: false, errors: [] };
    let wa, wb, wh, wm;
    try {
      wa = await connectPeer(a, `cf-mutex-a-${a.id}`);
      wb = await connectPeer(b, `cf-mutex-b-${b.id}`);
      wh = await connectPeer(h, `cf-mutex-h-${h.id}`);
      wm = await connectPeer(m, `cf-mutex-m-${m.id}`);
      // active call -> conf:start rejected
      const callId = `call_${Math.min(a.id, b.id)}_${Math.max(a.id, b.id)}_${Date.now()}`;
      wa.send({ type: 'call:start', data: { callId, from: userObj(a), to: userObj(b), offer: { type: 'offer', sdp: 'v=0\r\n' }, callType: 'voice' } });
      await wb.next((x) => x.type === 'call:start' && x.data?.callId === callId, STEP_TIMEOUT, 'mutex_start');
      wb.send({ type: 'call:accept', data: { callId, from: b.id, to: a.id, answer: { type: 'answer', sdp: 'v=0\r\n' } } });
      await wa.next((x) => x.type === 'call:accept' && x.data?.callId === callId, STEP_TIMEOUT, 'mutex_accept');
      wa.send({ type: 'conf:start', data: { conversationId: 'group_9000012', mediaType: 'video', user: userObj(a) } });
      const err1 = await wa.next((x) => x.type === 'conf:error', STEP_TIMEOUT, 'call_blocks_conf');
      rec.callBlocksConf = String(err1.message || '').includes('通话中');
      wa.send({ type: 'call:end', data: { callId } });
      await wb.next((x) => x.type === 'call:end' && x.data?.callId === callId, STEP_TIMEOUT, 'mutex_end');
      await sleep(300);
      // active conf -> call:start rejected
      wh.send({ type: 'conf:start', data: { conversationId: 'group_9000012', mediaType: 'video', user: userObj(h) } });
      const st = await wh.next((x) => x.type === 'conf:started', STEP_TIMEOUT, 'mutex_conf_start');
      const roomId = st.data.roomId;
      wm.send({ type: 'conf:join', data: { roomId, user: userObj(m) } });
      await wm.next((x) => x.type === 'conf:joined', STEP_TIMEOUT, 'mutex_conf_join');
      wm.send({ type: 'call:start', data: { callId: `call_${m.id}_${a.id}_${Date.now()}`, from: userObj(m), to: userObj(a), offer: { type: 'offer', sdp: 'v=0\r\n' }, callType: 'voice' } });
      const err2 = await wm.next((x) => (x.type === 'call:error' || x.type === 'message.error'), STEP_TIMEOUT, 'conf_blocks_call');
      rec.confBlocksCall = String(err2.message || JSON.stringify(err2.data || '')).includes('会议中');
      wh.send({ type: 'conf:end', data: { roomId } });
      await sleep(400);
      rec.ok = rec.callBlocksConf && rec.confBlocksCall;
    } catch (e) { rec.errors.push(String(e.message || e)); } finally { wa?.close(); wb?.close(); wh?.close(); wm?.close(); }
    out.mutual_exclusion = rec;
    await sleep(300);
  }
  return out;
}

async function loadTest(users) {
  const params = { ROOMS, PER_ROOM, HOLD_MS, PROM_SETTLE_MS };
  const rooms = [];
  for (let j = 0; j < ROOMS; j++) rooms.push({ j, gid: groupId(j), members: groupUsers(users, j).slice(0, PER_ROOM) });
  const startedAt = Date.now();
  const beforeEvents = await callEvents();
  const lkBefore = await livekitRooms();
  const conns = [];
  const connectErrors = {};
  const bumpConnect = (k) => { connectErrors[k] = (connectErrors[k] || 0) + 1; };
  // 建连所有房间参与者
  for (const r of rooms) {
    r.peers = [];
    for (let i = 0; i < PER_ROOM; i++) {
      const u = r.members[i];
      try {
        const p = await connectPeer(u, `cf-load-${r.j}-${i}-${u.id}`);
        p.roleIndex = i;
        r.peers.push(p); conns.push(p);
      } catch (e) { bumpConnect(`connect:${e.message || e}`); r.peers.push(null); }
    }
  }
  const stage = { startMs: [], joinMs: [], endMs: [] };
  const errors = {};
  const bump = (k) => { errors[k] = (errors[k] || 0) + 1; };
  let roomsOk = 0, joinedTotal = 0, endedTotal = 0;
  await Promise.all(rooms.map(async (r) => {
    try {
      const host = r.peers[0];
      if (!host) throw new Error('no_host');
      const tStart = Date.now();
      host.send({ type: 'conf:start', data: { conversationId: `group_${r.gid}`, mediaType: 'video', user: userObj(r.members[0]) } });
      const started = await host.next((m) => m.type === 'conf:started', STEP_TIMEOUT, `room${r.j}_started`);
      stage.startMs.push(Date.now() - tStart);
      const roomId = started.data.roomId;
      r.roomId = roomId;
      const joinPromises = [];
      for (let i = 1; i < PER_ROOM; i++) {
        const p = r.peers[i];
        if (!p) { bump('missing_peer'); continue; }
        const u = r.members[i];
        joinPromises.push((async () => {
          const t = Date.now();
          try {
            p.send({ type: 'conf:join', data: { roomId, user: userObj(u) } });
            const f = await p.next((m) => m.type === 'conf:joined' && m.data?.roomId === roomId ? true : (m.type === 'conf:error' ? m : undefined), STEP_TIMEOUT, `room${r.j}_join_${i}`);
            if (f.type === 'conf:error') { bump(`join_error:${f.message || 'unknown'}`); return false; }
            stage.joinMs.push(Date.now() - t);
            return true;
          } catch (e) { bump(`join_timeout_or_err:${e.message || e}`); return false; }
        })());
      }
      const joinResults = await Promise.all(joinPromises);
      const joinedInRoom = 1 + joinResults.filter(Boolean).length;
      joinedTotal += joinedInRoom;
      r.joined = joinedInRoom;
      if (HOLD_MS > 0) await sleep(HOLD_MS);
      // host end
      const tEnd = Date.now();
      host.send({ type: 'conf:end', data: { roomId } });
      const waiters = r.peers.slice(1).filter(Boolean).map((p) => p.next((m) => m.type === 'conf:ended' && m.data?.roomId === roomId, STEP_TIMEOUT, `room${r.j}_ended`).catch(() => null));
      const endedFrames = await Promise.all(waiters);
      stage.endMs.push(Date.now() - tEnd);
      const endedCount = endedFrames.filter(Boolean).length;
      r.endedNotified = endedCount;
      endedTotal += endedCount;
      if (joinedInRoom === PER_ROOM && endedCount > 0) roomsOk++;
    } catch (e) { bump(`room:${e.message || e}`); }
  }));
  await sleep(500);
  for (const p of conns) p?.close();
  if (PROM_SETTLE_MS > 0) await sleep(PROM_SETTLE_MS);
  const afterEvents = await callEvents();
  const lkAfter = await livekitRooms();
  for (const r of rooms) if (r.roomId) await resetRoom(r.roomId);
  const evDelta = {};
  for (const k of new Set([...Object.keys(beforeEvents), ...Object.keys(afterEvents)])) evDelta[k] = (afterEvents[k] ?? 0) - (beforeEvents[k] ?? 0);
  return {
    params, startedAt, endedAt: Date.now(),
    roomsRequested: ROOMS, roomsOk, joinedTotal, expectedJoined: ROOMS * PER_ROOM, endedNotifications: endedTotal,
    errors: { ...connectErrors, ...errors },
    stagesMs: { start: summarize(stage.startMs), join: summarize(stage.joinMs), end: summarize(stage.endMs) },
    callEventsBefore: beforeEvents, callEventsAfter: afterEvents, callEventsDelta: evDelta,
    livekitRoomsBefore: lkBefore, livekitRoomsAfter: lkAfter,
  };
}

async function main() {
  const users = loadCachedBenchUsers(1000);
  if (!users) throw new Error('需要 BENCH_TOKENS_FILE(1000 用户)');
  const result = {
    label: 'media_conference_bench', mode: MODE,
    params: { BASE, GW, MODE, ROOMS, PER_ROOM, HOLD_MS, PROM_SETTLE_MS },
    startedAt: Date.now(),
    promBefore: { callEvents: await callEvents(), activeCalls: await prom('server_active_calls') },
  };
  if (MODE === 'matrix' || MODE === 'all') result.matrix = await matrixTests(users);
  if (MODE === 'load' || MODE === 'all') result.load = await loadTest(users);
  result.promAfter = { callEvents: await callEvents(), activeCalls: await prom('server_active_calls') };
  result.endedAt = Date.now();
  mkdirSync(OUT_DIR, { recursive: true });
  const path = join(OUT_DIR, process.env.OUT_FILE || 'media_conference_bench.json');
  writeFileSync(path, JSON.stringify(result, null, 2));
  console.log('\n========== 会议控制面结果 ==========');
  if (result.matrix) {
    for (const [k, v] of Object.entries(result.matrix)) {
      console.log(`  ${k}: ok=${v.ok}${v.errors?.length ? ' errors=' + JSON.stringify(v.errors) : ''}${v.joined30 ? ' joined30=' + v.joined30 : ''}${v.joined16 ? ' joined16=' + v.joined16 : ''}${v.started !== undefined ? ` started=${v.started} exists=${v.exists}` : ''}`);
    }
  }
  if (result.load) {
    console.log(`  load: roomsOk=${result.load.roomsOk}/${result.load.roomsRequested} joined=${result.load.joinedTotal}/${result.load.expectedJoined} errors=${JSON.stringify(result.load.errors)}`);
    console.log(`  stages: start=${JSON.stringify(result.load.stagesMs.start)} join=${JSON.stringify(result.load.stagesMs.join)} end=${JSON.stringify(result.load.stagesMs.end)}`);
    console.log(`  callEventsDelta=${JSON.stringify(result.load.callEventsDelta)}`);
    console.log(`  livekitRoomsBefore=${JSON.stringify(result.load.livekitRoomsBefore)} after=${JSON.stringify(result.load.livekitRoomsAfter)}`);
  }
  console.log(`已写 ${path}`);
}
main().catch((e) => { console.error('[media-conf] 失败:', e); process.exit(1); });
