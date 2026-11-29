// E2E 第十三段:通讯录/发起群聊的任意搜索 + 会话列表按最新活跃排序。
//
// 覆盖:
//   1) 通讯录搜索命中「服务端」接口(GET /user/getFriendList/:id?keyword=),不是只过滤已加载分页;
//   2) 发起群聊弹窗同样走服务端搜索;
//   3) 给单聊/群聊分别发消息后,会话列表自动把最近活跃的会话排到最前。
//
// 运行(前提:web:5173 / biz:3007 / gateway:8090 已起):
//   node e2e/13-directory-search-sort.mjs
import { execSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
function loadPlaywright() {
  try {
    return require('playwright');
  } catch {
    const root = execSync('npm root -g').toString().trim();
    return require(path.join(root, '@playwright/cli/node_modules/playwright'));
  }
}
const { chromium } = loadPlaywright();

const BASE = 'https://localhost:5173';
const results = [];
const ok = (name, cond, extra = '') => {
  const line = `${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`;
  results.push(line);
  console.log(line);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(page, pathname, init = {}) {
  return page.evaluate(
    async ({ pathname, init }) => {
      const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || '';
      const r = await fetch(pathname, {
        ...init,
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, ...(init.headers || {}) },
      });
      const text = await r.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
      return { status: r.status, body };
    },
    { pathname, init },
  );
}

async function newContext() {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 820 } });
  return ctx;
}

