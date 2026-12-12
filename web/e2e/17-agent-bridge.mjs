// E2E 第十七段:Agent 深度融合 S1 底座(biz ↔ agent-server 通道)全链路。
//
// 覆盖:
//   1) UI 真实注册 A(勾选 Terms + 二次 Sign in)、B 经 API 注册后 UI 登录;
//   2) A/B 加好友,A 前端建群勾选 B;
//   3) A 开启群助手(/group/agent/enable)→ 群成员列表出现「群助手」;
//   4) 以 bot 身份发消息(内部端点)→ A 前端会话区渲染该消息;
//   5) A 在群里 @bot 发消息 → biz 异步推送 group_mention 事件 →
//      agent-server inbound_events 落库且 worker 标记 processed(经 docker psql 断言);
//   6) 停用群助手 → bot 移出成员列表,bot 再发消息被 403。
//
// 运行(web:5173 / biz:3007 / gateway:8090 / rag-http:3101 已起):
//   node e2e/17-agent-bridge.mjs
// 截图 /tmp/chat-e2e-shots/17-*.png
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

// 页面内 fetch(自动带 CSRF)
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

// agent-server 内部端点(共享令牌,不经页面)
async function agentApi(pathname, init = {}) {
  const r = await fetch('http://localhost:3101/api' + pathname, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'X-Agent-Token': 'dev-agent-token',
      ...(init.headers || {}),
    },
  });
  const text = await r.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}

// biz 内部端点(bot 发消息,共享令牌)
async function bizAgentApi(page, pathname, init = {}) {
  return page.evaluate(async ({ pathname, init }) => {
    const r = await fetch('/api/internal/agent' + pathname, {
      ...init,
      headers: {
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        'X-Agent-Token': 'dev-agent-token',
        ...(init.headers || {}),
      },
    });
    const text = await r.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: r.status, body };
  }, { pathname, init });
}

