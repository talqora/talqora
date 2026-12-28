#!/usr/bin/env node
// 多人会议控制面分级压测（trace-off）：逐级提高并发房间数（每房 16 人视频满员）直到出现拐点/Cliff。
// 输入：BENCH_TOKENS_FILE（SQL 预置：group_9000012+j 成员 = users[j*16 .. j*16+15]）。
// 用法示例：
//   BASE=https://tujiang.tech GW=wss://tujiang.tech/ws BENCH_TOKENS_FILE=/tmp/lt_grade_tokens.json \
//   ROOM_LEVELS=6,12,24,36,48,60 PER_ROOM=16 node perf/media-conference-graded.mjs
import WebSocket from 'ws';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadCachedBenchUsers } from './bench-token-cache.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = process.env.OUT_DIR || join(__dir, '..', 'docs', '监测设施', '服务器压测', process.env.OUT_SUBDIR || '26-12-28-生产媒体与群扇出补充压测', 'data');
const BASE = process.env.BASE || 'https://tujiang.tech';
const GW = process.env.GW || 'wss://tujiang.tech/ws';
const PER_ROOM = parseInt(process.env.PER_ROOM || '16', 10);
const ROOM_LEVELS = (process.env.ROOM_LEVELS || '6,12,24,36,48,60').split(',').map((x) => parseInt(x.trim(), 10)).filter((x) => x > 0);
const HOLD_MS = parseInt(process.env.HOLD_MS || '1000', 10);
const GAP_MS = parseInt(process.env.GAP_MS || '1000', 10);
const STEP_TIMEOUT = parseInt(process.env.STEP_TIMEOUT || '20000', 10);
const CONNECT_TIMEOUT = parseInt(process.env.CONNECT_TIMEOUT || '12000', 10);
const CONNECT_CONCURRENCY = parseInt(process.env.CONNECT_CONCURRENCY || '80', 10);
const HEARTBEAT_MS = parseInt(process.env.HEARTBEAT_MS || '20000', 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const userObj = (u) => ({ id: u.id, username: u.username, nickname: u.username, avatar: '' });
const groupId = (j) => 9000012 + j;

function summarize(arr) {
  const a = arr.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return { count: 0, p50: null, p95: null, p99: null, min: null, max: null };
  const q = (p) => a[Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1))];
  return { count: a.length, p50: q(50), p95: q(95), p99: q(99), min: a[0], max: a[a.length - 1] };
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
class Peer {
  constructor(ws, user, device) {
    this.ws = ws; this.user = user; this.device = device;
    this.waiters = []; this.history = []; this.closed = false;
    ws.on('message', (d) => {
      let m; try { m = JSON.parse(String(d)); } catch { return; }
      for (let i = 0; i < this.waiters.length; i++) {
        const w = this.waiters[i];
        if (w.pred(m)) { this.waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(m); return; }
      }
      this.history.push(m);
      if (this.history.length > 80) this.history.shift();
    });
    const hb = setInterval(() => {
      if (this.closed) return;
      try { this.ws.send(JSON.stringify({ type: 'heartbeat', data: { lastDseq: 0 } })); } catch { /* ignore */ }
    }, HEARTBEAT_MS);
    ws.on('close', () => { clearInterval(hb); this.closed = true; });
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
async function connectPeer(user, device) {
  const { ws, ms } = await rawConnect(`${GW}?deviceId=${encodeURIComponent(device)}&token=${encodeURIComponent(user.token)}`);
  const p = new Peer(ws, user, device); p.connectMs = ms; return p;
}
async function connectAll(specs, concurrency, errors) {
  const out = new Array(specs.length).fill(null);
  const times = [];
  let cursor = 0;
  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= specs.length) return;
      const s = specs[i];
      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const p = await connectPeer(s.user, s.device);
          out[i] = p; times.push(p.connectMs); lastErr = null; break;
        } catch (e) { lastErr = e; await sleep(250); }
      }
      if (lastErr) { const k = `connect:${lastErr.message || lastErr}`; errors[k] = (errors[k] || 0) + 1; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, specs.length) }, () => worker()));
  return { peers: out, connectTimes: times };
}

