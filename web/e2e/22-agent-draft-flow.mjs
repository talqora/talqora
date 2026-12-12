// E2E 第二十二段:草稿发送/丢弃端到端(D4 三级授权)。
//
// 前置:草稿由 LLM 决策产生(不可控),本脚本用 DB 直插构造。
// 覆盖:
//   1) UI 注册 A/B、加好友、A 建群、A 开 AI 额度;
//   2) 拿到 A 的本地 id(agent-server rag.users.id,subject 对应 biz id);
//   3) DB 直插一条草稿(drafted_replies status=draft);
//   4) A 打开 /agent → Proactive tab → 断言草稿卡出现且文本含草稿内容;
//   5) 点「发送」→ 等 2s → 断言群里出现草稿内容 + 草稿卡消失;
//   6) 再插一条草稿 → 点「丢弃」→ 断言草稿卡消失 + 群里无该内容;
//   7) 截图。
//
// 运行(web:5173 / biz:3007 / gateway:8090 / rag-http:3101 已起):
//   node e2e/22-agent-draft-flow.mjs
// 截图 /tmp/chat-e2e-shots/22-*.png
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

// agent-server PG 查询(经 docker exec)。-q 抑制 INSERT 的命令标签行。
function psql(sql, quiet = false) {
  try {
    const q = quiet ? ' -q' : '';
    return execSync(
      `docker exec agent-postgres psql -U agent -d agent_server${q} -tAc "${sql}"`,
      { timeout: 8000 },
    ).toString().trim();
  } catch (e) {
    return 'ERR:' + (e.message || e);
  }
}