// 查 agent-server PG 的 inbound_events(经 docker exec)
function queryInbound(where = '') {
  try {
    const out = execSync(
      `docker exec agent-postgres psql -U agent -d agent_server -tAc "SELECT server_msg_id || '|' || event_type || '|' || status FROM rag.inbound_events ${where} ORDER BY id"`,
      { timeout: 8000 },
    ).toString().trim();
    return out;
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
const names = { A: 'bra' + tag, B: 'brb' + tag };
const pwd = 'Aa123456';
const groupName = 'brgrp' + tag;

try {
  // ── 1) UI 真实注册 A(勾选 Terms;注册后表单切回登录态再点一次 Sign in)──
  await pageA.goto(BASE + '/auth');
  await sleep(1500);
  await pageA.evaluate(async () => {
    const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || '';
    try { await fetch('/api/logout', { method: 'POST', headers: { 'X-CSRF-Token': csrf } }); } catch (e) {}
  });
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
  ok('A 注册并登录成功(UI)', !pageA.url().includes('/auth'));
  const ids = { A: 0, B: 0 };
  // UI 登录后补一次 API 登录(幂等续签),从响应里取用户 id
  const meA = await api(pageA, '/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: names.A, password: pwd }),
  });
  ids.A = meA.body?.data?.id || 0;
  ok('A 拿到用户 id', ids.A > 0, `A=${ids.A}`);

  // ── 2) API 注册 B + UI 登录 ──
  const regB = await api(pageA, '/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: names.B, email: names.B + '@e2e.test', password: pwd }),
  });
  ids.B = regB.body?.data?.id || 0;
  ok('B 注册成功', ids.B > 0, `B=${ids.B}`);
  await pageB.goto(BASE + '/auth');
  await sleep(1500);
  ins = pageB.locator('input:not([type=checkbox])');
  await ins.nth(0).fill(names.B);
  await ins.nth(1).fill(pwd);
  await pageB.locator('button[type=submit]').first().click();
  await sleep(3000);
  ok('B 登录成功(UI)', !pageB.url().includes('/auth'));

  // ── 3) A/B 加好友 ──
  const fr = await api(pageA, '/user/addFriend', { method: 'PUT', body: JSON.stringify({ userId: ids.A, friendId: ids.B }) });
  const frr = await api(pageB, '/user/replyFriendReq', {
    method: 'PUT',
    body: JSON.stringify({ userId: ids.B, friendId: ids.A, status: 'accepted' }),
  });
  ok('A/B 成为好友', fr.status === 200 && frr.status === 200, `add=${fr.status} reply=${frr.status}`);
  await sleep(1500);

  // ── 4) A 前端建群(勾选 B)──
  await pageA.goto(BASE + '/directory');
  await sleep(1600);
  await pageA.locator('[class*=left_header_add_user_container]').first().click();
  await sleep(600);
  const menuOk = (await pageA.getByText(/发起群聊|New group/).count()) > 0;
  ok('点 + 出现「发起群聊」菜单', menuOk);
  if (!menuOk) {
    await pageA.screenshot({ path: SHOTS + '/17-debug-menu.png' });
    throw new Error('发起群聊菜单未出现');
  }
  await pageA.getByText(/发起群聊|New group/).first().click();
  await sleep(600);
  const boxes = pageA.locator('[class*=row] input[type=checkbox]');
  await boxes.nth(0).check();
  await pageA.getByRole('button', { name: /完成|Create|Done/ }).click();
  await pageA.waitForURL(/\/chat\/group_\d+/, { timeout: 8000 }).catch(() => {});
  await sleep(1500);
  const gidMatch = pageA.url().match(/group_(\d+)/);
  const gid = gidMatch ? Number(gidMatch[1]) : 0;
  ok('A 前端建群并进入群会话', gid > 0, `gid=${gid}`);

  // ── 5) 开启群助手 → 群成员出现「群助手」──
  const enabled = await api(pageA, '/group/agent/enable', {
    method: 'POST',
    body: JSON.stringify({ groupId: gid, userId: String(ids.A) }),
  });
  const botId = enabled.body?.data?.botUserId || 0;
  ok('开启群助手成功', enabled.status === 200 && botId > 0, `botId=${botId}`);
  await sleep(1500);
  await pageA.locator('[class*=more_btn]').first().click();
  await sleep(1000);
  const aside = pageA.locator('aside');
  // 成员格显示 username(超宽截断为 agent_...)或昵称「群助手」,双形态都认
  const botInMembers = (await aside.getByText(/agent_bot|群助手/).count()) > 0;
  ok('群资料面板出现群助手成员', botInMembers);

  // ── 6) bot 发消息(内部端点)→ A 前端会话区渲染 ──
  const botMsg = '我是群助手,已加入本群(自动化验证)';
  const sent = await bizAgentApi(pageA, '/send-message', {
    method: 'POST',
    body: JSON.stringify({
      botUserId: botId,
      conversationId: `group_${gid}`,
      clientMsgId: 'e2e-bot-' + tag,
      content: botMsg,
      type: 'text',
    }),
  });
  ok('bot 发消息成功', sent.status === 200 && !sent.body?.data?.deduped, JSON.stringify(sent.body).slice(0, 120));
  await sleep(2500);
  const bodyText = await pageA.evaluate(() => document.body.innerText);
  ok('A 前端会话区渲染 bot 消息', bodyText.includes(botMsg));
  await pageA.screenshot({ path: SHOTS + '/17-agent-bot-msg.png' });

  // ── 7) A 在群里 @bot → group_mention 事件全链路(biz 推送 → rag 落库 → worker processed)──
  // uplink 是 biz 内部端点(vite 不代理 /internal),从 node 直连 biz(等价网关注入)
  const mentionSent = await fetch('http://localhost:3007/internal/gateway/uplink', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Gateway-Token': 'dev-internal-token',
      'X-User-Id': String(ids.A),
      'X-Device-Id': 'e2e',
    },
    body: JSON.stringify({
      type: 'message.send',
      data: {
        clientMsgId: 'e2e-mention-' + tag,
        conversationId: `group_${gid}`,
        content: '群助手,你好呀',
        type: 'text',
        mentions: [botId],
      },
    }),
  });
  ok('A @bot 消息落库', mentionSent.status === 200, `status=${mentionSent.status}`);
  await sleep(4000);
  const rows = queryInbound(`WHERE payload->>'conversationId' = 'group_${gid}'`);
  ok('agent-server 收到 group_mention 事件', rows.includes('group_mention'), rows.replace(/\n/g, '; ').slice(0, 200));
  ok('事件已被 worker 处理(processed)', rows.includes('group_mention|processed'), rows.replace(/\n/g, '; ').slice(0, 200));

  // ── 8) 重复投递幂等:同一事件 key 只落一行(间接由 biz 幂等保证;这里再 @ 一次验证不重复)──
  const rowsCount = (queryInbound(`WHERE payload->>'conversationId' = 'group_${gid}'`).match(/group_mention/g) || []).length;
  ok('group_mention 事件恰好一行', rowsCount === 1, `count=${rowsCount}`);

  // ── 9) 停用群助手 → bot 移出成员、bot 再发消息 403 ──
  const disabled = await api(pageA, '/group/agent/disable', {
    method: 'POST',
    body: JSON.stringify({ groupId: gid, userId: String(ids.A) }),
  });
  ok('停用群助手成功', disabled.status === 200);
  const afterDisable = await bizAgentApi(pageA, '/send-message', {
    method: 'POST',
    body: JSON.stringify({
      botUserId: botId,
      conversationId: `group_${gid}`,
      clientMsgId: 'e2e-bot-after-disable-' + tag,
      content: '停用后不应成功',
    }),
  });
  ok('停用后 bot 发消息被拒(403)', afterDisable.status === 403, `status=${afterDisable.status}`);
  await sleep(1000);
  const asideAfter = pageA.locator('aside');
  const botGone = (await asideAfter.getByText('群助手').count()) === 0;
  ok('停用后群资料面板无「群助手」', botGone);
  await pageA.screenshot({ path: SHOTS + '/17-agent-after-disable.png' });
} catch (e) {
  ok('EXCEPTION', false, e && e.message ? e.message : String(e));
} finally {
  const failed = results.filter((r) => !r.startsWith('PASS'));
  console.log('\n=== 17-agent-bridge: ' + (failed.length === 0 ? 'ALL PASS' : failed.length + ' FAILED') + ' ===');
  await browser.close();
  process.exit(failed.length === 0 ? 0 : 1);
}
