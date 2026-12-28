#!/usr/bin/env node
// 1v1 音视频真实媒体链路 E2E（浏览器 WebRTC + 生产网关信令 + STUN/TURN）。
// 两页 Chrome（假摄像头/麦克风）经真实 wss://tujiang.tech/ws 交换 call:start/accept/ice/end，
// 直接跑 RTCPeerConnection；MODES=normal,relay 分别验证 P2P/STUN 与 TURN relay-only 媒体连通。
// 用法示例：
//   BASE=https://tujiang.tech GW=wss://tujiang.tech/ws BENCH_TOKENS_FILE=/tmp/lt_media_tokens.json \
//   OUT_SUBDIR=26-12-28-生产媒体与群扇出补充压测 MODES=normal,relay node webrtc-p2p-e2e.mjs
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dir = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(__dir, '..', 'docs', '监测设施', '服务器压测', process.env.OUT_SUBDIR || '26-12-28-生产媒体与群扇出补充压测', 'data');
const BASE = process.env.BASE || 'https://tujiang.tech';
const MODES = (process.env.MODES || 'normal,relay').split(',').map((x) => x.trim()).filter(Boolean);
const CALL_TYPE = process.env.CALL_TYPE || 'video';
const HOLD_MS = parseInt(process.env.HOLD_MS || '3000', 10);
const CONNECT_TIMEOUT = parseInt(process.env.CONNECT_TIMEOUT || '20000', 10);
const users = JSON.parse(readFileSync(process.env.BENCH_TOKENS_FILE || '/tmp/lt_media_tokens.json', 'utf8'));
const A = users[parseInt(process.env.USER_INDEX_A || '820', 10)];
const B = users[parseInt(process.env.USER_INDEX_B || '821', 10)];

const PW_MODULE = process.env.PLAYWRIGHT_MODULE || '/Users/jaytu/.npm/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs';
const { chromium } = await import(PW_MODULE);

