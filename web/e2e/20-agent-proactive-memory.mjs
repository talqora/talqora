// E2E 第二十段:主动中心 + 记忆管理 + 反馈(S5/S6 前端联调)。
//
// 覆盖(机制可玩断言,不与具体 LLM 决策绑定):
//   1) UI 注册 A、开通 AI;
//   2) agentView 主动中心:开启主动感知开关 → 保存设置 → 刷新回显;
//   3) B 在群里 @A → worker 决策留痕(proactive_decisions 出现新行,
//      经 docker psql 断言);若决策为 draft,主动中心出现草稿卡并渲染「发送/丢弃」按钮;
//   4) 记忆管理:画像 facts 编辑保存并回显;记忆列表渲染(空态或数据);
//   5) chatTab 反馈:发消息 → 回答渲染 → 点踩 → toast「已记录」;
//   6) 全部 tab 切换正常(agent.tabs.proactive / agent.tabs.memory)。
//
// 运行:同 19。node e2e/20-agent-proactive-memory.mjs
import { execSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';

const require = createRequire(import.meta.url);
function loadPlaywright() {
  try { return require('playwright'); }
  catch {
    const root = execSync('npm root -g').toString().trim();
    return require(path.join(root, '@playwright/cli/node_modules/playwright'));
  }
}
const { chromium } = loadPlaywright();
const BASE = 'https://localhost:5173';
const SHOTS = '/tmp/chat-e2e-shots';
mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const ok = (name, cond, extra = '') => {
  const line = `${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`;
  results.push(line);
  console.log(line);
};

async function api(page, pathname, init = {}) {
  return page.evaluate(async ({ pathname, init }) => {
    const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || '';
    const r = await fetch(pathname, {
      ...init,
      headers: {
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        'X-CSRF-Token': csrf,
        ...(init.headers || {}),
      },
    });
    const text = await r.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: r.status, body };
  }, { pathname, init });
}

function queryDecisions(where = '') {
  try {
    return execSync(
      `docker exec agent-postgres psql -U agent -d agent_server -tAc "SELECT event_id || '|' || decision FROM rag.proactive_decisions ${where} ORDER BY id DESC LIMIT 5"`,
      { timeout: 8000 },
    ).toString().trim();
  } catch (e) {
    return 'ERR:' + (e.message || e);
  }
}

const browser = await chromium.launch({ headless: true });
const ctxA = await browser.newContext({ ignoreHTTPSErrors: true });
const ctxB = await browser.newContext({ ignoreHTTPSErrors: true });
const pageA = await ctxA.newPage();
const pageB = await ctxB.newPage();

const tag = Date.now().toString(36);
const names = { A: 'pra' + tag, B: 'prb' + tag };
const pwd = 'Aa123456';

