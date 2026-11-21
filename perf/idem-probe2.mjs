#!/usr/bin/env node
// 幂等风暴探针 v2(诊断用):解释 C 报告里"~4% 消息发送失败"的来源。
//
// 与 v1 的差别:v1 用 `ws.once('message')`,**任意帧**都算这一轮结束;
// 而自聊会话里发送方自己也会收到 `receiveMessage` 下行帧,于是 v1 会提前进入下一轮,
// 造成同一 clientMsgId 两帧在途 —— gateway 对"同键在途"是静默丢弃(conn.go:187-192),
// 服务端则可能并发幂等竞争。v2 严格只认 ack/error,把"探针自身重叠"与"服务端缺陷"分开。
//
// 三种模式:
//   MODE=seq      严格顺序(等 ack 再发下一帧)          —— 基线,应 0 错误
//   MODE=dup2     同一连接背靠背两帧同键                —— 验 gateway 在途去重(静默丢弃)
//   MODE=dup2conn 两条连接同时发同键                    —— 绕过 gateway 去重,打 biz 幂等竞争
//
// 用法: OUT_SUBDIR=<期目录> MODE=seq N=300 node perf/idem-probe2.mjs <key>
import WebSocket from 'ws';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const __dir = dirname(fileURLToPath(import.meta.url));
const OUT_SUBDIR = process.env.OUT_SUBDIR;
const KEY = process.argv[2] || 'diag_idem_probe';
const MODE = (process.env.MODE || 'seq').toLowerCase();
const N = parseInt(process.env.N || '300', 10);
const ACK_WAIT_MS = parseInt(process.env.ACK_WAIT_MS || '5000', 10);
const BASE = process.env.BASE || 'http://localhost:3007';
const GW = process.env.GW || 'ws://localhost:8090/ws';
const PASSWORD = process.env.BENCH_PASSWORD || 'bench_pw_123456';
if (!OUT_SUBDIR) { console.error('必须设置 OUT_SUBDIR'); process.exit(1); }

async function login() {
  const post = async (p, b) => {
    const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  let r = await post('/api/login', { username: 'bench_user_0', password: PASSWORD });
  if (!r.json?.success) {
    await post('/api/register', { username: 'bench_user_0', email: 'bench_user_0@bench.local', password: PASSWORD });
    r = await post('/api/login', { username: 'bench_user_0', password: PASSWORD });
  }
  if (!r.json?.success) throw new Error('登录失败');
  return { id: Number(r.json.data.id), token: r.json.data.token };
}

// ---- 全局记账 ----
const errs = new Map();        // 错误类型 → 次数
const seqs = new Map();        // seq → ack 次数
const otherFrames = new Map(); // 其它帧类型 → 次数(诊断 v1 误判的关键)
let ack = 0, sent = 0, timeouts = 0;

// 等待"匹配某条件的 ack 或 error";不匹配的帧记账后丢弃,不结束本轮。
function waitFrame(pred, tag) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (how) => {
      if (settled) return;
      settled = true; clearTimeout(to);
      cleanup();
      resolve(how);
    };
    const to = setTimeout(() => { timeouts++; done('timeout'); }, ACK_WAIT_MS);
    const offs = [];
    const cleanup = () => offs.forEach((f) => f());
    for (const ws of connections) {
      const onMsg = (raw) => {
        let f; try { f = JSON.parse(String(raw)); } catch { return; }
        const type = f?.type;
        if (type === 'message.ack') {
          ack++; seqs.set(f.data?.seq, (seqs.get(f.data?.seq) || 0) + 1);
          if (pred(f)) done('ack');
        } else if (type === 'message.error') {
          const k = f.message || f.data?.message || 'error';
          errs.set(k, (errs.get(k) || 0) + 1);
          if (pred(f)) done('error');
        } else {
          otherFrames.set(type, (otherFrames.get(type) || 0) + 1);
        }
      };
      ws.on('message', onMsg);
      offs.push(() => ws.off('message', onMsg));
    }
  });
}

const connections = [];
async function connect(deviceId, token) {
  const ws = new WebSocket(`${GW}?deviceId=${deviceId}&token=${encodeURIComponent(token)}`);
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('连接超时')), 10000);
    ws.on('open', () => { clearTimeout(t); res(); });
    ws.on('error', (e) => rej(e));
  });
  return ws;
}

const frameOf = (cid, conv, text) => JSON.stringify({
  type: 'message.send',
  data: { clientMsgId: cid, conversationId: conv, content: text, type: 'text' },
});

const main = async () => {
  const user = await login();
  const conv = `single_${user.id}_${user.id}`;
  const baseCid = `idem2-${randomUUID()}`;

  const ws1 = await connect('idem-probe2-a', user.token);
  connections.push(ws1);
  if (MODE === 'dup2conn') {
    const ws2 = await connect('idem-probe2-b', user.token);
    connections.push(ws2);
  }

  const t0 = Date.now();
  if (MODE === 'dup2' || MODE === 'dup2conn') {
    for (let i = 0; i < N; i++) {
      const cid = `${baseCid}-${i}`;
      const pred = (f) => f?.data?.clientMsgId === cid;
      // 两帧同键:同一连接(gateway 在途去重命中)或两条连接(绕过去重,直达 biz 幂等竞争)
      const waits = [waitFrame(pred, 'a'), waitFrame(pred, 'b')];
      if (MODE === 'dup2') {
        ws1.send(frameOf(cid, conv, `dup2 #${i}.0`)); sent++;
        ws1.send(frameOf(cid, conv, `dup2 #${i}.1`)); sent++;
      } else {
        ws1.send(frameOf(cid, conv, `dup2c #${i}.0`)); sent++;
        connections[1].send(frameOf(cid, conv, `dup2c #${i}.1`)); sent++;
      }
      await Promise.all(waits);
    }
  } else {
    for (let i = 0; i < N; i++) {
      const p = waitFrame((f) => f?.data?.clientMsgId === baseCid, 'seq');
      ws1.send(frameOf(baseCid, conv, `seq #${i}`)); sent++;
      await p;
    }
  }
  const durMs = Date.now() - t0;
  connections.forEach((w) => w.close());

  const distinctSeqs = [...seqs.keys()].filter((k) => k != null);
  const doc = {
    key: KEY, at: new Date().toISOString(), mode: MODE,
    userId: user.id, conversationId: conv, clientMsgId: baseCid, requested: N, sent,
    ack, timeouts, errorFrames: [...errs.values()].reduce((a, b) => a + b, 0),
    errorTypes: Object.fromEntries(errs),
    otherFrameTypes: Object.fromEntries(otherFrames),
    distinctSeqCount: distinctSeqs.length,
    seqs: distinctSeqs.slice(0, 5),
    durMs,
  };
  const dir = join(__dir, '..', 'docs', '监测设施', '测试报告', OUT_SUBDIR, 'data');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${KEY}.json`), JSON.stringify(doc, null, 1));
  console.log(`[idem2] ${KEY} mode=${MODE} 发送=${sent} ack=${ack} 超时=${timeouts} 错误帧=${doc.errorFrames} 错误类型=${JSON.stringify(doc.errorTypes)} 其它帧=${JSON.stringify(doc.otherFrameTypes)} 不同seq=${distinctSeqs.length} 耗时=${durMs}ms`);
};
main().catch((e) => { console.error('[idem2] 失败', e); process.exit(1); });
