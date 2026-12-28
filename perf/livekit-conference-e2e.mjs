#!/usr/bin/env node
// 多人会议真实媒体链路 E2E：生产 conf:* 信令获取 LiveKit 房间与 token → 多浏览器 Chrome（假媒体）
// 直连 wss://tujiang.tech/livekit 发布/订阅音视频，验证 SFU 媒体转发、远端帧、LiveKit RoomService 对账。
// 用法示例：
//   BASE=https://tujiang.tech GW=wss://tujiang.tech/ws BENCH_TOKENS_FILE=/tmp/lt_media_tokens.json \
//   LIVEKIT_API_KEY=... LIVEKIT_API_SECRET=... HOLD_MS=4000 OUT_SUBDIR=26-12-28-生产媒体与群扇出补充压测 \
//   MODES=video,voice node livekit-conference-e2e.mjs
import WebSocket from 'ws';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHmac } from 'node:crypto';

const __dir = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(__dir, '..', 'docs', '监测设施', '服务器压测', process.env.OUT_SUBDIR || '26-12-28-生产媒体与群扇出补充压测', 'data');
const BASE = process.env.BASE || 'https://tujiang.tech';
const GW = process.env.GW || 'wss://tujiang.tech/ws';
const MODES = (process.env.MODES || 'video,voice').split(',').map((x) => x.trim()).filter(Boolean);
const HOLD_MS = parseInt(process.env.HOLD_MS || '4000', 10);
const VIDEO_PARTICIPANTS = parseInt(process.env.VIDEO_PARTICIPANTS || '3', 10);
const VOICE_PARTICIPANTS = parseInt(process.env.VOICE_PARTICIPANTS || '2', 10);
const LK_KEY = process.env.LIVEKIT_API_KEY || '';
const LK_SECRET = process.env.LIVEKIT_API_SECRET || '';
const users = JSON.parse(readFileSync(process.env.BENCH_TOKENS_FILE || '/tmp/lt_media_tokens.json', 'utf8'));
const PW_MODULE = process.env.PLAYWRIGHT_MODULE || '/Users/jaytu/.npm/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs';
const { chromium } = await import(PW_MODULE);
const LK_UMD = readFileSync(join(__dir, '..', 'web', 'node_modules', 'livekit-client', 'dist', 'livekit-client.umd.js'), 'utf8');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const userObj = (u) => ({ id: u.id, username: u.username, nickname: u.username, avatar: '' });
const b64url = (b) => Buffer.from(b).toString('base64url');
function adminToken() {
  const now = Math.floor(Date.now() / 1000);
  const h = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const p = b64url(JSON.stringify({ iss: LK_KEY, nbf: now - 10, exp: now + 120, video: { roomAdmin: true, roomList: true, roomCreate: true, roomDelete: true } }));
  return `${h}.${p}.${createHmac('sha256', LK_SECRET).update(`${h}.${p}`).digest('base64url')}`;
}
async function lkCall(method, body) {
  if (!LK_KEY || !LK_SECRET) return { skipped: true };
  try {
    const r = await fetch(`${BASE}/livekit/twirp/livekit.RoomService/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken()}` }, body: JSON.stringify(body || {}) });
    return { status: r.status, json: await r.json().catch(() => null) };
  } catch (e) { return { error: String(e.message || e) }; }
}
async function listRooms() {
  const r = await lkCall('ListRooms', {});
  return r?.json?.rooms?.map((x) => ({ sid: x.sid, name: x.name, numParticipants: x.numParticipants, numPublishers: x.numPublishers })) || r;
}
async function listParticipants(room) {
  const r = await lkCall('ListParticipants', { room });
  return r?.json?.participants?.map((x) => ({ identity: x.identity, name: x.name, state: x.state, tracks: (x.tracks || []).map((t) => ({ sid: t.sid, type: t.type, muted: t.muted })) })) || r;
}

