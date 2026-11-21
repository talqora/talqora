#!/usr/bin/env node
// 诊断:区分"存储/网络固有延迟"与"biz 侧排队/调度"。
// 直接用裸 TCP 打 Redis PING,分两种节奏测:
//   hot —— 背靠背(连接一直热,排队最小)
//   idle —— 每隔 GAP ms 发一次(模拟 1000 msg/s 下每条消息之间 ~100ms 的空闲)
// 若 idle 明显高于 hot,说明延迟主要来自"空闲连接的唤醒",与 biz 代码路径无关。
//
// 用法: node perf/redis-rtt-diag.mjs [hot|idle|both]
import net from 'node:net';

const HOST = process.env.REDIS_HOST || '127.0.0.1';
const PORT = parseInt(process.env.REDIS_PORT || '6379', 10);
const N = parseInt(process.env.N || '120', 10);
const GAP = parseInt(process.env.GAP || '100', 10);

const pct = (arr, p) => {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
const stat = (arr) => ({
  n: arr.length,
  p50: +pct(arr, 0.5).toFixed(3),
  p95: +pct(arr, 0.95).toFixed(3),
  p99: +pct(arr, 0.99).toFixed(3),
  mean: +(arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(3),
});

function run(gapMs) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(PORT, HOST);
    const lat = [];
    let buf = '';
    let pending = null;
    sock.on('data', (d) => {
      buf += d.toString();
      while (buf.includes('\r\n')) {
        buf = buf.slice(buf.indexOf('\r\n') + 2);
        if (pending) { const t = process.hrtime.bigint(); pending(t); pending = null; }
      }
    });
    sock.on('error', reject);
    sock.on('connect', async () => {
      for (let i = 0; i < N; i++) {
        if (gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
        const t0 = process.hrtime.bigint();
        await new Promise((r) => { pending = r; sock.write('PING\r\n'); });
        lat.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }
      sock.end();
      resolve(lat);
    });
  });
}

const main = async () => {
  const mode = process.argv[2] || 'both';
  const out = { at: new Date().toISOString(), host: HOST, port: PORT, n: N };
  if (mode === 'hot' || mode === 'both') out.hot = stat(await run(0));
  if (mode === 'idle' || mode === 'both') out.idle = stat(await run(GAP));
  console.log(JSON.stringify(out, null, 1));
};
main().catch((e) => { console.error(e); process.exit(1); });
