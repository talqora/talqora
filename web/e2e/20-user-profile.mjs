// E2E 第二十段:聊天头像统一组件 + 用户详情页（私聊/群聊/本人/陌生人/好友请求/目录页统一详情）。
//
// 覆盖:
//   1) 私聊/群聊消息头像均为统一 ChatAvatar，点击进入 /profile/:id 详情页；
//   2) 好友详情：显示好友徽标/备注编辑/发消息/语音/视频；修改备注后进入单聊标题同步备注；
//   3) 群聊陌生人详情：显示非好友提示 + 来源群聊，点击「添加到通讯录」进入等待验证；
//   4) 对方收到好友申请后在群聊点开对方头像 → 显示「新朋友」可通过/拒绝；通过后变好友；
//   5) 发起方仍停留在详情页时经 WS friendListChanged 实时切回好友态；
//   6) 本人头像点击 → 本人资料页（无加好友/发消息操作），返回回到原会话；
//   7) 通讯录右侧统一使用同一详情面板。
//
// 运行(web:5173 / biz:3007 / gateway:8090 已起):
//   node web/e2e/20-user-profile.mjs
// 截图 /tmp/chat-e2e-shots/20-*.png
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
const pwd = 'Aa123456';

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

async function uiLogin(page, username) {
  await page.goto(`${BASE}/auth`, { waitUntil: 'domcontentloaded' });
  await sleep(1000);
  const inputs = page.locator('input:not([type=checkbox])');
  await inputs.nth(0).fill(username);
  await inputs.nth(1).fill(pwd);
  await page.locator('button[type=submit]').first().click();
  await page.waitForURL(/\/chat/, { timeout: 20000 });
  await page.waitForTimeout(1200);
}

async function readUserId(page) {
  const handle = await page.waitForFunction(() => {
    const raw = localStorage.getItem('persist:root');
    if (!raw) return false;
    try { return JSON.parse(JSON.parse(raw).user).id || false; } catch { return false; }
  }, null, { timeout: 20000 });
  return handle.jsonValue();
}

async function waitVisible(locator, timeout = 15000) {
  return locator.waitFor({ state: 'visible', timeout }).then(() => true).catch(() => false);
}

async function sendInChat(page, convId, text) {
  await page.goto(`${BASE}/chat/${convId}`, { waitUntil: 'domcontentloaded' });
  await sleep(1600);
  const ta = page.locator('textarea').first();
  await ta.waitFor({ state: 'visible', timeout: 10000 });
  await ta.fill(text);
  await page.getByRole('button', { name: /发送|Send/ }).first().click();
  await sleep(1500);
}

async function clickMessageAvatar(page, text) {
  const msg = page.locator('[data-testid="chat-message"]').filter({ hasText: text }).last();
  await msg.waitFor({ state: 'visible', timeout: 15000 });
  const avatar = msg.locator('[data-testid="chat-avatar"]').first();
  await avatar.waitFor({ state: 'visible', timeout: 8000 });
  await avatar.click();
}

