// E2E 第十八段:群智能助手端到端(需求 2)——前端开关 + @ 补全 + bot 应答渲染。
//
// 覆盖:
//   1) UI 注册 A/B,加好友,A 前端建群;
//   2) 群资料面板出现「群智能助手」开关(仅群主),点击开启 → 开关态生效、
//      成员网格出现 bot;
//   3) 群聊输入框 @ 补全:输入 @ 出现候选面板,点选「群助手」→ 输入框回填
//      @群助手 且发送带 mentions;
//   4) bot 收到 group_mention 事件后真实应答(agent-server 编排 + DeepSeek)→
//      前端消息区渲染 bot 回复且带 bot 徽标;
//   5) 停用开关 → 成员网格移除 bot。
//
// 运行(web:5173 / biz:3007 / gateway:8090 / rag-http:3101 / rag-worker 已起):
//   node e2e/18-agent-group-reply.mjs
// 截图 /tmp/chat-e2e-shots/18-*.png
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

const browser = await chromium.launch({ headless: true });
const ctxA = await browser.newContext({ ignoreHTTPSErrors: true });
const ctxB = await browser.newContext({ ignoreHTTPSErrors: true });
const pageA = await ctxA.newPage();
const pageB = await ctxB.newPage();

const tag = Date.now().toString(36);
const names = { A: 'gra' + tag, B: 'grb' + tag };
const pwd = 'Aa123456';

try {
  // ── 1) UI 注册 A(勾 Terms + 二次 Sign in)──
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
  const meA = await api(pageA, '/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: names.A, password: pwd }),
  });
  const idA = meA.body?.data?.id || 0;
  ok('A 拿到用户 id', idA > 0, `A=${idA}`);

  // ── B 注册 + 登录 ──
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
  ok('B 注册并登录成功', idB > 0 && !pageB.url().includes('/auth'));

  // ── 加好友 + 前端建群 ──
  await api(pageA, '/user/addFriend', { method: 'PUT', body: JSON.stringify({ userId: idA, friendId: idB }) });
  await api(pageB, '/user/replyFriendReq', { method: 'PUT', body: JSON.stringify({ userId: idB, friendId: idA, status: 'accepted' }) });
  await sleep(1200);
  await pageA.goto(BASE + '/directory');
  await sleep(1600);
  await pageA.locator('[class*=left_header_add_user_container]').first().click();
  await sleep(600);
  await pageA.getByText(/发起群聊|New group/).first().click();
  await sleep(600);
  const boxes = pageA.locator('[class*=row] input[type=checkbox]');
  await boxes.nth(0).check();
  await pageA.getByRole('button', { name: /完成|Create|Done/ }).click();
  await pageA.waitForURL(/\/chat\/group_\d+/, { timeout: 8000 }).catch(() => {});
  await sleep(1500);
  const gid = pageA.url().match(/group_(\d+)/) ? Number(pageA.url().match(/group_(\d+)/)[1]) : 0;
  ok('A 前端建群', gid > 0, `gid=${gid}`);

  // ── 2) 群资料面板开「群智能助手」开关 ──
  await pageA.locator('[class*=more_btn]').first().click();
  await sleep(1200);
  const aside = pageA.locator('aside');
  const sw = aside.locator('[class*=agent_switch]');
  ok('群主可见「群智能助手」开关', (await aside.getByText(/群智能助手|Group Assistant/).count()) > 0);
  await sw.first().click();
  await sleep(2500);
  const enabledNow = await api(pageA, `/group/agent/status?groupId=${gid}`);
  ok('开关开启后 status=enabled', enabledNow.body?.data?.enabled === true, JSON.stringify(enabledNow.body));
  ok('成员网格出现群助手(bot)', (await aside.getByText(/群助手|agent_bot/).count()) > 0);
  await pageA.screenshot({ path: SHOTS + '/18-agent-enabled.png' });

  // ── 3) @ 补全 → 发消息 ──
  await pageA.locator('[class*=more_btn]').first().click(); // 收起面板
  await sleep(600);
  const composer = pageA.locator('textarea').first();
  await composer.click();
  await composer.fill('@');
  await sleep(800);
  const pop = pageA.locator('[class*=mention_item]');
  ok('输入 @ 出现候选面板', (await pop.count()) > 0);
  await pop.filter({ hasText: /群助手|agent_bot|Assistant/ }).first().click();
  await sleep(500);
  const text = await composer.inputValue();
  ok('点选后输入框回填 @群助手', /群助手|agent_bot|Assistant/.test(text), text.slice(0, 40));
  await composer.fill(text + ' 你好,请介绍一下你自己');
  await pageA.getByRole('button', { name: /发送|Send/ }).last().click();
  await sleep(1200);
  ok('消息已发出', (await pageA.getByText(/请介绍一下你自己/).count()) > 0);

  // ── 4) bot 真实应答渲染(不断言回复内容,只断言 bot 消息到达)──
  // bot 回复链路:webhook → Pulsar → worker 编排 → DeepSeek → biz → 扇出
  let botReplied = false;
  for (let i = 0; i < 15; i++) {
    await sleep(2000);
    const badgeCount = await pageA.locator('[class*=bot_badge]').count();
    if (badgeCount > 0) { botReplied = true; break; }
  }
  ok('bot 回复消息渲染且带助手徽标', botReplied);
  await pageA.screenshot({ path: SHOTS + '/18-agent-reply.png' });

  // ── 5) 停用开关 → 成员网格移除 bot ──
  await pageA.locator('[class*=more_btn]').first().click();
  await sleep(1000);
  await aside.locator('[class*=agent_switch]').first().click();
  await sleep(2500);
  const disabledNow = await api(pageA, `/group/agent/status?groupId=${gid}`);
  ok('停用后 status=disabled', disabledNow.body?.data?.enabled === false);
  ok('成员网格移除群助手', (await aside.getByText(/群助手|agent_bot/).count()) === 0);
  await pageA.screenshot({ path: SHOTS + '/18-agent-disabled.png' });
} catch (e) {
  ok('EXCEPTION', false, e && e.message ? e.message : String(e));
} finally {
  const failed = results.filter((r) => !r.startsWith('PASS'));
  console.log('\n=== 18-agent-group-reply: ' + (failed.length === 0 ? 'ALL PASS' : failed.length + ' FAILED') + ' ===');
  await browser.close();
  process.exit(failed.length === 0 ? 0 : 1);
}