const HTML = `<!doctype html><html><head><meta charset="utf-8"><title>media-e2e</title></head><body>
<video id="remote" autoplay playsinline muted style="width:320px;height:180px;background:#000"></video>
<script>
window.__p2pState = 'idle';
window.__runP2P = async function(cfg) {
  const out = { role: cfg.role, callId: cfg.callId, userId: cfg.userId, peerId: cfg.peerId, errors: [], stages: {} };
  let ws, pc, localStream, remoteStream, ended = false;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const t0 = Date.now();
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: cfg.callType === 'video' ? { width: 320, height: 180, frameRate: 10 } : false });
    out.localMedia = { audioTracks: localStream.getAudioTracks().length, videoTracks: localStream.getVideoTracks().length };
    out.stages.getUserMediaMs = Date.now() - t0;
    pc = new RTCPeerConnection({ iceServers: cfg.iceServers || [], iceCandidatePoolSize: 0, iceTransportPolicy: cfg.forceRelay ? 'relay' : 'all' });
    for (const track of localStream.getTracks()) {
      const sender = pc.addTrack(track, localStream);
      if (track.kind === 'video' && sender && sender.setParameters) {
        try { const p = sender.getParameters(); if (!p.encodings || !p.encodings.length) p.encodings = [{}]; p.encodings[0].maxBitrate = 150000; await sender.setParameters(p); } catch (e) { out.errors.push('setBitrate:' + e.message); }
      }
    }
    out.candidateTypes = {};
    const pendingRemoteIce = [];
    pc.onicecandidate = (ev) => {
      if (!ev.candidate) return;
      const s = ev.candidate.candidate || '';
      const m = s.match(/ typ (host|srflx|relay)/);
      if (m) out.candidateTypes[m[1]] = (out.candidateTypes[m[1]] || 0) + 1;
      try { ws.send(JSON.stringify({ type: 'call:ice', data: { callId: cfg.callId, candidate: { candidate: s, sdpMid: ev.candidate.sdpMid, sdpMLineIndex: ev.candidate.sdpMLineIndex } } })); } catch {}
    };
    let connectedResolve;
    const connectedPromise = new Promise((r) => { connectedResolve = r; });
    pc.onconnectionstatechange = () => { out.stages.connectionState = pc.connectionState; if (pc.connectionState === 'connected') connectedResolve(true); if (pc.connectionState === 'failed') connectedResolve(false); };
    pc.oniceconnectionstatechange = () => { out.stages.iceConnectionState = pc.iceConnectionState; };
    remoteStream = new MediaStream();
    pc.ontrack = (ev) => {
      for (const tr of ev.streams[0] ? ev.streams[0].getTracks() : [ev.track]) { try { remoteStream.addTrack(tr); } catch {} }
      if (ev.track.kind === 'video') {
        const v = document.getElementById('remote'); v.srcObject = remoteStream;
      }
    };
    ws = new WebSocket(cfg.gw + '?deviceId=' + encodeURIComponent(cfg.device) + '&token=' + encodeURIComponent(cfg.token));
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws_error')); setTimeout(() => rej(new Error('ws_timeout')), 8000); });
    const remoteIce = async (c) => { try { if (pc.remoteDescription) await pc.addIceCandidate(c); else pendingRemoteIce.push(c); } catch (e) { out.errors.push('addIce:' + e.message); } };
    const flushIce = async () => { while (pendingRemoteIce.length) { const c = pendingRemoteIce.shift(); try { await pc.addIceCandidate(c); } catch (e) { out.errors.push('flushIce:' + e.message); } } };
    ws.onmessage = async (ev) => {
      let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.type === 'call:ice' && m.data && m.data.callId === cfg.callId) { await remoteIce(m.data.candidate); return; }
      if (cfg.role === 'callee' && m.type === 'call:start' && m.data && m.data.callId === cfg.callId) {
        try {
          await pc.setRemoteDescription(m.data.offer); await flushIce();
          const answer = await pc.createAnswer(); await pc.setLocalDescription(answer);
          ws.send(JSON.stringify({ type: 'call:accept', data: { callId: cfg.callId, from: cfg.userId, to: cfg.peerId, answer: { type: answer.type, sdp: answer.sdp } } }));
        } catch (e) { out.errors.push('callee_answer:' + e.message); }
        return;
      }
      if (cfg.role === 'caller' && m.type === 'call:accept' && m.data && m.data.callId === cfg.callId) {
        try { await pc.setRemoteDescription(m.data.answer); await flushIce(); } catch (e) { out.errors.push('caller_answer:' + e.message); }
        return;
      }
      if (m.type === 'call:end' && m.data && m.data.callId === cfg.callId) { ended = true; return; }
    };
    if (cfg.role === 'callee') {
      window.__p2pState = 'waiting';
    } else {
      const offer = await pc.createOffer(); await pc.setLocalDescription(offer);
      ws.send(JSON.stringify({ type: 'call:start', data: { callId: cfg.callId, from: { id: cfg.userId, username: cfg.username, nickname: cfg.username, avatar: '' }, to: { id: cfg.peerId, username: cfg.peerUsername, nickname: cfg.peerUsername, avatar: '' }, offer: { type: offer.type, sdp: offer.sdp }, callType: cfg.callType } }));
      window.__p2pState = 'caller_sent';
    }
    // 等 ICE 连接（或超时）；正常/relay 均需选中成功候选对
    const tConn = Date.now();
    await Promise.race([connectedPromise, sleep(12000)]);
    out.stages.connectMs = Date.now() - tConn;
    out.pcState = pc.connectionState;
    await sleep(cfg.holdMs || 3000);
    // 采集 WebRTC stats
    const stats = await pc.getStats();
    const cands = new Map();
    stats.forEach((s) => { if (s.type === 'local-candidate' || s.type === 'remote-candidate') cands.set(s.id, s); });
    let selected = null;
    stats.forEach((s) => {
      if (s.type === 'candidate-pair' && (s.nominated || s.state === 'succeeded')) {
        const local = cands.get(s.localCandidateId), remote = cands.get(s.remoteCandidateId);
        if (!selected || (s.bytesSent || 0) + (s.bytesReceived || 0) > 0) selected = { state: s.state, nominated: !!s.nominated, bytesSent: s.bytesSent, bytesReceived: s.bytesReceived, localType: local && local.candidateType, remoteType: remote && remote.candidateType, protocol: local && local.protocol, currentRoundTripTime: s.currentRoundTripTime };
      }
    });
    const rtp = { out: {}, in: {} };
    stats.forEach((s) => {
      if (s.type === 'outbound-rtp') {
        const k = s.kind || 'video';
        rtp.out[k] = { bytesSent: s.bytesSent, packetsSent: s.packetsSent, framesEncoded: s.framesEncoded, frameWidth: s.frameWidth, frameHeight: s.frameHeight };
      }
      if (s.type === 'inbound-rtp') {
        const k = s.kind || 'video';
        rtp.in[k] = { bytesReceived: s.bytesReceived, packetsReceived: s.packetsReceived, framesDecoded: s.framesDecoded, frameWidth: s.frameWidth, frameHeight: s.frameHeight, jitter: s.jitter, packetsLost: s.packetsLost };
      }
    });
    const v = document.getElementById('remote');
    out.videoElement = { videoWidth: v.videoWidth, videoHeight: v.videoHeight, readyState: v.readyState, paused: v.paused, totalVideoFrames: v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality().totalVideoFrames : null };
    out.selectedPair = selected;
    out.rtp = rtp;
    out.remoteTracks = remoteStream.getTracks().map((t) => ({ kind: t.kind, enabled: t.enabled, muted: t.muted, readyState: t.readyState }));
    out.connected = pc.connectionState === 'connected' && !!selected;
    const mediaFlow = !!rtp.in.audio && rtp.in.audio.bytesReceived > 0 && (!cfg.callType || cfg.callType !== 'video' || (rtp.in.video && rtp.in.video.bytesReceived > 0 && (rtp.in.video.framesDecoded || 0) > 0));
    out.mediaFlow = mediaFlow;
    out.ok = out.connected && mediaFlow && out.errors.length === 0;
    if (cfg.role === 'caller') {
      try { ws.send(JSON.stringify({ type: 'call:end', data: { callId: cfg.callId } })); } catch {}
      await sleep(250);
    }
  } catch (e) {
    out.errors.push('fatal:' + (e.message || String(e)));
    out.ok = false;
  } finally {
    try { if (ws) ws.close(); } catch {}
    try { if (pc) pc.close(); } catch {}
    try { if (localStream) localStream.getTracks().forEach((t) => t.stop()); } catch {}
    out.doneAt = Date.now();
    out.endedSignal = ended;
  }
  return out;
};
</script></body></html>`;