// 直插一条草稿,返回草稿 id。
function insertDraft(localUserId, conversationId, content) {
  const safeContent = content.replace(/'/g, "''");
  const sql = `INSERT INTO rag.drafted_replies (user_id, conversation_id, content, status) VALUES (${localUserId}, '${conversationId}', '${safeContent}', 'draft') RETURNING id`;
  const out = psql(sql, true);
  // RETURNING id 输出可能是多行(命令标签已被 -q 抑制),取首个纯数字行。
  const m = out.match(/\d+/);
  return m ? Number(m[0]) : 0;
}

// 从 biz 拉群消息文本(拼接),用于断言群里是否出现某内容。
async function pullGroupText(page, gid) {
  const r = await api(page, `/user/messages?conversationId=group_${gid}`);
  const arr = r.body?.data ?? [];
  if (!Array.isArray(arr)) return '';
  return arr.map((m) => m.content || '').join('\n');
}

const browser = await chromium.launch({ headless: true });
const ctxA = await browser.newContext({ ignoreHTTPSErrors: true });
const ctxB = await browser.newContext({ ignoreHTTPSErrors: true });
const pageA = await ctxA.newPage();
const pageB = await ctxB.newPage();

const tag = Date.now().toString(36);
const names = { A: 'dra' + tag, B: 'drb' + tag };
const pwd = 'Aa123456';
const draft1 = '这是草稿回复内容-发送' + tag;
const draft2 = '这是草稿回复内容-丢弃' + tag;

try {
  // ── 1) UI 注册 A ──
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

  // ── 2) B 注册 + 登录 ──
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

  // ── 3) 加好友 + 建群 ──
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
  ok('A/B 注册登录并建群', idA > 0 && idB > 0 && gid > 0, `gid=${gid}`);

  // ── 4) A 开 AI 额度 ──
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

  // ── 5) 进入 /agent 触发一键鉴权(zero-touch 建本地账号),再拿本地 id ──
  await pageA.goto(BASE + '/agent');
  await sleep(4000); // 等 ensureAgentToken + agentMe(zero-touch 建号)完成
  const localIdRaw = psql(`SELECT id FROM rag.users WHERE subject='${idA}' ORDER BY id DESC LIMIT 1`);
  const localId = /^\d+$/.test(localIdRaw) ? Number(localIdRaw) : 0;
  ok('拿到 A 的本地 id(rag.users.id)', localId > 0, `localId=${localId} bizId=${idA}`);

  // ── 6) DB 直插草稿 1 → 断言草稿卡出现 → 点发送 → 群里出现 + 卡消失 ──
  const d1 = insertDraft(localId, `group_${gid}`, draft1);
  ok('草稿 1 已直插 DB', d1 > 0, `draftId=${d1}`);

  // 草稿列表只在 ProactiveTab 挂载时 loadDrafts 一次;agentView 的 tab 是常驻挂载
  // 切显隐不重载。故插库后必须 reload 页面重新挂载,再切到 proactive tab。
  await pageA.goto(BASE + '/agent');
  await sleep(3000);
  await pageA.getByText(/Proactive|主动中心/).first().click();
  await sleep(2000);

  // 精确匹配含 draft1 的草稿卡
  const d1Card = pageA.locator('[class*=draft_card]', { hasText: draft1 });
  let d1CardSeen = false;
  for (let i = 0; i < 8; i++) {
    if ((await d1Card.count()) > 0) { d1CardSeen = true; break; }
    await sleep(1500);
  }
  ok('草稿卡出现且文本含草稿内容(发送)', d1CardSeen, `draft1=${draft1.slice(0, 20)}`);

  // 点发送(精确定位到该卡内的发送按钮)
  const sendBtn = d1Card.locator('[class*=draft_send_btn]').first();
  ok('草稿卡带发送按钮', (await sendBtn.count()) > 0);
  await sendBtn.click();
  await sleep(2500);

  // 群里出现草稿内容
  const groupTextAfterSend = await pullGroupText(pageA, gid);
  ok('发送后群里出现草稿内容', groupTextAfterSend.includes(draft1), groupTextAfterSend.slice(-80));

  // 草稿卡从列表消失
  let d1CardGone = false;
  for (let i = 0; i < 6; i++) {
    if ((await pageA.locator('[class*=draft_card]', { hasText: draft1 }).count()) === 0) { d1CardGone = true; break; }
    await sleep(1500);
  }
  ok('发送后草稿卡从列表消失', d1CardGone);
  await pageA.screenshot({ path: SHOTS + '/22-draft-sent.png' });

  // ── 7) 插草稿 2 → 点丢弃 → 卡消失 + 群里无该内容 ──
  const d2 = insertDraft(localId, `group_${gid}`, draft2);
  ok('草稿 2 已直插 DB', d2 > 0, `draftId=${d2}`);

  await pageA.goto(BASE + '/agent');
  await sleep(3000);
  await pageA.getByText(/Proactive|主动中心/).first().click();
  await sleep(2000);

  const d2Card = pageA.locator('[class*=draft_card]', { hasText: draft2 });
  let d2CardSeen = false;
  for (let i = 0; i < 8; i++) {
    if ((await d2Card.count()) > 0) { d2CardSeen = true; break; }
    await sleep(1500);
  }
  ok('草稿卡出现且文本含草稿内容(丢弃)', d2CardSeen, `draft2=${draft2.slice(0, 20)}`);

  const discardBtn = d2Card.locator('[class*=draft_discard_btn]').first();
  ok('草稿卡带丢弃按钮', (await discardBtn.count()) > 0);
  await discardBtn.click();
  await sleep(2500);

  // 草稿卡消失
  let d2CardGone = false;
  for (let i = 0; i < 6; i++) {
    if ((await pageA.locator('[class*=draft_card]', { hasText: draft2 }).count()) === 0) { d2CardGone = true; break; }
    await sleep(1500);
  }
  ok('丢弃后草稿卡从列表消失', d2CardGone);

  // 群里无该内容
  const groupTextAfterDiscard = await pullGroupText(pageA, gid);
  ok('丢弃后群里无该草稿内容', !groupTextAfterDiscard.includes(draft2), groupTextAfterDiscard.slice(-80));

  await pageA.screenshot({ path: SHOTS + '/22-draft-discarded.png' });
} catch (e) {
  ok('EXCEPTION', false, e && e.message ? e.message : String(e));
} finally {
  const failed = results.filter((r) => !r.startsWith('PASS'));
  console.log('\n=== 22-agent-draft-flow: ' + (failed.length === 0 ? 'ALL PASS' : failed.length + ' FAILED') + ' ===');
  await browser.close();
  process.exit(failed.length === 0 ? 0 : 1);
}
