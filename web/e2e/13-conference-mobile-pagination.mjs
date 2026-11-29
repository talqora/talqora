// E2E 第十三段:移动端会议分页。
//
// 5 人入会 → A 切到 390×844 移动端 → 每页 4 个正方形 tile → 底部翻页到第 2 页 →
// 未在当前页的远端音频仍有隐藏 audio 旁路。
//
// 运行(需要 web:5173 / biz:3007 / gateway:8090 已起):
//   node e2e/13-conference-mobile-pagination.mjs
import { execSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';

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
const SHOTS = '/tmp/conference-e2e-shots';
mkdirSync(SHOTS, { recursive: true });

const results = [];
const ok = (name, cond, extra = '') => {
  const line = `${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`;
  results.push(line);
  console.log(line);
};

async function api(page, pathname, init = {}) {
  return page.evaluate(
    async ({ pathname, init }) => {
      const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || '';
      const r = await fetch(pathname, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrf,
          ...(init.headers || {}),
        },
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

const browser = await chromium.launch({
  headless: true,
  args: [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--allow-insecure-localhost',
  ],
});

async function newContext(viewport = { width: 1280, height: 820 }) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport });
  await ctx.grantPermissions(['camera', 'microphone'], { origin: BASE });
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
        const id = JSON.parse(JSON.parse(raw).user).id;
        return id || false;
      } catch {
        return false;
      }
    },
    null,
    { timeout: 20000 },
  );
  return handle.jsonValue();
}

async function waitTiles(page, n, timeout = 30000) {
  await page.waitForFunction(
    (n) => document.querySelectorAll('[data-testid="conf-tile"]').length === n,
    n,
    { timeout },
  );
}

const contexts = [];
try {
  const setupCtx = await browser.newContext({ ignoreHTTPSErrors: true });
  const setup = await setupCtx.newPage();
  await setup.goto(`${BASE}/auth`, { waitUntil: 'domcontentloaded' });
  await setup.waitForTimeout(800);

  const admin = await api(setup, '/api/admin/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'admin', password: 'dev-admin-password' }),
  });
  ok('管理员登录', admin.status === 200 && admin.body?.success !== false, `status=${admin.status}`);

  const codes = [];
  for (let i = 0; i < 5; i++) {
    const r = await api(setup, '/api/admin/invite-codes', { method: 'POST', body: '{}' });
    codes.push(r.body?.data?.code || '');
  }
  ok('生成 5 枚邀请码', codes.every(Boolean));

  const suffix = Date.now().toString(36);
  const users = ['ma', 'mb', 'mc', 'md', 'me'].map((p, i) => ({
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
  await setupCtx.close();

  const pages = [];
  const ids = [];
  for (const u of users) {
    const ctx = await newContext();
    contexts.push(ctx);
    const page = await ctx.newPage();
    await uiLogin(page, u.username, u.password);
    pages.push(page);
    ids.push(await readUserId(page));
  }
  ok('5 人登录并拿到 userId', ids.every(Boolean), ids.join(','));

  const created = await api(pages[0], '/group/create', {
    method: 'POST',
    body: JSON.stringify({ userId: String(ids[0]), memberIds: ids.slice(1), name: `移动分页${suffix}` }),
  });
  const conversationId = created.body?.data?.conversationId;
  ok(
    'A 创建五人群',
    created.status === 200 && !!conversationId,
    `status=${created.status} conv=${conversationId} body=${JSON.stringify(created.body)}`,
  );

  const chatUrl = `${BASE}/chat/${conversationId}`;
  for (const page of pages) {
    await page.goto(chatUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1200);
  }

  const [pageA] = pages;
  await pageA.locator('[data-testid="conf-entry"]').click();
  await waitTiles(pageA, 1, 20000);
  ok('A 发起会议', true);

  for (const page of pages.slice(1)) {
    await page.locator('[data-testid="conf-capsule"]').waitFor({ timeout: 20000 });
    await page.locator('[data-testid="conf-capsule"]').click();
  }
  await waitTiles(pageA, 5, 35000);
  ok('A 看到 5 人画面', true);

  await pageA.setViewportSize({ width: 390, height: 844 });
  await pageA.waitForTimeout(700);

  await pageA.locator('[data-testid="conf-pager"]').waitFor({ timeout: 10000 });
  ok('移动端出现底部翻页器', true);
  ok('第 1 页有 4 个画面', (await pageA.locator('[data-testid="conf-tile"]').count()) === 4);
  ok(
    '第 1 页页码正确',
    (await pageA.locator('[data-testid="conf-pager"]').innerText()).includes('1 / 2'),
    await pageA.locator('[data-testid="conf-pager"]').innerText(),
  );

  const firstTile = await pageA.locator('[data-testid="conf-tile"]').first().boundingBox();
  ok(
    '移动端画面为正方形',
    !!firstTile && Math.abs(firstTile.width - firstTile.height) <= 2,
    JSON.stringify(firstTile),
  );
  ok(
    '第 1 页保留第 5 人的音频旁路',
    (await pageA.locator('[data-testid="conf-audio-sink"]').count()) === 1,
  );
  await pageA.screenshot({ path: `${SHOTS}/12-mobile-page1.png` }).catch(() => {});

  await pageA.locator('[data-testid="conf-page-next"]').click();
  await waitTiles(pageA, 1, 10000);
  ok('翻到第 2 页只剩 1 个画面', true);
  ok(
    '第 2 页页码正确',
    (await pageA.locator('[data-testid="conf-pager"]').innerText()).includes('2 / 2'),
    await pageA.locator('[data-testid="conf-pager"]').innerText(),
  );
  const secondPageTile = await pageA.locator('[data-testid="conf-tile"]').first().boundingBox();
  ok(
    '第 2 页画面仍为正方形',
    !!secondPageTile && Math.abs(secondPageTile.width - secondPageTile.height) <= 2,
    JSON.stringify(secondPageTile),
  );
  ok(
    '第 2 页保留其余 3 人音频旁路',
    (await pageA.locator('[data-testid="conf-audio-sink"]').count()) === 3,
  );
  await pageA.screenshot({ path: `${SHOTS}/13-mobile-page2.png` }).catch(() => {});

  await pageA.locator('[data-testid="conf-page-prev"]').click();
  await waitTiles(pageA, 4, 10000);
  ok('返回第 1 页恢复 4 人画面', true);
} catch (e) {
  ok('E2E 执行未抛异常', false, e?.message || String(e));
} finally {
  await browser.close().catch(() => undefined);
  console.log(`\n===== 移动分页结果 =====\n${results.join('\n')}\n`);
  const failed = results.filter((r) => r.startsWith('FAIL')).length;
  console.log(`${results.length - failed}/${results.length} 通过`);
  process.exitCode = failed ? 1 : 0;
}