async function getTurnCreds(token) {
  const r = await fetch(`${BASE}/api/turn-credentials`, { headers: { Authorization: `Bearer ${token}` } });
  const j = await r.json().catch(() => null);
  return j?.iceServers || [];
}

async function runMode(browser, mode) {
  const callType = CALL_TYPE;
  const callId = `call_${A.id}_${B.id}_${Date.now()}`;
  const forceRelay = mode === 'relay';
  const ctxA = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 800, height: 600 } });
  const ctxB = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 800, height: 600 } });
  await ctxA.grantPermissions(['camera', 'microphone'], { origin: 'https://tujiang.tech' }).catch(() => {});
  await ctxB.grantPermissions(['camera', 'microphone'], { origin: 'https://tujiang.tech' }).catch(() => {});
  for (const ctx of [ctxA, ctxB]) {
    await ctx.route('https://tujiang.tech/media-e2e.html', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HTML }));
  }
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  const consoleErrors = [];
  for (const [label, p] of [['A', pageA], ['B', pageB]]) {
    p.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${label}:${m.text().slice(0, 200)}`); });
    p.on('pageerror', (e) => consoleErrors.push(`${label}:pageerror:${String(e).slice(0, 200)}`));
  }
  await pageA.goto(`${BASE}/media-e2e.html`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await pageB.goto(`${BASE}/media-e2e.html`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  const iceServersA = await getTurnCreds(A.token);
  const iceServersB = await getTurnCreds(B.token);
  const baseCfg = { gw: (process.env.GW || 'wss://tujiang.tech/ws'), callId, callType, forceRelay, holdMs: HOLD_MS };
  const calleeCfg = { ...baseCfg, role: 'callee', userId: B.id, username: B.username, peerId: A.id, peerUsername: A.username, token: B.token, device: `webrtc-${mode}-b-${Date.now()}`, iceServers: iceServersB };
  const callerCfg = { ...baseCfg, role: 'caller', userId: A.id, username: A.username, peerId: B.id, peerUsername: B.username, token: A.token, device: `webrtc-${mode}-a-${Date.now()}`, iceServers: iceServersA };
  const t0 = Date.now();
  const calleePromise = pageB.evaluate((cfg) => window.__runP2P(cfg), calleeCfg);
  await pageB.waitForFunction(() => window.__p2pState === 'waiting', null, { timeout: 10000 }).catch(() => {});
  const callerPromise = pageA.evaluate((cfg) => window.__runP2P(cfg), callerCfg);
  const [calleeRes, callerRes] = await Promise.all([calleePromise, callerPromise]);
  const durationMs = Date.now() - t0;
  const result = {
    mode, callType, forceRelay, callId,
    turnConfigured: iceServersA.length > 0 && iceServersA.some((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]).some((u) => String(u).startsWith('turn'))),
    caller: callerRes, callee: calleeRes, durationMs, consoleErrors,
    ok: !!callerRes.ok && !!calleeRes.ok,
  };
  await ctxA.close(); await ctxB.close();
  return result;
}

async function main() {
  const browser = await chromium.launch({
    channel: 'chrome', headless: true,
    args: ['--ignore-certificate-errors', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'],
  });
  const out = { label: 'webrtc_p2p_e2e', params: { BASE, MODES, CALL_TYPE, HOLD_MS, userA: A.id, userB: B.id }, startedAt: Date.now(), modes: {} };
  try {
    for (const mode of MODES) {
      console.log(`[p2p-e2e] 运行 ${mode} ...`);
      out.modes[mode] = await runMode(browser, mode);
      const r = out.modes[mode];
      console.log(`[p2p-e2e] ${mode}: ok=${r.ok} callerOk=${r.caller?.ok} calleeOk=${r.callee?.ok} pair=${JSON.stringify(r.caller?.selectedPair)} callerIn=${JSON.stringify(r.caller?.rtp?.in)} calleeIn=${JSON.stringify(r.callee?.rtp?.in)} errors=${JSON.stringify([...(r.caller?.errors || []), ...(r.callee?.errors || [])])}`);
    }
  } finally {
    await browser.close();
  }
  out.endedAt = Date.now();
  mkdirSync(OUT_DIR, { recursive: true });
  const path = join(OUT_DIR, process.env.OUT_FILE || 'webrtc_p2p_e2e.json');
  writeFileSync(path, JSON.stringify(out, null, 2));
  console.log(`已写 ${path}`);
}
main().catch((e) => { console.error('[p2p-e2e] 失败:', e); process.exit(1); });