class Peer {
  constructor(ws, user, device) {
    this.ws = ws; this.user = user; this.device = device; this.waiters = []; this.history = [];
    ws.on('message', (d) => {
      let m; try { m = JSON.parse(String(d)); } catch { return; }
      for (let i = 0; i < this.waiters.length; i++) {
        const w = this.waiters[i];
        if (w.pred(m)) { this.waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(m); return; }
      }
      this.history.push(m); if (this.history.length > 120) this.history.shift();
    });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  next(pred, timeout, label) {
    return new Promise((resolve, reject) => {
      for (let i = 0; i < this.history.length; i++) if (pred(this.history[i])) { const [m] = this.history.splice(i, 1); return resolve(m); }
      const timer = setTimeout(() => { const idx = this.waiters.findIndex((w) => w.timer === timer); if (idx >= 0) this.waiters.splice(idx, 1); reject(new Error(`timeout:${label}`)); }, timeout);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}
async function connectWs(u, dev) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${GW}?deviceId=${encodeURIComponent(dev)}&token=${encodeURIComponent(u.token)}`);
    const t = setTimeout(() => { try { ws.terminate(); } catch { /* ignore */ } reject(new Error('ws_timeout')); }, 10000);
    ws.on('open', () => { clearTimeout(t); resolve(new Peer(ws, u, dev)); });
    ws.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}

const HTML = `<!doctype html><html><head><meta charset="utf-8"><title>livekit-media-e2e</title></head><body>
<div id="sink"></div>
<script src="https://tujiang.tech/livekit-client.umd.js"></script>
<script>
window.__lkState = 'idle';
window.__runLiveKit = async function(cfg) {
  const LK = window.LivekitClient;
  const out = { userId: cfg.userId, mediaType: cfg.mediaType, errors: [], remoteTracks: [], remoteVideo: [] };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let room, audioTrack, videoTrack;
  const elements = new Map();
  let finishResolve;
  const finishPromise = new Promise((r) => { finishResolve = r; });
  window.__lkFinish = () => { try { finishResolve(); } catch {} };
  try {
    room = new LK.Room({
      adaptiveStream: false,
      dynacast: false,
      videoCaptureDefaults: { resolution: { width: 320, height: 180, frameRate: 10 } },
      publishDefaults: { simulcast: false, videoEncoding: { maxBitrate: 150000, maxFramerate: 10 } },
      audioCaptureDefaults: { autoGainControl: true, echoCancellation: true, noiseSuppression: true },
    });
    out.roomEvents = [];
    room.on(LK.RoomEvent.Connected, () => { out.roomEvents.push('connected'); });
    room.on(LK.RoomEvent.Reconnecting, () => { out.roomEvents.push('reconnecting'); });
    room.on(LK.RoomEvent.Disconnected, (reason) => { out.roomEvents.push('disconnected:' + reason); });
    room.on(LK.RoomEvent.ParticipantConnected, (p) => { (out.timeline = out.timeline || []).push('participantConnected:' + p.identity); });
    room.on(LK.RoomEvent.ParticipantDisconnected, (p) => { (out.timeline = out.timeline || []).push('participantDisconnected:' + p.identity); });
    room.on(LK.RoomEvent.TrackSubscribed, (track, pub, participant) => {
      out.timeline = out.timeline || [];
      out.timeline.push('trackSubscribed:' + participant.identity + ':' + (track.kind || pub?.kind));
      let kind = track.kind || pub?.kind || 'unknown';
      try { if (track.mediaStreamTrack) kind = track.mediaStreamTrack.kind; } catch {}
      out.remoteTracks.push({ identity: participant.identity, kind, sid: pub?.trackSid, muted: !!pub?.isMuted });
      if (kind === 'video') {
        const el = document.createElement('video');
        el.autoplay = true; el.playsInline = true; el.muted = true; el.style.width = '160px'; el.style.height = '90px';
        track.attach(el);
        document.getElementById('sink').appendChild(el);
        el.play().catch(() => {});
        elements.set(participant.identity + ':video', el);
      } else if (kind === 'audio') {
        const el = document.createElement('audio');
        el.autoplay = true; el.muted = true;
        track.attach(el);
        document.getElementById('sink').appendChild(el);
        el.play().catch(() => {});
        elements.set(participant.identity + ':audio', el);
      }
    });
    await room.connect(cfg.url, cfg.token, { autoSubscribe: true });
    out.connected = true;
    out.roomName = room.name;
    out.localIdentity = room.localParticipant.identity;
    // 发布本地假媒体
    audioTrack = await LK.createLocalAudioTrack();
    await room.localParticipant.publishTrack(audioTrack);
    if (cfg.mediaType === 'video') {
      videoTrack = await LK.createLocalVideoTrack({ resolution: { width: 320, height: 180, frameRate: 10 } });
      await room.localParticipant.publishTrack(videoTrack, { videoEncoding: { maxBitrate: 150000, maxFramerate: 10 } });
    }
    out.publishedTracks = { audio: !!audioTrack, video: !!videoTrack };
    window.__lkState = 'published';
    // 等待所有远端及其轨道出现在 remoteParticipants / TrackSubscribed
    const expectedPeers = cfg.expectedPeers;
    const deadline = Date.now() + 16000;
    const allReady = () => {
      if (room.remoteParticipants.size < expectedPeers) return false;
      for (const p of room.remoteParticipants.values()) {
        let hasAudio = false, hasVideo = cfg.mediaType !== 'video';
        for (const pub of p.trackPublications.values()) {
          if (!pub.track) continue;
          const kind = pub.kind || pub.track.kind;
          if (kind === 'audio') hasAudio = true;
          if (kind === 'video') hasVideo = true;
        }
        if (!hasAudio || !hasVideo) return false;
      }
      return true;
    };
    while (Date.now() < deadline && !allReady()) await sleep(200);
    out.ready = allReady();
    out.readyPeers = room.remoteParticipants.size;
    out.readyAt = Date.now();
    window.__lkState = out.ready ? 'ready' : 'not_ready';
    // 由 Node 统一协调：所有参与者都 ready 后再保持 holdMs，并由 __lkFinish 统一释放
    await Promise.race([finishPromise, sleep(30000)]);
    out.peersAtFinish = room.remoteParticipants.size;
    // 采样远端视频播放帧 / 统计
    for (const [key, el] of elements.entries()) {
      if (key.endsWith(':video')) {
        const q = el.getVideoPlaybackQuality ? el.getVideoPlaybackQuality() : null;
        out.remoteVideo.push({ identity: key.split(':')[0], videoWidth: el.videoWidth, videoHeight: el.videoHeight, readyState: el.readyState, paused: el.paused, totalVideoFrames: q ? q.totalVideoFrames : null });
      }
    }
    const stats = { in: {}, out: {} };
    const addIn = (kind, s) => {
      const o = stats.in[kind] || { bytesReceived: 0, packetsReceived: 0, packetsLost: 0, framesDecoded: 0, tracks: 0 };
      o.bytesReceived += s.bytesReceived || 0; o.packetsReceived += s.packetsReceived || 0; o.packetsLost += s.packetsLost || 0; o.framesDecoded += s.framesDecoded || 0; o.tracks++;
      stats.in[kind] = o;
    };
    for (const p of room.remoteParticipants.values()) {
      for (const pub of p.trackPublications.values()) {
        if (!pub.track) continue;
        try {
          const rep = await pub.track.getRTCStatsReport();
          if (!rep) continue;
          rep.forEach((s) => { if (s.type === 'inbound-rtp') addIn(s.kind || pub.kind || 'unknown', s); });
        } catch (e) { out.errors.push('remoteStats:' + (e.message || e)); }
      }
    }
    for (const pub of room.localParticipant.trackPublications.values()) {
      if (!pub.track) continue;
      try {
        const rep = await pub.track.getRTCStatsReport();
        if (!rep) continue;
        rep.forEach((s) => {
          if (s.type === 'outbound-rtp') {
            const k = s.kind || pub.kind || 'unknown';
            const o = stats.out[k] || { bytesSent: 0, packetsSent: 0, framesEncoded: 0, tracks: 0 };
            o.bytesSent += s.bytesSent || 0; o.packetsSent += s.packetsSent || 0; o.framesEncoded += s.framesEncoded || 0; o.tracks++;
            stats.out[k] = o;
          }
        });
      } catch (e) { out.errors.push('localStats:' + (e.message || e)); }
    }
    out.remoteParticipants = [...room.remoteParticipants.values()].map((p) => ({ identity: p.identity, name: p.name, tracks: [...p.trackPublications.values()].map((pub) => ({ kind: pub.kind, sid: pub.trackSid, subscribed: !!pub.isSubscribed, muted: !!pub.isMuted })) }));
    out.stats = stats;
    const inAudio = stats.in.audio?.bytesReceived || 0;
    const inVideo = stats.in.video?.bytesReceived || 0;
    const videoOk = cfg.mediaType !== 'video' || (inVideo > 0 && out.remoteVideo.some((v) => (v.totalVideoFrames || 0) > 0 && v.videoWidth > 0));
    out.ok = out.connected && out.ready && inAudio > 0 && videoOk && out.errors.length === 0;
  } catch (e) {
    out.errors.push('fatal:' + (e.message || String(e))); out.ok = false;
  } finally {
    try { if (room) await room.disconnect(); } catch {}
    try { if (audioTrack) audioTrack.stop(); if (videoTrack) videoTrack.stop(); } catch {}
  }
  return out;
};
</script></body></html>`;

async function runMode(browser, mode, participantsCount, gid, userStart, holdMs) {
  const mediaType = mode;
  const participants = [];
  for (let i = 0; i < participantsCount; i++) participants.push({ user: users[userStart + i], idx: userStart + i });
  const conns = [];
  const wsErrors = [];
  for (let i = 0; i < participants.length; i++) {
    const p = participants[i];
    try { conns.push(await connectWs(p.user, `lk-ctrl-${mode}-${i}-${p.user.id}-${Date.now()}`)); } catch (e) { wsErrors.push(`ws_${i}:${e.message}`); conns.push(null); }
  }
  const result = { mode, gid, participants: participants.map((p) => ({ id: p.user.id, username: p.user.username })), wsErrors };
  if (conns.some((c) => !c)) { result.ok = false; conns.forEach((c) => c?.close()); return result; }
  try {
    const t0 = Date.now();
    conns[0].send({ type: 'conf:start', data: { conversationId: `group_${gid}`, mediaType, user: userObj(participants[0].user) } });
    const started = await conns[0].next((m) => m.type === 'conf:started', 10000, 'conf_started');
    const roomId = started.data.roomId;
    result.roomId = roomId; result.livekitUrl = started.data.livekitUrl;
    const media = [{ idx: 0, user: participants[0].user, token: started.data.token }];
    for (let i = 1; i < participants.length; i++) {
      conns[i].send({ type: 'conf:join', data: { roomId, user: userObj(participants[i].user) } });
      const joined = await conns[i].next((m) => m.type === 'conf:joined' || m.type === 'conf:error', 10000, `conf_join_${i}`);
      if (joined.type === 'conf:error') throw new Error(`conf_join_${i}:${joined.message}`);
      media.push({ idx: i, user: participants[i].user, token: joined.data.token });
    }
    result.signalingMs = Date.now() - t0;
    // 浏览器页面
    const contexts = [];
    const pages = [];
    const consoleErrors = [];
    for (let i = 0; i < media.length; i++) {
      const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 640, height: 480 } });
      await ctx.grantPermissions(['camera', 'microphone'], { origin: 'https://tujiang.tech' }).catch(() => {});
      await ctx.route('https://tujiang.tech/lk-e2e.html', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HTML }));
      await ctx.route('https://tujiang.tech/livekit-client.umd.js', (route) => route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body: LK_UMD }));
      const page = await ctx.newPage();
      page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`p${i}:${m.text().slice(0, 200)}`); });
      page.on('pageerror', (e) => consoleErrors.push(`p${i}:pageerror:${String(e).slice(0, 200)}`));
      await page.goto(`${BASE}/lk-e2e.html`, { waitUntil: 'load', timeout: 30000 });
      contexts.push(ctx); pages.push(page);
    }
    const evalPromises = pages.map((page, i) => page.evaluate((cfg) => window.__runLiveKit(cfg), {
      url: started.data.livekitUrl, token: media[i].token, mediaType, userId: media[i].user.id, expectedPeers: media.length - 1, holdMs,
    }));
    const readyStates = [];
    for (const page of pages) {
      try {
        await page.waitForFunction(() => window.__lkState === 'ready' || window.__lkState === 'not_ready', null, { timeout: 20000 });
        readyStates.push(await page.evaluate(() => window.__lkState));
      } catch (e) { readyStates.push('timeout'); }
    }
    result.readyStates = readyStates;
    if (holdMs > 0) await sleep(holdMs);
    // 所有参与者保持连接期间核对 LiveKit RoomService（若配置了 key）
    result.livekitDuring = { rooms: await listRooms(), participants: await listParticipants(roomId) };
    await Promise.all(pages.map((page) => page.evaluate(() => window.__lkFinish && window.__lkFinish()).catch(() => {})));
    const pageResults = await Promise.all(evalPromises);
    result.pageResults = pageResults.map((r, i) => ({ ...r, userId: media[i].user.id, username: media[i].user.username }));
    result.consoleErrors = consoleErrors;
    // 收尾：关闭浏览器/媒体，再结束控制面会议
    for (const ctx of contexts) await ctx.close().catch(() => {});
    conns[0].send({ type: 'conf:end', data: { roomId } });
    await sleep(600);
    result.livekitAfterEnd = { rooms: await listRooms(), participants: await listParticipants(roomId) };
    await lkCall('DeleteRoom', { room: roomId });
    result.ok = pageResults.every((x) => x.ok) && media.length === participantsCount;
  } catch (e) {
    result.errors = [...(result.errors || []), String(e.message || e)];
    result.ok = false;
  } finally {
    conns.forEach((c) => c?.close());
  }
  return result;
}

async function main() {
  const browser = await chromium.launch({
    channel: 'chrome', headless: true,
    args: ['--ignore-certificate-errors', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'],
  });
  const out = { label: 'livekit_conference_e2e', params: { BASE, MODES, HOLD_MS, VIDEO_PARTICIPANTS, VOICE_PARTICIPANTS, livekitAdminApi: !!(LK_KEY && LK_SECRET) }, startedAt: Date.now(), modes: {} };
  try {
    for (const mode of MODES) {
      const pc = mode === 'voice' ? VOICE_PARTICIPANTS : VIDEO_PARTICIPANTS;
      // video 用 group 9000012 / users 505..；voice 用 group 9000013 / users 555..（避免与上轮冲突）
      const gid = mode === 'voice' ? 9000013 : 9000012;
      const userStart = mode === 'voice' ? 555 : 505;
      console.log(`[lk-e2e] 运行 ${mode} (${pc} 人, group_${gid}) ...`);
      out.modes[mode] = await runMode(browser, mode, pc, gid, userStart, HOLD_MS);
      const r = out.modes[mode];
      console.log(`[lk-e2e] ${mode}: ok=${r.ok} room=${r.roomId} pages=${(r.pageResults || []).map((x) => `u${x.userId}:ok=${x.ok},peers=${x.remoteParticipants?.length},inA=${x.stats?.in?.audio?.bytesReceived || 0},inV=${x.stats?.in?.video?.bytesReceived || 0},frames=${(x.remoteVideo || []).map((v) => v.totalVideoFrames || 0).join('/')}`).join(' | ')} livekitDuring=${JSON.stringify(r.livekitDuring?.rooms)} errors=${JSON.stringify(r.errors || [])}`);
    }
  } finally {
    await browser.close();
  }
  out.endedAt = Date.now();
  mkdirSync(OUT_DIR, { recursive: true });
  const path = join(OUT_DIR, process.env.OUT_FILE || 'livekit_conference_e2e.json');
  writeFileSync(path, JSON.stringify(out, null, 2));
  console.log(`已写 ${path}`);
}
main().catch((e) => { console.error('[lk-e2e] 失败:', e); process.exit(1); });
