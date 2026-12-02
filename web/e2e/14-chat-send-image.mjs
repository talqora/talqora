// E2E 第十四段:聊天「图片直发」全链路(真实上传 + 跨用户可见)。
//
// 覆盖:
//   1) 点输入框「图片」图标 → 直接拉起系统文件选择器(无中转上传弹窗)
//   2) 选图后自动 POST /api/upload/single 成功(200, 返回 url/md5)
//   3) 图片以 file 消息经 WS 上行,下行回显为图片气泡,且 <img> 真实加载(naturalWidth>0)
//   4) 对端用户重新打开会话,从历史消息里也能看到同一张图片
//
// 运行(需要 web:5173 / biz:3007 / gateway:8090 / S3:9000 已起):
//   node e2e/14-chat-send-image.mjs
import { execSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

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
const SHOTS = '/tmp/chat-e2e-shots';
mkdirSync(SHOTS, { recursive: true });

const results = [];
const ok = (name, cond, extra = '') => {
  const line = `${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`;
  results.push(line);
  console.log(line);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 生成一张 16×16 的纯色 PNG(不依赖本地图片文件)
function tinyPng() {
  const w = 16;
  const h = 16;
  // 每张图内容随机：避免命中服务端 MD5 秒传，确保走真实上传路径
  const seed = Math.floor(Math.random() * 256);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const off = y * (w * 3 + 1);
    raw[off] = 0;
    for (let x = 0; x < w; x++) {
      raw[off + 1 + x * 3] = (40 + x * 10 + seed) % 256;
      raw[off + 2 + x * 3] = (120 + y * 5 + seed) % 256;
      raw[off + 3 + x * 3] = (200 + seed) % 256;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c;
}

// 页面内 API 调用(自动带 CSRF)
async function api(page, pathname, init = {}) {
  return page.evaluate(
    async ({ pathname, init }) => {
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
    },
    { pathname, init },
  );
}

const browser = await chromium.launch({ headless: true });
const ctxA = await browser.newContext({ ignoreHTTPSErrors: true });
const ctxB = await browser.newContext({ ignoreHTTPSErrors: true });
const pageA = await ctxA.newPage();
const pageB = await ctxB.newPage();

const tag = Date.now().toString(36);
const userA = 'imga' + tag;
const userB = 'imgb' + tag;
const pwd = 'Aa123456';

try {
  // ── 1) 管理员生成两枚邀请码(dev 凭据) ──
  await pageA.goto(BASE + '/auth');
  await sleep(1200);
  const inviteA = await pageA.evaluate(async () => {
    const csrf0 = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || '';
    const login = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf0 },
      body: JSON.stringify({ username: 'admin', password: 'dev-admin-password' }),
    });
    if (!login.ok) return '';
    const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || '';
    const r = await fetch('/api/admin/invite-codes', { method: 'POST', headers: { 'X-CSRF-Token': csrf } });
    const j = await r.json();
    return (j.data && j.data.code) || '';
  });
  const inviteB = await pageA.evaluate(async () => {
    const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || '';
    const r = await fetch('/api/admin/invite-codes', { method: 'POST', headers: { 'X-CSRF-Token': csrf } });
    const j = await r.json();
    return (j.data && j.data.code) || '';
  });
  ok('生成两枚邀请码', !!inviteA && !!inviteB);

  // ── 2) 注册 A/B 并登录 ──
  const regA = await api(pageA, '/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: userA, email: userA + '@e2e.test', password: pwd, inviteCode: inviteA }),
  });
  const regB = await api(pageA, '/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: userB, email: userB + '@e2e.test', password: pwd, inviteCode: inviteB }),
  });
  ok('注册 A', regA.status === 200 || regA.status === 201, `status=${regA.status}`);
  ok('注册 B', regB.status === 200 || regB.status === 201, `status=${regB.status}`);
  const idA = regA.body?.data?.id;
  const idB = regB.body?.data?.id;
  ok('拿到 A/B userId', idA > 0 && idB > 0, `A=${idA} B=${idB}`);

  // 用登录页走真实登录：前端登录态存 redux persist，不能只调 API 写 cookie
  const uiLogin = async (page, u, p) => {
    await page.goto(BASE + '/auth');
    await sleep(1200);
    const ins = page.locator('input:not([type=checkbox])');
    await ins.nth(0).fill(u);
    await ins.nth(1).fill(p);
    await page.locator('button[type=submit]').first().click();
    await sleep(3000);
  };
  await uiLogin(pageA, userA, pwd);
  await pageA.goto(BASE + '/chat');
  await sleep(2200);
  ok('A 登录进入 /chat', !pageA.url().includes('/auth'), pageA.url());

  // B 登录
  await uiLogin(pageB, userB, pwd);
  await pageB.goto(BASE + '/chat');
  await sleep(2200);
  ok('B 登录进入 /chat', !pageB.url().includes('/auth'), pageB.url());

  // ── 3) 加好友并同意 ──
  const add = await api(pageA, '/user/addFriend', {
    method: 'PUT',
    body: JSON.stringify({ userId: idA, friendId: idB }),
  });
  ok('A 加 B 为好友', add.status === 200, `status=${add.status}`);
  const reply = await api(pageB, '/user/replyFriendReq', {
    method: 'PUT',
    body: JSON.stringify({ userId: idB, friendId: idA, status: 'accepted' }),
  });
  ok('B 同意好友请求', reply.status === 200, `status=${reply.status}`);

  // ── 4) A 打开与 B 的单聊,点「图片」→ 系统选择器 → 选图上传 ──
  const convId = `single_${Math.min(idA, idB)}_${Math.max(idA, idB)}`;
  await pageA.goto(`${BASE}/chat/${convId}`);
  await sleep(2000);
  ok('A 进入单聊会话', (await pageA.locator('[class*=chat_body]').count()) > 0);

  const imageBtn = pageA.locator('i.icon-image').first();
  ok('输入框出现「图片」入口', (await imageBtn.count()) > 0);

  const uploadResp = pageA.waitForResponse(
    (r) => r.url().includes('/api/upload/single') && r.request().method() === 'POST',
    { timeout: 20000 },
  );
  const chooserPromise = pageA.waitForEvent('filechooser', { timeout: 8000 });
  await imageBtn.click();
  const chooser = await chooserPromise;
  ok('点击图片直接拉起系统文件选择器(无中转弹窗)', true);
  ok('页面不存在旧上传弹窗', (await pageA.locator('[class*=file_uploader_container]').count()) === 0);
  await chooser.setFiles({
    name: 'e2e-photo.png',
    mimeType: 'image/png',
    buffer: tinyPng(),
  });

  const up = await uploadResp;
  const upBody = await up.json().catch(() => ({}));
  ok('图片上传接口返回 200', up.status() === 200, `status=${up.status()}`);
  ok('上传响应带 url/md5', !!(upBody?.data?.url && upBody?.data?.md5));

  // 图片气泡(o)真实渲染并加载成功
  const imgSel = '[class*=image_message] img';
  await pageA.waitForSelector(imgSel, { timeout: 20000 }).catch(() => {});
  const imgA = pageA.locator(imgSel).last();
  ok('A 侧出现图片气泡', (await pageA.locator(imgSel).count()) > 0);
  if ((await imgA.count()) > 0) {
    await pageA.waitForTimeout(1200); // 等 img 真正解码
    const state = await imgA.evaluate((el) => ({
      src: el.getAttribute('src') || '',
      w: el.naturalWidth,
      h: el.naturalHeight,
    }));
    ok('图片 src 指向上传返回的 URL', state.src.includes(upBody?.data?.url?.split('/').pop() || '__none__'), state.src);
    ok('图片真实加载(naturalWidth>0)', state.w > 0, `naturalWidth=${state.w}`);
  }
  await pageA.screenshot({ path: path.join(SHOTS, '14-image-A.png'), fullPage: false });

  // ── 5) B 重新打开会话,历史消息里也能看到图片 ──
  await pageB.goto(`${BASE}/chat/${convId}`);
  await sleep(2500);
  await pageB.waitForSelector(imgSel, { timeout: 15000 }).catch(() => {});
  const imgB = pageB.locator(imgSel).last();
  ok('B 侧历史消息出现图片气泡', (await pageB.locator(imgSel).count()) > 0);
  if ((await imgB.count()) > 0) {
    await pageB.waitForTimeout(1200);
    const wB = await imgB.evaluate((el) => el.naturalWidth);
    ok('B 侧图片真实加载(naturalWidth>0)', wB > 0, `naturalWidth=${wB}`);
  }
  await pageB.screenshot({ path: path.join(SHOTS, '14-image-B.png'), fullPage: false });

  // ── 6) 移动端 ＋ 面板「相册」同样直拉系统选择器(不再弹中转面板) ──
  const ctxM = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const pageM = await ctxM.newPage();
  await uiLogin(pageM, userA, pwd);
  await pageM.goto(`${BASE}/chat/${convId}`);
  await sleep(2000);
  await pageM.locator('button[aria-label=more]').first().click();
  await sleep(500);
  // headless 新 context 默认 en-US：文案断言中英双备
  const albumCell = pageM.getByText(/相册|Album/).first();
  ok('移动端 ＋ 面板出现「相册」', (await albumCell.count()) > 0);
  const chooserM = pageM.waitForEvent('filechooser', { timeout: 8000 });
  await albumCell.click();
  await chooserM;
  ok('移动端点「相册」直接拉起系统选择器', true);
  await pageM.screenshot({ path: path.join(SHOTS, '14-image-mobile.png'), fullPage: false });
  await ctxM.close();

  // ── 7) 通用 FileUploader 组件(debug 页):选择即传 ──
  await pageA.goto(BASE + '/debug/upload');
  await sleep(1800);
  const up2 = pageA.waitForResponse(
    (r) => r.url().includes('/api/upload/single') && r.request().method() === 'POST',
    { timeout: 20000 },
  );
  await pageA.locator('input[type=file]').first().setInputFiles({
    name: 'debug-photo.png',
    mimeType: 'image/png',
    buffer: tinyPng(),
  });
  const r2 = await up2;
  await sleep(800);
  ok('FileUploader 选择即上传返回 200', r2.status() === 200, `status=${r2.status()}`);
  ok('FileUploader 列表出现「已完成」', (await pageA.getByText('已完成').count()) > 0);
  await pageA.screenshot({ path: path.join(SHOTS, '14-file-uploader-debug.png'), fullPage: false });

  // ── 8) 大文件走分片：> chunkSize(2MB) 应触发 /upload/chunk + /upload/merge ──
  const big = Buffer.alloc(6 * 1024 * 1024);
  const bigSeed = Math.floor(Math.random() * 251); // 随机内容：每次新建分片会话，避免历史残留干扰
  for (let i = 0; i < big.length; i += 997) big[i] = (i + bigSeed) % 251;
  const mergeResp = pageA.waitForResponse(
    (r) => r.url().includes('/api/upload/merge') && r.request().method() === 'POST',
    { timeout: 40000 },
  );
  await pageA.locator('input[type=file]').nth(1).setInputFiles({
    name: 'big-file.bin',
    mimeType: 'application/octet-stream',
    buffer: big,
  });
  const mr = await mergeResp;
  await sleep(800);
  ok('大文件分片 merge 返回 200', mr.status() === 200, `status=${mr.status()}`);
} catch (e) {
  ok('EXCEPTION', false, e && e.message ? e.message : String(e));
} finally {
  const failed = results.filter((r) => !r.startsWith('PASS'));
  console.log('\n=== 14-chat-send-image: ' + (failed.length === 0 ? 'ALL PASS' : failed.length + ' FAILED') + ' ===');
  await browser.close();
  process.exit(failed.length === 0 ? 0 : 1);
}
