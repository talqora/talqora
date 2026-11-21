#!/usr/bin/env node
// 幂等探针(方向C 判据 3):同一 clientMsgId 连发 N 次,验证
//   ① 只产生 1 条消息(库行数=1)
//   ② seq 只 +1(所有 ack 返回同一个 seq)
//   ③ 不产生 429/5xx 类错误
//
// 用法: OUT_SUBDIR=<期目录> N=1000 node perf/idem-probe.mjs <key>
// 说明:自聊会话 single_<id>_<id>(无需对端);每次发送都是一帧真实 message.send,
//      服务端按幂等键去重;客户端仍会收到 ack(带首次 seq)。
import WebSocket from 'ws';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const __dir = dirname(fileURLToPath(import.meta.url));
const OUT_SUBDIR = process.env.OUT_SUBDIR;
const KEY = process.argv[2] || 's16_idem_probe';
if (!OUT_SUBDIR) { console.error('必须设置 OUT_SUBDIR'); process.exit(1); }
const BASE = process.env.BASE || 'http://localhost:3007';
const GW = process.env.GW || 'ws://localhost:8090/ws';
const N = parseInt(process.env.N || '1000', 10);
const PASSWORD = process.env.BENCH_PASSWORD || 'bench_pw_123456';
const TIMEOUT_MS = parseInt(process.env.TIMEOUT_MS || '30000', 10);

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

const main = async () => {
  const user = await login();
  const conv = `single_${user.id}_${user.id}`;   // 自聊,避免依赖对端在线
  const clientMsgId = `idem-${randomUUID()}`;
  const seqs = new Map();
  const errs = new Map();
  let ack = 0;
  let sent = 0;

  // 顺序发送:发一条等一条的 ack。
  // 不能一次灌 N 帧 —— gateway 对"同 clientMsgId 在途"是**静默丢弃**(conn.go:187-192,
  // 背压设计),一次灌 1000 帧只有 1 帧会进 biz,测不到服务端幂等。
  const ws = new WebSocket(`${GW}?deviceId=idem-probe&token=${encodeURIComponent(user.token)}`);
  const waitOpen = new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('连接超时')), 10000);
    ws.on('open', () => { clearTimeout(t); res(); });
    ws.on('error', (e) => rej(e));
  });
  await waitOpen;

  for (let i = 0; i < N; i++) {
    const done = new Promise((resolve) => {
      let settled = false;
      const to = setTimeout(() => { if (!settled) { settled = true; errs.set('ack_timeout', (errs.get('ack_timeout') || 0) + 1); resolve(); } }, 5000);
      ws.once('message', (raw) => {
        let f; try { f = JSON.parse(String(raw)); } catch { return; }
        if (f?.type === 'message.ack') {
          ack++;
          seqs.set(f.data?.seq, (seqs.get(f.data?.seq) || 0) + 1);
        } else if (f?.type === 'message.error') {
          const k = f.message || f.data?.message || 'error';
          errs.set(k, (errs.get(k) || 0) + 1);
        }
        if (!settled) { settled = true; clearTimeout(to); resolve(); }
      });
    });
    ws.send(JSON.stringify({
      type: 'message.send',
      data: { clientMsgId, conversationId: conv, content: `idem probe #${i}`, type: 'text' },
    }));
    sent++;
    await done;
  }
  ws.close();

  const distinctSeqs = [...seqs.keys()].filter((k) => k != null).sort((a, b) => a - b);
  const doc = {
    key: KEY, at: new Date().toISOString(), mode: 'sequential',
    userId: user.id, conversationId: conv, clientMsgId, requested: N, sent,
    ack, errorFrames: [...errs.entries()].reduce((a, [, c]) => a + c, 0),
    errorTypes: Object.fromEntries(errs),
    distinctSeqCount: distinctSeqs.length,
    seqs: distinctSeqs.slice(0, 5),
    ackPerSeq: Object.fromEntries([...seqs.entries()].slice(0, 5)),
  };
  const dir = join(__dir, '..', 'docs', '监测设施', '测试报告', OUT_SUBDIR, 'data');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${KEY}.json`), JSON.stringify(doc, null, 1));
  console.log(`[idem] ${KEY} 发送=${sent} ack=${ack} 错误帧=${doc.errorFrames} 错误类型=${JSON.stringify(doc.errorTypes)} 不同seq=${doc.distinctSeqCount} seq=${doc.seqs} conv=${conv} cmid=${clientMsgId}`);
  console.log(`[idem] 已写 data/${KEY}.json`);
};
main().catch((e) => { console.error('[idem] 失败', e); process.exit(1); });
