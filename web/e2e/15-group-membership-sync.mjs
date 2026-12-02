// E2E 第十五段:群成员变化的实时同步(不刷新页面)。
//
// 覆盖(全部在 B/C 页面"不刷新"的前提下):
//   1) A 建群时勾选 B → B 的会话列表立即出现该群,并排在第一项
//   2) A 事后通过「添加成员」拉 C → C 的列表立即出现该群,并排在第一项
//   3) A 改群名 → B/C 列表里的群标题同步变化
//   4) A 在群里发消息 → B/C 列表预览更新,群仍排在第一项
//
// 运行(web:5173 / biz:3007 / gateway:8090 已起):
//   node e2e/15-group-membership-sync.mjs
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

const firstItemText = (page) => page.locator('[class*=display_item]').first().innerText().catch(() => '');

const browser = await chromium.launch({ headless: true });
const ctxA = await browser.newContext({ ignoreHTTPSErrors: true });
const ctxB = await browser.newContext({ ignoreHTTPSErrors: true });
const ctxC = await browser.newContext({ ignoreHTTPSErrors: true });
const pageA = await ctxA.newPage();
const pageB = await ctxB.newPage();
const pageC = await ctxC.newPage();

const tag = Date.now().toString(36);
const names = { A: 'gya' + tag, B: 'gyb' + tag, C: 'gyc' + tag };
const pwd = 'Aa123456';
const groupName = 'syncgrp' + tag;
const renamed = 'renamed' + tag;

try {
  // ── 邀请码 + 注册三个账号 ──
  await pageA.goto(BASE + '/auth');
  await sleep(1200);
  const invites = [];
  for (let i = 0; i < 3; i++) {
    invites.push(await pageA.evaluate(async (first) => {
      if (first) {
        const csrf0 = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || '';
        await fetch('/api/admin/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf0 },
          body: JSON.stringify({ username: 'admin', password: 'dev-admin-password' }),
        });
      }
      const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || '';
      const r = await fetch('/api/admin/invite-codes', { method: 'POST', headers: { 'X-CSRF-Token': csrf } });
      const j = await r.json();
      return (j.data && j.data.code) || '';
    }, i === 0));
  }
  ok('生成 3 枚邀请码', invites.every(Boolean));

  const ids = {};
  for (const k of ['A', 'B', 'C']) {
    const r = await api(pageA, '/api/register', {
      method: 'POST',
      body: JSON.stringify({ username: names[k], email: names[k] + '@e2e.test', password: pwd, inviteCode: invites.pop() }),
    });
    ids[k] = r.body?.data?.id;
  }
  ok('注册 A/B/C', ids.A > 0 && ids.B > 0 && ids.C > 0, `A=${ids.A} B=${ids.B} C=${ids.C}`);

  const uiLogin = async (page, u) => {
    await page.goto(BASE + '/auth');
    await sleep(1200);
    const ins = page.locator('input:not([type=checkbox])');
    await ins.nth(0).fill(u);
    await ins.nth(1).fill(pwd);
    await page.locator('button[type=submit]').first().click();
    await sleep(3000);
  };
  await uiLogin(pageA, names.A);
  await uiLogin(pageB, names.B);
  await uiLogin(pageC, names.C);
  ok('三个账号登录成功', !pageA.url().includes('/auth') && !pageB.url().includes('/auth') && !pageC.url().includes('/auth'));

  // ── 好友关系 A-B / A-C ──
  for (const k of ['B', 'C']) {
    await api(pageA, '/user/addFriend', { method: 'PUT', body: JSON.stringify({ userId: ids.A, friendId: ids[k] }) });
  }
  for (const [page, k] of [[pageB, 'B'], [pageC, 'C']]) {
    await api(page, '/user/replyFriendReq', {
      method: 'PUT',
      body: JSON.stringify({ userId: ids[k], friendId: ids.A, status: 'accepted' }),
    });
  }

  // B/C 停在会话列表,不再刷新
  await pageB.goto(BASE + '/chat');
  await pageC.goto(BASE + '/chat');
  await sleep(2500);

  // ── 1) A 建群时拉 B ──
  const created = await api(pageA, '/group/create', {
    method: 'POST',
    body: JSON.stringify({ name: groupName, userId: String(ids.A), memberIds: [ids.B] }),
  });
  ok('A 建群(含 B)', created.status === 200, `status=${created.status}`);
  const gid = created.body?.data?.groupId;
  const convId = created.body?.data?.conversationId;
  await sleep(1800);
  const bFirst = await firstItemText(pageB);
  ok('B 不刷新,列表出现新群', bFirst.includes(groupName), bFirst.replace(/\s+/g, ' ').slice(0, 60));
  ok('B 列表新群排在第一项', bFirst.includes(groupName));

  // ── 2) A 通过「添加成员」拉 C ──
  const added = await api(pageA, '/group/addMembers', {
    method: 'POST',
    body: JSON.stringify({ groupId: gid, userId: String(ids.A), memberIds: [ids.C] }),
  });
  ok('A 添加成员 C', added.status === 200, `status=${added.status}`);
  await sleep(1800);
  const cFirst = await firstItemText(pageC);
  ok('C 不刷新,列表出现新群', cFirst.includes(groupName), cFirst.replace(/\s+/g, ' ').slice(0, 60));
  ok('C 列表新群排在第一项', cFirst.includes(groupName));

  // ── 3) A 改群名 → B/C 标题同步 ──
  const renamedResp = await api(pageA, '/group/rename', {
    method: 'PUT',
    body: JSON.stringify({ groupId: gid, userId: String(ids.A), name: renamed }),
  });
  ok('A 改群名', renamedResp.status === 200, `status=${renamedResp.status}`);
  await sleep(1800);
  const bAfterRename = await firstItemText(pageB);
  const cAfterRename = await firstItemText(pageC);
  ok('B 不刷新,群名同步', bAfterRename.includes(renamed), bAfterRename.replace(/\s+/g, ' ').slice(0, 60));
  ok('C 不刷新,群名同步', cAfterRename.includes(renamed), cAfterRename.replace(/\s+/g, ' ').slice(0, 60));

  // ── 4) A 在群里发消息 → B/C 预览更新 ──
  await pageA.goto(`${BASE}/chat/${convId}`);
  await sleep(2000);
  const text = 'hi-' + tag;
  const composer = pageA.locator('textarea').first();
  await composer.fill(text);
  await pageA.getByRole('button', { name: /发送|Send/ }).last().click();
  await sleep(2200);
  const bPreview = await firstItemText(pageB);
  const cPreview = await firstItemText(pageC);
  ok('B 预览出现群消息且群仍第一', bPreview.includes(text), bPreview.replace(/\s+/g, ' ').slice(0, 60));
  ok('C 预览出现群消息且群仍第一', cPreview.includes(text), cPreview.replace(/\s+/g, ' ').slice(0, 60));

  await pageB.screenshot({ path: '/tmp/chat-e2e-shots/15-group-sync-B.png' });
  await pageC.screenshot({ path: '/tmp/chat-e2e-shots/15-group-sync-C.png' });
} catch (e) {
  ok('EXCEPTION', false, e && e.message ? e.message : String(e));
} finally {
  const failed = results.filter((r) => !r.startsWith('PASS'));
  console.log('\n=== 15-group-membership-sync: ' + (failed.length === 0 ? 'ALL PASS' : failed.length + ' FAILED') + ' ===');
  await browser.close();
  process.exit(failed.length === 0 ? 0 : 1);
}
