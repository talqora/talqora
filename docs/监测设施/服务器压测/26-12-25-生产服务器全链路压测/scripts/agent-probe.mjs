import { writeFileSync, mkdirSync } from 'node:fs';

const BASE = process.env.AGENT_BASE || 'https://tujiang.tech/agent';
const USER = 'lt_probe_health';
const PASS = 'ProbePass123!';
const OUT = process.env.OUT_FILE || '/Users/jaytu/talqora/docs/监测设施/测试报告/26-12-25-生产服务器全链路压测/data/agent_bench.json';
const CONCURRENCY = 10;
const DURATION = 8;

async function req(path, opts = {}) {
  const t0 = Date.now();
  try {
    const res = await fetch(`${BASE}${path}`, opts);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, ms: Date.now() - t0, json, text };
  } catch (e) {
    return { status: 'error', ms: Date.now() - t0, error: String(e?.cause?.code || e.message) };
  }
}

function summarize(arr) {
  const s = [...arr].sort((a,b)=>a-b);
  const p = (q) => s.length ? s[Math.min(s.length-1, Math.max(0, Math.ceil(q/100*s.length)-1))] : null;
  return { count: s.length, p50: p(50), p95: p(95), p99: p(99), min: s[0] ?? null, max: s[s.length-1] ?? null };
}

async function main() {
  const startedAt = Date.now();
  const result = { base: BASE, startedAt, smoke: {}, load: {} };
  let reg = await req('/api/auth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: USER, password: PASS, display_name: 'loadtest' }),
  });
  result.smoke.register = { status: reg.status, ms: reg.ms };
  let login = await req('/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  if (!login.json?.token && reg.json?.token) login = reg;
  const token = login.json?.token;
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  result.smoke.login = { status: login.status, ms: login.ms, gotToken: !!token, userId: login.json?.user?.id };
  if (!token) throw new Error('login failed: ' + JSON.stringify(login));

  const agents = await req('/api/agents', { headers: auth });
  result.smoke.listAgents = { status: agents.status, ms: agents.ms, count: Array.isArray(agents.json?.data) ? agents.json.data.length : null };

  const kbCreate = await req('/api/knowledge-bases', {
    method: 'POST', headers: auth,
    body: JSON.stringify({ name: `lt_kb_probe_${Date.now()}`, description: 'production load test probe' }),
  });
  result.smoke.createKb = { status: kbCreate.status, ms: kbCreate.ms, body: kbCreate.json };
  const kbId = kbCreate.json?.data?.id;
  if (kbId) {
    const item = await req(`/api/knowledge-bases/${kbId}/knowledge/items`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({ title: '生产压测验证', content: 'OurChat 生产环境全链路压测知识库写入验证：星标口令是 ALPHA-2612-OMEGA。' }),
    });
    result.smoke.createItem = { status: item.status, ms: item.ms, body: item.json };

    // 轮询条目/概览状态，等 rag-worker 完成 embedding 入库
    let ready = false, last = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) {
      await new Promise((r) => setTimeout(r, 1500));
      const ov = await req(`/api/knowledge-bases/${kbId}/knowledge`, { headers: auth });
      last = ov;
      const items = ov.json?.data?.items || [];
      if (items.length && items.every((x) => x.status && !['pending','processing'].includes(x.status))) { ready = true; break; }
      if (ov.status !== 200) break;
    }
    result.smoke.itemReady = { ready, waitMs: Date.now() - t0, status: last?.status, body: last?.json };

    const chat = await req('/api/knowledge-bases/chat', {
      method: 'POST', headers: auth,
      body: JSON.stringify({ mode: 'kb', kbId, messages: [{ role: 'user', content: '星标口令是什么？请只回答口令。' }] }),
    });
    result.smoke.chat = { status: chat.status, ms: chat.ms, body: chat.json || chat.text?.slice(0, 500), error: chat.error };

    const del = await req(`/api/knowledge-bases/${kbId}`, { method: 'DELETE', headers: auth });
    result.smoke.deleteKb = { status: del.status, ms: del.ms };
  }

  async function load(name, path, withAuth) {
    const latencies = [];
    const statuses = {};
    let running = true;
    const worker = async () => {
      while (running) {
        const r = await req(path, { headers: withAuth ? auth : {} });
        latencies.push(r.ms);
        statuses[r.status] = (statuses[r.status] || 0) + 1;
      }
    };
    const t0 = Date.now();
    const workers = Array.from({ length: CONCURRENCY }, () => worker());
    await new Promise((r) => setTimeout(r, DURATION * 1000));
    running = false;
    await Promise.all(workers);
    const wall = (Date.now() - t0) / 1000;
    const st = summarize(latencies);
    result.load[name] = {
      path, concurrency: CONCURRENCY, durationSec: DURATION,
      rps: +(latencies.length / wall).toFixed(1), total: latencies.length,
      latencyMs: { p50: st.p50, p95: st.p95, p99: st.p99, min: st.min, max: st.max },
      status: statuses,
    };
    console.log(`[agent-load] ${name} rps=${result.load[name].rps} p50=${st.p50} p95=${st.p95} p99=${st.p99} status=${JSON.stringify(statuses)}`);
  }
  await load('health', '/api/health', false);
  await load('list_kb', '/api/knowledge-bases', true);

  result.endedAt = Date.now();
  mkdirSync(OUT.slice(0, OUT.lastIndexOf('/')), { recursive: true });
  writeFileSync(OUT, JSON.stringify(result, null, 2));
  console.log('[agent-probe] smoke:', JSON.stringify(result.smoke, null, 2).slice(0, 2000));
  console.log('[agent-probe] wrote', OUT);
}
main().catch((e) => { console.error(e); process.exit(1); });