async function uiLogin(page, username, password) {
  await page.goto(`${BASE}/auth`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(800);
  const inputs = page.locator('input:not([type=checkbox])');
  await inputs.nth(0).fill(username);
  await inputs.nth(1).fill(password);
  await page.locator('button[type=submit]').first().click();
  await page.waitForURL(/\/chat/, { timeout: 20000 });
  await page.waitForTimeout(1200);
}

async function readUserId(page) {
  const handle = await page.waitForFunction(
    () => {
      const raw = localStorage.getItem('persist:root');
      if (!raw) return false;
      try {
        return JSON.parse(JSON.parse(raw).user).id || false;
      } catch {
        return false;
      }
    },
    null,
    { timeout: 20000 },
  );
  return handle.jsonValue();
}

async function sendMessage(page, conversationId, text) {
  await page.goto(`${BASE}/chat/${conversationId}`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);
  await page.locator('textarea').first().fill(text);
  await page.getByRole('button', { name: /发送|Send/ }).first().click();
  await page.waitForTimeout(1600);
}

async function conversationTitles(page) {
  return page.locator('[class*=display_item]').evaluateAll((els) =>
    els.map((e) => (e.innerText || '').split('\n')[0].trim()),
  );
}

const browser = await chromium.launch({ headless: true });
let ctxA, ctxB;
try {
  // ── 0) 管理员生成邀请码 + 注册两用户 ──
  const setupCtx = await browser.newContext({ ignoreHTTPSErrors: true });
  const setup = await setupCtx.newPage();
  await setup.goto(`${BASE}/auth`, { waitUntil: 'domcontentloaded' });
  await api(setup, '/api/check-username?username=probe');
  const admin = await api(setup, '/api/admin/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'admin', password: 'dev-admin-password' }),
  });
  ok('管理员登录', admin.status === 200 && admin.body?.success !== false);

  const codes = [];
  for (let i = 0; i < 2; i++) {
    const r = await api(setup, '/api/admin/invite-codes', { method: 'POST', body: '{}' });
    codes.push(r.body?.data?.code || '');
  }
  const suffix = Date.now().toString(36);
  const users = ['sa', 'sb'].map((p, i) => ({
    username: `${p}${suffix}`,
    email: `${p}${suffix}@e2e.test`,
    password: 'Aa123456',
    inviteCode: codes[i],
  }));
  for (const u of users) {
    const r = await api(setup, '/api/register', {
      method: 'POST',
      body: JSON.stringify({
        username: u.username,
        email: u.email,
        password: u.password,
        phone: null,
        nickname: u.username,
        avatar: '',
        bio: '',
        status: 'online',
        inviteCode: u.inviteCode,
      }),
    });
    ok(`注册 ${u.username}`, r.status < 400 && r.body?.success !== false, `status=${r.status}`);
  }

  // ── 1) 双端登录 + 建立好友关系 ──
  ctxA = await newContext();
  const pageA = await ctxA.newPage();
  await uiLogin(pageA, users[0].username, users[0].password);
  const idA = await readUserId(pageA);

  ctxB = await newContext();
  const pageB = await ctxB.newPage();
  await uiLogin(pageB, users[1].username, users[1].password);
  const idB = await readUserId(pageB);

  const add = await api(pageA, '/user/addFriend', {
    method: 'PUT',
    body: JSON.stringify({ userId: idA, friendId: idB }),
  });
  const accept = await api(pageB, '/user/replyFriendReq', {
    method: 'PUT',
    body: JSON.stringify({ userId: idB, friendId: idA, status: 'accepted' }),
  });
  ok('建立好友关系', add.status === 200 && accept.status === 200);

  // 建群(单聊会话由同意好友请求创建)
  const groupName = `搜测群${suffix}`;
  const created = await api(pageA, '/group/create', {
    method: 'POST',
    body: JSON.stringify({ userId: String(idA), memberIds: [idB], name: groupName }),
  });
  const groupConv = created.body?.data?.conversationId;
  ok('创建群聊', !!groupConv, String(groupConv));

  // 重新加载以拿到最新会话列表
  await pageA.goto(`${BASE}/chat`, { waitUntil: 'domcontentloaded' });
  await pageA.waitForTimeout(1500);

  // ── 2) 通讯录任意搜索:必须打到服务端 keyword 接口 ──
  const searchRequests = [];
  pageA.on('request', (req) => {
    if (req.url().includes('/user/getFriendList/') && req.url().includes('keyword=')) {
      searchRequests.push(req.url());
    }
  });
  await pageA.goto(`${BASE}/directory`, { waitUntil: 'domcontentloaded' });
  await pageA.waitForTimeout(1200);
  const contactSearch = pageA.locator('input[type=text]').first();
  await contactSearch.fill(users[1].username.slice(0, 6));
  await pageA.waitForTimeout(1000);
  ok('通讯录搜索请求带 keyword(服务端搜索)', searchRequests.length > 0, searchRequests[0] || 'none');
  ok('通讯录搜索命中好友', (await pageA.getByText(users[1].username).count()) > 0);

  // ── 3) 发起群聊弹窗搜索同样走服务端 ──
  const modalSearchRequests = [];
  pageA.on('request', (req) => {
    if (req.url().includes('/user/getFriendList/') && req.url().includes('keyword=')) {
      modalSearchRequests.push(req.url());
    }
  });
  await pageA.locator('[class*=left_header_add_user_container]').first().click();
  await pageA.waitForTimeout(300);
  await pageA.getByText(/发起群聊|New group/).first().click();
  await pageA.waitForTimeout(500);
  const modal = pageA.locator('[class*=panel]').last();
  await modal.locator('[class*=search] input').fill(users[1].username.slice(0, 6));
  await pageA.waitForTimeout(1000);
  ok('发起群聊搜索请求带 keyword', modalSearchRequests.length > 0, modalSearchRequests[0] || 'none');
  ok('发起群聊搜索命中好友', (await modal.getByText(users[1].username).count()) > 0);
  await pageA.keyboard.press('Escape');
  await pageA.waitForTimeout(300);

  // ── 4) 会话列表按最新活跃排序 ──
  const singleConv = `single_${Math.min(idA, idB)}_${Math.max(idA, idB)}`;
  await sendMessage(pageA, singleConv, `单聊最新-${suffix}`);
  await pageA.goto(`${BASE}/chat`, { waitUntil: 'domcontentloaded' });
  await pageA.waitForTimeout(1500);
  let titles = await conversationTitles(pageA);
  ok('单聊有新消息后置顶', (titles[0] || '').includes(users[1].username), titles.slice(0, 3).join(' | '));

  await sleep(1200);
  await sendMessage(pageA, groupConv, `群聊最新-${suffix}`);
  await pageA.goto(`${BASE}/chat`, { waitUntil: 'domcontentloaded' });
  await pageA.waitForTimeout(1500);
  titles = await conversationTitles(pageA);
  ok('群聊有新消息后置顶', (titles[0] || '').includes(groupName), titles.slice(0, 3).join(' | '));
} catch (e) {
  ok('E2E 执行未抛异常', false, e?.message || String(e));
} finally {
  console.log('\n===== 搜索/排序 E2E 结果 =====');
  console.log(results.join('\n'));
  const failed = results.filter((r) => r.startsWith('FAIL')).length;
  console.log(`\n${results.length - failed}/${results.length} 通过`);
  for (const c of [ctxA, ctxB]) {
    if (c) await c.close().catch(() => {});
  }
  await browser.close().catch(() => {});
  process.exit(failed ? 1 : 0);
}