async function main() {
  const maxRooms = Math.max(...ROOM_LEVELS);
  const users = loadCachedBenchUsers(maxRooms * PER_ROOM);
  if (!users) throw new Error('需要 BENCH_TOKENS_FILE');
  const result = {
    label: 'media_conference_graded',
    params: { BASE, GW, PER_ROOM, ROOM_LEVELS, HOLD_MS, STEP_TIMEOUT, CONNECT_CONCURRENCY, HEARTBEAT_MS },
    startedAt: Date.now(),
    levels: [],
  };
  for (let li = 0; li < ROOM_LEVELS.length; li++) {
    const numRooms = ROOM_LEVELS[li];
    const errors = {};
    const bump = (k) => { errors[k] = (errors[k] || 0) + 1; };
    const specs = [];
    for (let j = 0; j < numRooms; j++) {
      const members = users.slice(j * PER_ROOM, (j + 1) * PER_ROOM);
      for (let i = 0; i < PER_ROOM; i++) specs.push({ user: members[i], device: `cg-${Date.now()}-R${li}-j${j}-i${i}-${members[i].id}`, j, i });
    }
    const connectStart = Date.now();
    const { peers, connectTimes } = await connectAll(specs, CONNECT_CONCURRENCY, errors);
    const connectDone = Date.now();
    const peersOk = peers.filter(Boolean).length;
    await sleep(400);
    const rooms = [];
    for (let j = 0; j < numRooms; j++) rooms.push({ j, gid: groupId(j), peers: [] });
    for (let k = 0; k < specs.length; k++) rooms[specs[k].j].peers[specs[k].i] = peers[k];
    const stage = { startMs: [], joinMs: [], endMs: [], roomWallMs: [] };
    let roomsOk = 0, startedTotal = 0, joinedTotal = 0, endedTotal = 0;
    const tStart = Date.now();
    await Promise.all(rooms.map(async (r) => {
      const tRoom = Date.now();
      try {
        const host = r.peers[0];
        if (!host) throw new Error('no_host');
        const t0 = Date.now();
        host.send({ type: 'conf:start', data: { conversationId: `group_${r.gid}`, mediaType: 'video', user: userObj(host.user) } });
        const st = await host.next((m) => (m.type === 'conf:started' ? m : (m.type === 'conf:error' ? m : undefined)), STEP_TIMEOUT, `room${r.j}_start`);
        if (st.type === 'conf:error') { bump(`start_error:${st.message || 'unknown'}`); throw new Error('start_error'); }
        stage.startMs.push(Date.now() - t0);
        startedTotal++;
        const roomId = st.data?.roomId;
        r.roomId = roomId;
        const joinPromises = [];
        for (let i = 1; i < PER_ROOM; i++) {
          const p = r.peers[i];
          if (!p) { bump('missing_peer'); continue; }
          joinPromises.push((async () => {
            const tj = Date.now();
            try {
              p.send({ type: 'conf:join', data: { roomId, user: userObj(p.user) } });
              const f = await p.next((m) => (m.type === 'conf:joined' && m.data?.roomId === roomId ? m : (m.type === 'conf:error' ? m : undefined)), STEP_TIMEOUT, `room${r.j}_join_${i}`);
              if (f.type === 'conf:error') { bump(`join_error:${f.message || 'unknown'}`); return false; }
              stage.joinMs.push(Date.now() - tj);
              return true;
            } catch (e) { bump(`join_timeout_or_err:${e.message || e}`); return false; }
          })());
        }
        const joinRes = await Promise.all(joinPromises);
        const joinedInRoom = 1 + joinRes.filter(Boolean).length;
        r.joined = joinedInRoom; joinedTotal += joinedInRoom;
        if (HOLD_MS > 0) await sleep(HOLD_MS);
        const te = Date.now();
        host.send({ type: 'conf:end', data: { roomId } });
        const endedWaiters = r.peers.slice(1).filter(Boolean).map((p) => p.next((m) => m.type === 'conf:ended' && m.data?.roomId === roomId, STEP_TIMEOUT, `room${r.j}_ended`).catch(() => null));
        const endedFrames = await Promise.all(endedWaiters);
        stage.endMs.push(Date.now() - te);
        const endedCount = endedFrames.filter(Boolean).length;
        r.endedNotified = endedCount; endedTotal += endedCount;
        if (joinedInRoom === PER_ROOM) roomsOk++;
      } catch (e) { bump(`room:${e.message || e}`); }
      stage.roomWallMs.push(Date.now() - tRoom);
    }));
    // 给每房留一点收尾时间后统一断开
    await sleep(300);
    for (const p of peers) p?.close();
    const tEnd = Date.now();
    const level = {
      level: li + 1,
      rooms: numRooms,
      expectedParticipants: numRooms * PER_ROOM,
      connectedPeers: peersOk,
      connectMs: summarize(connectTimes),
      connectWallMs: connectDone - connectStart,
      tStart, tEnd, roomsOk, startedTotal, joinedTotal, endedTotal,
      errors,
      stagesMs: { start: summarize(stage.startMs), join: summarize(stage.joinMs), end: summarize(stage.endMs), roomWall: summarize(stage.roomWallMs) },
    };
    result.levels.push(level);
    console.log(`[grade-conf] L${li + 1} rooms=${numRooms} peers=${peersOk}/${numRooms * PER_ROOM} started=${startedTotal} joined=${joinedTotal}/${numRooms * PER_ROOM} endedNotified=${endedTotal} startP95=${level.stagesMs.start.p95}ms joinP50/P95/P99=${level.stagesMs.join.p50}/${level.stagesMs.join.p95}/${level.stagesMs.join.p99}ms endP95=${level.stagesMs.end.p95}ms wallP95=${level.stagesMs.roomWall.p95}ms connect=${level.connectMs.p95}ms errors=${JSON.stringify(errors)}`);
    if (GAP_MS > 0) await sleep(GAP_MS);
  }
  result.endedAt = Date.now();
  mkdirSync(OUT_DIR, { recursive: true });
  const path = join(OUT_DIR, process.env.OUT_FILE || 'media_conference_graded.json');
  writeFileSync(path, JSON.stringify(result, null, 2));
  console.log(`[grade-conf] done -> ${path}`);
  process.exit(0);
}
main().catch((e) => { console.error('[grade-conf] 失败:', e); process.exit(1); });