const browser = await chromium.launch({ headless: true });
const contexts = [];
const pages = {};
try {
  // ── 1) 注册 A/B/C（A、B 先成为好友，C 保持陌生人）──
  const setupCtx = await browser.newContext({ ignoreHTTPSErrors: true });
  const setup = await setupCtx.newPage();
  await setup.goto(`${BASE}/auth`, { waitUntil: 'domcontentloaded' });
  await api(setup, '/api/check-username?username=probe');
  await api(setup, '/api/admin/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'admin', password: 'dev-admin-password' }),
  });
  const tag = Date.now().toString(36);
  const users = [
    { key: 'A', username: `pa${tag}` },
    { key: 'B', username: `pb${tag}` },
    { key: 'C', username: `pc${tag}` },
  ];
  for (const u of users) {
    const codeRes = await api(setup, '/api/admin/invite-codes', { method: 'POST', body: '{}' });
    const inviteCode = codeRes.body?.data?.code || '';
    const r = await api(setup, '/api/register', {
      method: 'POST',
      body: JSON.stringify({
        username: u.username,
        email: `${u.username}@e2e.test`,
        password: pwd,
        phone: null,
        nickname: u.username,
        avatar: '',
        bio: '',
        status: 'online',
        inviteCode,
      }),
    });
    ok(`注册用户 ${u.key}`, r.status < 400 && r.body?.success !== false, u.username);
  }
  await setupCtx.close();

  const ids = {};
  for (const u of users) {
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
    contexts.push(ctx);
    const page = await ctx.newPage();
    await uiLogin(page, u.username);
    ids[u.key] = await readUserId(page);
    pages[u.key] = page;
  }
  const pageA = pages.A;
  const pageB = pages.B;
  const pageC = pages.C;

  // A 加 B 为好友，B 同意
  await api(pageA, '/user/addFriend', {
    method: 'PUT',
    body: JSON.stringify({ userId: ids.A, friendId: ids.B }),
  });
  await api(pageB, '/user/replyFriendReq', {
    method: 'PUT',
    body: JSON.stringify({ userId: ids.B, friendId: ids.A, status: 'accepted' }),
  });
  await sleep(500);
  const flA = await api(pageA, `/user/getFriendList/${ids.A}`);
  const friendKeys = Object.keys(flA.body?.data?.friendId || {}).map(String);
  ok('A 好友列表只包含已通过的好友 B', friendKeys.includes(String(ids.B)) && !friendKeys.includes(String(ids.C)), JSON.stringify(friendKeys));

  // ── 2) 建群（A/B/C），B 发私聊，C/A 各发群消息 ──
  const grp = await api(pageA, '/group/create', {
    method: 'POST',
    body: JSON.stringify({ name: `资料群${tag}`, userId: String(ids.A), memberIds: [ids.B, ids.C] }),
  });
  const groupConvId = grp.body?.data?.conversationId || '';
  ok('创建 A/B/C 群聊', Boolean(groupConvId), groupConvId);
  const singleAB = `single_${Math.min(ids.A, ids.B)}_${Math.max(ids.A, ids.B)}`;
  const singleAC = `single_${Math.min(ids.A, ids.C)}_${Math.max(ids.A, ids.C)}`;

  await sendInChat(pageB, singleAB, 'B发来的私聊消息');
  await sendInChat(pageC, groupConvId, '群聊陌生人C发言');
  await sendInChat(pageA, groupConvId, 'A自己的群发言');

  // ── 3) 私聊：点好友头像 → 好友详情页 → 改备注 → 发消息进单聊 ──
  await pageA.goto(`${BASE}/chat/${singleAB}`, { waitUntil: 'domcontentloaded' });
  await sleep(1600);
  await clickMessageAvatar(pageA, 'B发来的私聊消息');
  await pageA.waitForURL(new RegExp(`/profile/${ids.B}$`), { timeout: 10000 }).catch(() => {});
  ok('私聊点击好友头像进入用户详情页', pageA.url().endsWith(`/profile/${ids.B}`), pageA.url());
  const detailVisible = await waitVisible(pageA.locator('[data-testid="user-detail-panel"]'), 10000);
  const relationFriendA = (await pageA.locator('[data-testid="user-detail-relation"]').innerText().catch(() => '')).trim();
  ok(
    '好友详情页展示好友徽标 + 发消息/语音/视频操作',
    detailVisible
      && /好友|Friend/.test(relationFriendA)
      && (await pageA.locator('[data-testid="user-detail-send-msg"]').isVisible().catch(() => false))
      && (await pageA.locator('[data-testid="user-detail-voice-call"]').isVisible().catch(() => false))
      && (await pageA.locator('[data-testid="user-detail-video-call"]').isVisible().catch(() => false)),
    `relation=${relationFriendA}`,
  );
  await pageA.screenshot({ path: SHOTS + '/20-user-profile-friend.png' });

  // 编辑备注（Enter 保存）
  await pageA.locator('[data-testid="user-detail-remark"]').click();
  const remarkInput = pageA.locator('[data-testid="user-detail-remark-input"]');
  await remarkInput.waitFor({ state: 'visible', timeout: 5000 });
  await remarkInput.fill('好友B备注');
  await remarkInput.press('Enter');
  let remarkOk = false;
  for (let i = 0; i < 10; i++) {
    const txt = await pageA.locator('[data-testid="user-detail-remark"]').innerText().catch(() => '');
    if (txt.includes('好友B备注')) { remarkOk = true; break; }
    await sleep(300);
  }
  ok('好友详情页可编辑备注并即时生效', remarkOk);

  // 点击发消息 → 进入单聊，且标题使用备注
  await pageA.locator('[data-testid="user-detail-send-msg"]').click();
  await pageA.waitForURL(new RegExp(`/chat/${singleAB}$`), { timeout: 10000 }).catch(() => {});
  await sleep(1200);
  const titleAfterRemark = await pageA.locator('[class*=chat_title]').first().innerText().catch(() => '');
  ok('详情页点击发消息进入单聊且会话标题同步备注', pageA.url().endsWith(singleAB) && titleAfterRemark.includes('好友B备注'), titleAfterRemark);

  // ── 4) 群聊：点陌生人 C 头像 → 非好友详情 → 添加到通讯录 ──
  await pageA.goto(`${BASE}/chat/${groupConvId}`, { waitUntil: 'domcontentloaded' });
  await sleep(1600);
  await clickMessageAvatar(pageA, '群聊陌生人C发言');
  await pageA.waitForURL(new RegExp(`/profile/${ids.C}$`), { timeout: 10000 }).catch(() => {});
  const relationStranger = (await pageA.locator('[data-testid="user-detail-relation"]').innerText().catch(() => '')).trim();
  const hintStranger = await pageA.locator('[data-testid="user-detail-hint"]').innerText().catch(() => '');
  const fromGroup = await pageA.locator('[data-testid="user-detail-from-group"]').innerText().catch(() => '');
  ok(
    '群聊点击陌生人头像进入详情页：非好友徽标 + 来源群聊 + 添加按钮',
    pageA.url().endsWith(`/profile/${ids.C}`)
      && /非好友|Not friend/.test(relationStranger)
      && /添加到通讯录|Add to contacts/.test(hintStranger + await pageA.locator('[data-testid="user-detail-add-friend"]').innerText().catch(() => ''))
      && fromGroup.includes('资料群'),
    `relation=${relationStranger}, from=${fromGroup}`,
  );
  await pageA.screenshot({ path: SHOTS + '/20-user-profile-stranger.png' });

  await pageA.locator('[data-testid="user-detail-add-friend"]').click();
  const pendingOutVisible = await waitVisible(pageA.locator('[data-testid="user-detail-pending-out"]'), 8000);
  const relationPending = (await pageA.locator('[data-testid="user-detail-relation"]').innerText().catch(() => '')).trim();
  ok('陌生人点击添加到通讯录 → 等待对方验证', pendingOutVisible && /待验证|Pending/.test(relationPending), relationPending);

  // ── 5) C 视角：群聊点 A 头像 → 新朋友申请 → 通过验证；A 详情页实时变为好友 ──
  await pageC.goto(`${BASE}/chat/${groupConvId}`, { waitUntil: 'domcontentloaded' });
  await sleep(1600);
  await clickMessageAvatar(pageC, 'A自己的群发言');
  await pageC.waitForURL(new RegExp(`/profile/${ids.A}$`), { timeout: 10000 }).catch(() => {});
  await waitVisible(pageC.locator('[data-testid="user-detail-panel"]'), 8000);
  const relationIncoming = (await pageC.locator('[data-testid="user-detail-relation"]').innerText().catch(() => '')).trim();
  const canAccept = await pageC.locator('[data-testid="user-detail-accept-friend"]').isVisible().catch(() => false);
  ok('收到好友申请的详情页展示「新朋友」并可接受/拒绝', /新朋友|New friend/.test(relationIncoming) && canAccept, relationIncoming);
  await pageC.screenshot({ path: SHOTS + '/20-user-profile-pending-in.png' });
  await pageC.locator('[data-testid="user-detail-accept-friend"]').click();
  let acceptedOnC = false;
  for (let i = 0; i < 15; i++) {
    const rel = (await pageC.locator('[data-testid="user-detail-relation"]').innerText().catch(() => '')).trim();
    const sendVisible = await pageC.locator('[data-testid="user-detail-send-msg"]').isVisible().catch(() => false);
    if (/好友|Friend/.test(rel) && sendVisible) { acceptedOnC = true; break; }
    await sleep(400);
  }
  ok('通过好友验证后详情页立即切为好友并出现发消息操作', acceptedOnC);

  // A 仍停留在 C 详情页：WS friendListChanged 刷新好友列表后自动变好友
  let acceptedOnA = false;
  for (let i = 0; i < 25; i++) {
    const rel = (await pageA.locator('[data-testid="user-detail-relation"]').innerText().catch(() => '')).trim();
    const sendVisible = await pageA.locator('[data-testid="user-detail-send-msg"]').isVisible().catch(() => false);
    if (/好友|Friend/.test(rel) && sendVisible) { acceptedOnA = true; break; }
    await sleep(500);
  }
  ok('对方通过后发起方详情页经实时事件自动切为好友', acceptedOnA);

  // 好友 C 详情页发消息 → 进入新建单聊
  await pageA.locator('[data-testid="user-detail-send-msg"]').click();
  await pageA.waitForURL(new RegExp(`/chat/${singleAC}$`), { timeout: 10000 }).catch(() => {});
  ok('新好友详情页发消息可进入单聊会话', pageA.url().endsWith(singleAC), pageA.url());

  // ── 6) 本人头像 → 本人资料页，返回回到会话 ──
  await pageA.goto(`${BASE}/chat/${groupConvId}`, { waitUntil: 'domcontentloaded' });
  await sleep(1600);
  await clickMessageAvatar(pageA, 'A自己的群发言');
  await pageA.waitForURL(new RegExp(`/profile/${ids.A}$`), { timeout: 10000 }).catch(() => {});
  await waitVisible(pageA.locator('[data-testid="user-detail-panel"]'), 8000);
  const relationSelf = (await pageA.locator('[data-testid="user-detail-relation"]').innerText().catch(() => '')).trim();
  const selfEmail = await pageA.locator('[data-testid="user-detail-email"]').innerText().catch(() => '');
  const selfHasActions =
    (await pageA.locator('[data-testid="user-detail-send-msg"]').count()) > 0
    || (await pageA.locator('[data-testid="user-detail-add-friend"]').count()) > 0;
  ok(
    '点击本人头像进入本人详情页（我徽标/邮箱，无好友操作）',
    /我|Me/.test(relationSelf) && selfEmail.includes(`${users[0].username}@e2e.test`) && !selfHasActions,
    `relation=${relationSelf}, email=${selfEmail}`,
  );
  await pageA.screenshot({ path: SHOTS + '/20-user-profile-self.png' });
  await pageA.locator('[data-testid="user-detail-back-btn"]').click();
  await sleep(1200);
  ok('本人详情页返回按钮回到原群聊会话', pageA.url().endsWith(`/chat/${groupConvId}`), pageA.url());

  // ── 7) 通讯录右侧复用同一详情面板 ──
  await pageA.goto(`${BASE}/directory`, { waitUntil: 'domcontentloaded' });
  await sleep(1800);
  // 之前已把 B 备注成「好友B备注」，联系人行展示备注而非 username
  const contactRow = pageA.locator('[class*=display_item]').filter({ hasText: '好友B备注' }).first();
  const hasContact = await waitVisible(contactRow, 8000);
  if (hasContact) await contactRow.click();
  await sleep(1200);
  const dirVisible = await waitVisible(pageA.locator('[data-testid="user-detail-panel"]'), 8000);
  const dirRelation = (await pageA.locator('[data-testid="user-detail-relation"]').innerText().catch(() => '')).trim();
  const dirSend = await pageA.locator('[data-testid="user-detail-send-msg"]').isVisible().catch(() => false);
  ok('通讯录好友详情复用统一详情面板（好友态 + 发消息）', hasContact && dirVisible && /好友|Friend/.test(dirRelation) && dirSend, `relation=${dirRelation}`);
  await pageA.screenshot({ path: SHOTS + '/20-user-profile-directory.png' });

  // ── 8) 左侧栏本人头像也进入统一本人详情页 ──
  await pageA.locator('[class*=left_nav_item_avatar]').first().click();
  await pageA.waitForURL(new RegExp(`/profile/${ids.A}$`), { timeout: 8000 }).catch(() => {});
  await sleep(600);
  const navSelfRelation = (await pageA.locator('[data-testid="user-detail-relation"]').innerText().catch(() => '')).trim();
  ok('左侧栏本人头像进入统一本人详情页', pageA.url().endsWith(`/profile/${ids.A}`) && /我|Me/.test(navSelfRelation), navSelfRelation);

  console.log('\n=== 20-user-profile: ' + (results.every((r) => r.startsWith('PASS')) ? 'ALL PASS' : 'FAILED') + ' ===');
  const failCnt = results.filter((r) => r.startsWith('FAIL')).length;
  if (failCnt > 0) process.exitCode = 1;
} catch (e) {
  console.error('EXCEPTION', e);
  console.log('\n=== 20-user-profile: FAILED ===');
  process.exitCode = 1;
} finally {
  for (const ctx of contexts) await ctx.close().catch(() => {});
  await browser.close();
}
