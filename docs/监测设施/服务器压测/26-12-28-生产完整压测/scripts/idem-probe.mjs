import WebSocket from '/Users/jaytu/talqora/perf/node_modules/ws/wrapper.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
const users = JSON.parse(readFileSync('/Users/jaytu/talqora/docs/监测设施/服务器压测/26-12-28-生产完整压测/data/bench_tokens.json','utf8'));
const u = users[1], peer = users[0];
const cid = 'idem-' + randomUUID();
const conv = `single_${Math.min(u.id, peer.id)}_${Math.max(u.id, peer.id)}`;
const traceparent = `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-01`;
const ws = new WebSocket(`wss://tujiang.tech/ws?deviceId=idem-probe-${Date.now()}&token=${encodeURIComponent(u.token)}`);
const acks = [];
await new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout')), 10000);
  ws.on('open', () => {
    const frame = JSON.stringify({ type:'message.send', traceparent, data:{ clientMsgId: cid, conversationId: conv, content:'idempotency probe', type:'text' }});
    ws.send(frame);
    setTimeout(() => ws.send(frame), 800);
  });
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.type === 'message.ack' && m.data?.clientMsgId === cid) {
      acks.push(m.data);
      if (acks.length >= 2) { clearTimeout(t); resolve(); }
    } else if (m.type === 'message.error' && m.data?.clientMsgId === cid) {
      clearTimeout(t); reject(new Error('error frame: ' + JSON.stringify(m)));
    }
  });
  ws.on('error', (e) => { clearTimeout(t); reject(e); });
});
ws.close();
const out = { conversationId: conv, clientMsgId: cid, acks, sameSeq: acks.length===2 && acks[0].seq===acks[1].seq, sameServerMsgId: acks.length===2 && acks[0].serverMsgId===acks[1].serverMsgId };
writeFileSync('/Users/jaytu/talqora/docs/监测设施/服务器压测/26-12-28-生产完整压测/data/idem_probe.json', JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
