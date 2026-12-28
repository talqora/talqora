import WebSocket from '/Users/jaytu/talqora/perf/node_modules/ws/wrapper.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
const users = JSON.parse(readFileSync('/Users/jaytu/talqora/docs/监测设施/服务器压测/26-12-28-生产完整压测/data/bench_tokens.json','utf8'));
const u = users[0];
const traceId = randomBytes(16).toString('hex');
const spanId = randomBytes(8).toString('hex');
const traceparent = `00-${traceId}-${spanId}-01`;
const ws = new WebSocket(`wss://tujiang.tech/ws?deviceId=bizerr-probe-${Date.now()}&token=${encodeURIComponent(u.token)}`);
const frames = [];
const result = { traceparent, traceId, clientMsgId: `bizerr-${Date.now()}`, frames };
const done = new Promise((resolve) => {
  const timer = setTimeout(() => resolve('timeout'), 8000);
  ws.on('open', () => ws.send(JSON.stringify({ type: 'message.send', traceparent, data: {
    clientMsgId: result.clientMsgId, conversationId: 'single_999999_999999', content: 'biz error probe', type: 'text',
  }})));
  ws.on('message', (d) => {
    try { frames.push(JSON.parse(String(d))); } catch {}
    if (frames.some(f => f?.type === 'message.error' || f?.type === 'message.ack')) { clearTimeout(timer); resolve('response'); }
  });
  ws.on('error', (e) => { result.wsError = String(e); clearTimeout(timer); resolve('error'); });
});
result.outcome = await done;
ws.close();
writeFileSync('/Users/jaytu/talqora/docs/监测设施/服务器压测/26-12-28-生产完整压测/data/biz_error_probe.json', JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
