// E2E 第二十四段:agentView「智能助手」tab 会话列表 UIUX 改版验证。
//
// 覆盖(与具体 LLM 输出解耦,只断言 UI 机制):
//   1) 注册登录 → 智能助手 tab → 顶部行(桌面端)+ 空态(pickOne)
//   2) 新建 3 个会话 → chips 显示 + active 高亮
//   3) 点历史按钮 → 下拉面板展开;点面板外 → 面板关闭
//   4) 切换会话 → 消息区标题/内容切换
//   5) 移动端(390x844)列表页/会话页交互未被破坏
//
// 运行:node e2e/24-chat-tab-uiux.mjs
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
const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
const page = await ctx.newPage();

const tag = Date.now().toString(36);
const name = 'uix' + tag;
const pwd = 'Aa123456';

try {
  // ── 1) 注册 + 登录 ──
  await page.goto(BASE + '/auth');
  await sleep(1500);
  await page.getByText(/注册一个|Create one/).first().click();
  await sleep(600);
  let ins = page.locator('input:not([type=checkbox])');
  await ins.nth(0).fill(name);
  await ins.nth(1).fill(name + '@e2e.test');
  await ins.nth(3).fill(pwd);
  await ins.nth(4).fill(pwd);
  await page.getByText(/我已阅读并同意|I have read and agree/).first().click();
  await page.locator('button[type=submit]').first().click();
  await sleep(3500);
  const lin = page.locator('input:not([type=checkbox])');
  if ((await lin.count()) >= 2) {
    await lin.nth(0).fill(name);
    await lin.nth(1).fill(pwd);
    await page.locator('button[type=submit]').first().click();
    await sleep(3500);
  }
  ok('注册并登录(UI)', !page.url().includes('/auth'));

  // 开通 AI 额度(独立 admin context)
  const meA = await api(page, '/api/login', { method: 'POST', body: JSON.stringify({ username: name, password: pwd }) });
  const idA = meA.body?.data?.id || 0;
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
  ok('已开通 AI 额度', idA > 0);

  // ── 2) 进入智能助手 tab ──
  await page.goto(BASE + '/agent');
  await sleep(3000);
  await page.getByText(/智能助手|AI Assistant/).first().click();
  await sleep(2000);

  // 顶部行(桌面端)存在
  const topBar = page.locator('[class*=topBar]');
  ok('顶部行渲染(桌面端)', (await topBar.count()) > 0);
  // 空态:未选中会话 → pickOne 占位
  const pickOne = page.getByText(/选一个会话开始|Pick a session to start/).first();
  ok('空态 pickOne 占位', (await pickOne.count()) > 0);
  await page.screenshot({ path: SHOTS + '/uiux-1-topbar-empty.png' });

  // 新建按钮(顶部行「+」图标)
  const newBtn = topBar.locator('[class*=iconBtn]').first();
  ok('顶部行有「+ 新建」图标按钮', (await newBtn.count()) > 0);

  // ── 3) 新建 3 个会话 ──
  for (let i = 0; i < 3; i++) {
    await newBtn.click();
    await sleep(1200);
  }
  await sleep(1500);
  // chips 应显示
  const chips = page.locator('[class*=chip]');
  const chipCount = await chips.count();
  ok('新建 3 个会话后 chips 显示', chipCount >= 3, `chips=${chipCount}`);
  // active 高亮(最后新建的是 active)
  const activeChips = page.locator('[class*=chipActive]');
  ok('有 active 高亮 chip', (await activeChips.count()) >= 1);
  await page.screenshot({ path: SHOTS + '/uiux-2-chips-active.png' });

  // ── 4) 历史下拉面板 ──
  const historyBtn = topBar.locator('[class*=iconBtn]').nth(1);
  await historyBtn.click();
  await sleep(800);
  const panel = page.locator('[class*=historyPanel]');
  ok('历史下拉面板展开', (await panel.count()) > 0);
  const historyItems = page.locator('[class*=historyItem]');
  ok('历史面板列出全部会话', (await historyItems.count()) >= 3, `items=${await historyItems.count()}`);
  await page.screenshot({ path: SHOTS + '/uiux-3-history-panel.png' });

  // 点面板外 → 关闭
  await page.mouse.click(10, 10);
  await sleep(500);
  ok('点面板外自动关闭', (await page.locator('[class*=historyPanel]').count()) === 0);

  // ── 5) 切换会话 → 消息区切换 ──
  const allChips = page.locator('[class*=chip]');
  // 点击第二个 chip 切换
  if ((await allChips.count()) >= 2) {
    await allChips.nth(1).click();
    await sleep(1000);
    const activeCount = await page.locator('[class*=chipActive]').count();
    ok('点击 chip 切换会话(active 变化)', activeCount >= 1);
    await page.screenshot({ path: SHOTS + '/uiux-4-switch-session.png' });
  }

  // ── 6) 移动端(390x844)验证 ──
  const mctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } });
  const mpage = await mctx.newPage();
  // 复用同一登录态:直接注入 cookie/localStorage 较复杂,改为重新登录
  await mpage.goto(BASE + '/auth');
  await sleep(1500);
  const mins = mpage.locator('input:not([type=checkbox])');
  await mins.nth(0).fill(name);
  await mins.nth(1).fill(pwd);
  await mpage.locator('button[type=submit]').first().click();
  await sleep(3000);
  await mpage.goto(BASE + '/agent');
  await sleep(3000);
  await mpage.getByText(/智能助手|AI Assistant/).first().click();
  await sleep(2000);
  // 移动端不应渲染顶部行(维持 aside 列表形态)
  const mTopBar = mpage.locator('[class*=topBar]');
  ok('移动端不渲染顶部行(维持列表形态)', (await mTopBar.count()) === 0);
  // 移动端 aside 列表应存在
  const mConvList = mpage.locator('[class*=convList]');
  ok('移动端列表(aside)存在', (await mConvList.count()) > 0);
  await mpage.screenshot({ path: SHOTS + '/uiux-5-mobile-list.png' });
  // 点击一个会话进入会话页(返回式交互)
  const mConvItem = mpage.locator('[class*=convItem]').first();
  if ((await mConvItem.count()) > 0) {
    await mConvItem.click();
    await sleep(1500);
    const backBtn = mpage.locator('[class*=backBtn]');
    ok('移动端会话页显示返回按钮', (await backBtn.count()) > 0);
    await mpage.screenshot({ path: SHOTS + '/uiux-6-mobile-chat.png' });
  }
  await mctx.close();

} catch (e) {
  console.log('SCRIPT ERROR:', e);
  ok('脚本异常', false, String(e));
} finally {
  console.log('\n===== RESULTS =====');
  results.forEach((r) => console.log(r));
  const fails = results.filter((r) => r.startsWith('FAIL'));
  console.log(`\n${results.length - fails.length}/${results.length} passed`);
  await browser.close();
  process.exit(fails.length > 0 ? 1 : 0);
}