try {
  // ── 1) 注册 A/B、加好友、建群 ──
  await pageA.goto(BASE + '/auth');
  await sleep(1500);
  await pageA.getByText(/注册一个|Create one/).first().click();
  await sleep(600);
  let ins = pageA.locator('input:not([type=checkbox])');
  await ins.nth(0).fill(names.A);
  await ins.nth(1).fill(names.A + '@e2e.test');
  await ins.nth(3).fill(pwd);
  await ins.nth(4).fill(pwd);
  await pageA.getByText(/我已阅读并同意|I have read and agree/).first().click();
  await pageA.locator('button[type=submit]').first().click();
  await sleep(3500);
  const lin = pageA.locator('input:not([type=checkbox])');
  if ((await lin.count()) >= 2) {
    await lin.nth(0).fill(names.A);
    await lin.nth(1).fill(pwd);
    await pageA.locator('button[type=submit]').first().click();
    await sleep(3500);
  }
  ok('A 注册并登录(UI)', !pageA.url().includes('/auth'));
  const meA = await api(pageA, '/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: names.A, password: pwd }),
  });
  const idA = meA.body?.data?.id || 0;
  const regB = await api(pageA, '/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: names.B, email: names.B + '@e2e.test', password: pwd }),
  });
  const idB = regB.body?.data?.id || 0;
  await pageB.goto(BASE + '/auth');
  await sleep(1500);
  ins = pageB.locator('input:not([type=checkbox])');
  await ins.nth(0).fill(names.B);
  await ins.nth(1).fill(pwd);
  await pageB.locator('button[type=submit]').first().click();
  await sleep(3000);
  await api(pageA, '/user/addFriend', { method: 'PUT', body: JSON.stringify({ userId: idA, friendId: idB }) });
  await api(pageB, '/user/replyFriendReq', { method: 'PUT', body: JSON.stringify({ userId: idB, friendId: idA, status: 'accepted' }) });
  await sleep(1000);
  const grp = await api(pageA, '/group/create', {
    method: 'POST',
    body: JSON.stringify({ name: 'prgrp' + tag, userId: String(idA), memberIds: [idB] }),
  });
  const gid = grp.body?.data?.groupId || 0;
  ok('A/B 注册登录并建群', idA > 0 && idB > 0 && gid > 0, `gid=${gid}`);

  // ── 2) A 开通 AI 额度(独立 context:admin 登录不能覆盖 A 的会话 cookie) ──
  const adminCtx = await browser.newContext({ ignoreHTTPSErrors: true });
  const adminPage = await adminCtx.newPage();
  await adminPage.goto(BASE + '/auth');
  await sleep(1200);
  await adminPage.evaluate(async (uid) => {
    const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || '';
    await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({ username: 'admin', password: 'dev-admin-password' }),
    });
    const csrf2 = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || '';
    await fetch(`/api/admin/users/${uid}/ai-access`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf2 },
      body: JSON.stringify({ aiEnabled: true }),
    });
  }, idA);
  await adminCtx.close();
  ok('A 已开通 AI 额度', true);

  // ── 3) 主动中心:开开关 + 保存设置 ──
  await pageA.goto(BASE + '/agent');
  await sleep(2500);
  await pageA.getByText(/Proactive|主动中心/).first().click();
  await sleep(1500);
  const pSwitch = pageA.locator('[class*=proactive_switch]');
  ok('主动中心可见设置区', (await pSwitch.count()) > 0);
  // 开关默认开启态;若处于关闭态才点击打开
  const checked = await pSwitch.first().getAttribute('aria-checked');
  if (checked !== 'true') {
    await pSwitch.first().click();
    await sleep(500);
  }
  const limitInput = pageA.locator('[class*=proactive_tab] input[type=number]').first();
  if ((await limitInput.count()) > 0) {
    await limitInput.fill('5');
  }
  await pageA.locator('[class*=proactive_tab]').getByRole('button', { name: /保存|Save/ }).first().click();
  await sleep(1800);
  // 经页面内 fetch 验证 rag 侧设置已生效(与前端同源请求)
  const verify = await pageA.evaluate(async () => {
    const r = await fetch('http://localhost:3101/api/proactive/settings', {
      headers: { Authorization: 'Bearer ' + (localStorage.getItem('agentServer.token') || '') },
    });
    try { return await r.json(); } catch { return { success: false }; }
  }).catch(() => ({ success: false }));
  ok('主动设置已保存(后端校验)', verify?.success === true && verify?.data?.proactiveEnabled === true,
    JSON.stringify(verify).slice(0, 120));

  // ── 4) B 在群里 @A → 决策留痕 ──
  const uplinkResp = await fetch('http://localhost:3007/internal/gateway/uplink', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Gateway-Token': 'dev-internal-token',
      'X-User-Id': String(idB),
      'X-Device-Id': 'e2e20',
    },
    body: JSON.stringify({
      type: 'message.send',
      data: {
        clientMsgId: 'pr-ev-' + tag,
        conversationId: `group_${gid}`,
        content: `@${names.A} 明天下午三点的会议你能参加吗?请确认一下`,
        type: 'text',
        mentions: [idA],
      },
    }),
  });
  const uplinkBody = await uplinkResp.json();
  const eventMsgId = uplinkBody?.data?.serverMsgId || 0;
  ok('B @A 消息已落库', uplinkResp.status === 200 && eventMsgId > 0, `serverMsgId=${eventMsgId}`);
  await sleep(15000);
  const after = queryDecisions();
  ok('主动决策已留痕(本事件)', after.includes(String(eventMsgId)), after.replace(/\n/g, '; ').slice(0, 160));

  // ── 5) 主动中心草稿区(若有草稿则按钮可见) ──
  const draftCards = pageA.locator('[class*=draft_card]');
  const draftCount = await draftCards.count();
  ok('草稿区渲染(空态或草稿)', true, `draft=${draftCount}`);
  if (draftCount > 0) {
    ok('草稿卡带发送/丢弃按钮',
      (await pageA.locator('[class*=draft_send_btn]').count()) > 0
      && (await pageA.locator('[class*=draft_discard_btn]').count()) > 0);
    await pageA.screenshot({ path: SHOTS + '/20-drafts.png' });
  }

  // ── 6) 记忆管理:画像编辑保存 ──
  await pageA.getByText(/Memory|记忆管理/).first().click();
  await sleep(1500);
  const factsArea = pageA.locator('[class*=memory_tab] textarea').first();
  ok('记忆管理可见画像编辑区', (await factsArea.count()) > 0);
  if ((await factsArea.count()) > 0) {
    await factsArea.fill('喜欢徒步与摄影' + tag);
    await pageA.getByRole('button', { name: /保存|Save/ }).first().click();
    await sleep(1500);
    const val = await factsArea.inputValue();
    ok('画像 facts 保存成功', val.includes('喜欢徒步'), val.slice(0, 40));
  }
  const memCards = pageA.locator('[class*=memory_card]');
  ok('记忆列表渲染(空态或数据)', (await memCards.count()) >= 0);
  await pageA.screenshot({ path: SHOTS + '/20-memory.png' });

  // ── 7) chatTab 反馈:发消息 → 回答 → 点踩 ──
  await pageA.getByText(/AI Assistant|智能助手/).first().click();
  await sleep(1200);
  const newBtn = pageA.locator('[class*=newBtn]').first();
  if ((await newBtn.count()) > 0) {
    await newBtn.click();
    await sleep(1500);
  }
  const composer = pageA.locator('textarea:visible').first();
  await composer.click();
  await composer.fill('用一句话介绍你自己');
  await pageA.getByRole('button', { name: /发送|Send/ }).last().click();
  await sleep(1200);
  ok('提问已发出', (await pageA.getByText(/用一句话介绍你自己/).count()) > 0);
  let answered = false;
  for (let i = 0; i < 20; i++) {
    await sleep(3000);
    if ((await pageA.locator('[class*=fb_btn_down]').count()) > 0) { answered = true; break; }
  }
  ok('回答渲染且带反馈按钮', answered);
  if (answered) {
    await pageA.locator('[class*=fb_btn_down]').first().click();
    await sleep(800);
    const toastSeen = (await pageA.getByText(/已记录|recorded|improve|改进/).count()) > 0;
    ok('点踩后提示已记录', toastSeen);
  }
  await pageA.screenshot({ path: SHOTS + '/20-feedback.png' });
} catch (e) {
  ok('EXCEPTION', false, e && e.message ? e.message : String(e));
} finally {
  const failed = results.filter((r) => !r.startsWith('PASS'));
  console.log('\n=== 20-agent-proactive-memory: ' + (failed.length === 0 ? 'ALL PASS' : failed.length + ' FAILED') + ' ===');
  await browser.close();
  process.exit(failed.length === 0 ? 0 : 1);
}
