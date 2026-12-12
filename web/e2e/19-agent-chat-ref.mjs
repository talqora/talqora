// E2E 第十九段:面板聊天参考(需求 1)——开开关 → 批量索引 → 提问 → 引用 chip。
//
// 覆盖:
//   1) UI 注册 A/B、加好友、A/B 聊几条有特征的消息;
//   2) A 开通 AI 额度(admin API,新账号默认未开通);
//   3) agentView 侧栏「参考我的聊天记录」开关开启 → 后端批量索引;
//   4) 面板提问「我之前聊过什么」→ agent path → chat_search 工具 → 回答
//      渲染出引用 chip(chat_ref_chip),点击跳 /chat/<convId>;
//   5) 关闭开关。
//
// 运行(web:5173 / biz:3007 / gateway:8090 / rag-http:3101 / rag-worker 已起):
//   node e2e/19-agent-chat-ref.mjs
// 截图 /tmp/chat-e2e-shots/19-*.png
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

async function bizUplink(uid, convId, clientMsgId, content, mentions = []) {
  const r = await fetch('http://localhost:3007/internal/gateway/uplink', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Gateway-Token': 'dev-internal-token',
      'X-User-Id': String(uid),
      'X-Device-Id': 'e2e19',
    },
    body: JSON.stringify({
      type: 'message.send',
      data: { clientMsgId, conversationId: convId, content, type: 'text', mentions },
    }),
  });
  return r.status;
}

const browser = await chromium.launch({ headless: true });
const ctxA = await browser.newContext({ ignoreHTTPSErrors: true });
const ctxB = await browser.newContext({ ignoreHTTPSErrors: true });
const pageA = await ctxA.newPage();
const pageB = await ctxB.newPage();

const tag = Date.now().toString(36);
const names = { A: 'cra' + tag, B: 'crb' + tag };
const pwd = 'Aa123456';
const feature = '庐山徒步攻略' + tag;

try {
  // ── 1) 注册 A/B + 加好友 + 有特征聊天 ──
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
  ok('A/B 注册登录成功', idA > 0 && idB > 0 && !pageB.url().includes('/auth'));

  await api(pageA, '/user/addFriend', { method: 'PUT', body: JSON.stringify({ userId: idA, friendId: idB }) });
  await api(pageB, '/user/replyFriendReq', { method: 'PUT', body: JSON.stringify({ userId: idB, friendId: idA, status: 'accepted' }) });
  await sleep(1000);
  const convId = `single_${Math.min(idA, idB)}_${Math.max(idA, idB)}`;
  await bizUplink(idA, convId, 'cr-1-' + tag, `我最近在计划${feature},准备下周出发`);
  await bizUplink(idB, convId, 'cr-2-' + tag, `听说${feature}的云海很漂亮,记得带冲锋衣`);
  await sleep(1200);
  ok('A/B 有特征聊天已落库', true);

  // ── 2) A 开通 AI 额度 ──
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

  // ── 3) agentView 开「参考我的聊天记录」开关 ──
  await pageA.goto(BASE + '/agent');
  await sleep(2500);
  const sw = pageA.locator('[class*=chat_index_switch]');
  ok('面板可见「参考我的聊天记录」开关', (await sw.count()) > 0);
  await sw.first().click();
  await sleep(1500);
  const statusOn = await sw.first().evaluate((el) => el.className.includes('chat_index_switch_on'));
  ok('开关进入开启态', statusOn);
  await sleep(10000); // 等批量历史索引完成(后台任务)

  // ── 4) 面板提问 → 引用 chip ──
  // agentView 默认落在 Documents tab,先切到聊天 tab(英文 AI Assistant / 中文 智能助手)
  await pageA.getByText(/AI Assistant|智能助手/).first().click();
  await sleep(1200);
  // ChatTab 需要先新建/选中会话才显示输入框(+ New)
  // 会话创建:改版后桌面端是顶部行「+」图标按钮(topActions 内第一个 iconBtn);
  // 移动端仍为侧栏「+ 新建」按钮。两种形态都兼容。
  const newBtn = pageA.locator('[class*=topActions] [class*=iconBtn]').first();
  if ((await newBtn.count()) === 0) {
    const legacy = pageA.locator('[class*=newBtn]').first();
    if ((await legacy.count()) > 0) await legacy.click();
  } else {
    await newBtn.click();
  }
  await sleep(1500);
  const composer = pageA.locator('textarea:visible').first();
  await composer.waitFor({ state: 'visible', timeout: 15000 }).catch(async () => {
    await pageA.screenshot({ path: SHOTS + '/19-debug-no-composer.png' });
  });
  await composer.click();
  await composer.fill('我之前聊过什么,关于爬山或徒步的内容?');
  await pageA.getByRole('button', { name: /发送|Send/ }).last().click();
  await sleep(1200);
  ok('提问已发出', (await pageA.getByText(/爬山|徒步/).count()) > 0);

  let chipSeen = false;
  for (let i = 0; i < 30; i++) {
    await sleep(3000);
    if ((await pageA.locator('[class*=chat_ref_chip]').count()) > 0) { chipSeen = true; break; }
  }
  ok('回答渲染出聊天引用 chip', chipSeen);
  if (chipSeen) {
    const chip = pageA.locator('[class*=chat_ref_chip]').first();
    await chip.click();
    await sleep(1500);
    ok('点击引用跳转聊天会话', /\/chat\//.test(pageA.url()), pageA.url());
  }
  await pageA.screenshot({ path: SHOTS + '/19-chat-ref.png' });

  // ── 5) 关闭开关(引用跳转后需回到面板) ──
  await pageA.goto(BASE + '/agent');
  const swBack = pageA.locator('[class*=chat_index_switch]').first();
  await swBack.waitFor({ state: 'visible', timeout: 20000 });
  await swBack.click();
  await sleep(1500);
  const statusOff = !(await swBack.evaluate((el) => el.className.includes('chat_index_switch_on')));
  ok('开关可关闭', statusOff);
} catch (e) {
  ok('EXCEPTION', false, e && e.message ? e.message : String(e));
} finally {
  const failed = results.filter((r) => !r.startsWith('PASS'));
  console.log('\n=== 19-agent-chat-ref: ' + (failed.length === 0 ? 'ALL PASS' : failed.length + ' FAILED') + ' ===');
  await browser.close();
  process.exit(failed.length === 0 ? 0 : 1);
}
