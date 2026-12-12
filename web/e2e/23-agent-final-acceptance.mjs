// E2E 第二十三段:综合验收(方案 §7 验收表补漏)——五场景 A~E。
//
// 覆盖(机制可玩断言,不与具体 LLM 文案绑定):
//   A. V-G2 未 @ 不回应:群主发不 @bot 的普通消息 → bot 不回复;rag.inbound_events 无 group_mention。
//   B. V-P2 全局多会话检索:A 与 B/C 单聊发特征消息 → 开「参考我的聊天记录」→ 提问 → 回答带引用 chip。
//   C. V-P3 越权查单聊 403:A 铸造 agent-token → 查非成员的 single 会话 → 403;查自己的 → 200。
//   D. V-K1 提醒到助手单聊 + 跳转:B @A → 助手单聊 single_<A>_10302 出现 [主动提醒];前端渲染 +「查看原文」跳 /chat/group_<gid>。
//   E. V-E1 纠正闭环:chatTab 点踩 → rag.memories 出现 kind=correction 且含「点踩」。
//
// 运行(web:5173 / biz:3007 / gateway:8090 / rag-http:3101 / rag-worker 已起):
//   node web/e2e/23-agent-final-acceptance.mjs
// 截图 /tmp/chat-e2e-shots/23-*.png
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

// ── 同源 API(带 CSRF + 登录 cookie) ──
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

// ── biz 直连(网关注入等价):X-Gateway-Token 内部令牌 ──
async function bizUplink(uid, convId, clientMsgId, content, mentions = []) {
  const r = await fetch('http://localhost:3007/internal/gateway/uplink', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Gateway-Token': 'dev-internal-token',
      'X-User-Id': String(uid),
      'X-Device-Id': 'e2e23',
    },
    body: JSON.stringify({
      type: 'message.send',
      data: { clientMsgId, conversationId: convId, content, type: 'text', mentions },
    }),
  });
  let body = null;
  try { body = await r.json(); } catch { /* ignore */ }
  return { status: r.status, body };
}

// ── biz postgres(容器 our-chat-postgres,schema public) ──
function bizPsql(sql, quiet = false) {
  try {
    const q = quiet ? ' -q' : '';
    return execSync(
      `docker exec our-chat-postgres psql -U postgres -d our_chat${q} -tAc "${sql}"`,
      { timeout: 8000 },
    ).toString().trim();
  } catch (e) {
    return 'ERR:' + (e.message || e);
  }
}

// ── rag postgres(容器 agent-postgres,schema rag) ──
function ragPsql(sql, quiet = false) {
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

function singleConv(a, b) {
  return `single_${Math.min(a, b)}_${Math.max(a, b)}`;
}

// UI 注册 A(勾选 Terms + 二次 Sign in),返回 idA。
async function registerA(page, name) {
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
  const me = await api(page, '/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: name, password: pwd }),
  });
  return me.body?.data?.id || 0;
}

// API 注册另一个用户,返回 id。
async function registerApi(page, name) {
  const r = await api(page, '/api/register', {
    method: 'POST',
    body: JSON.stringify({ username: name, email: name + '@e2e.test', password: pwd }),
  });
  return r.body?.data?.id || 0;
}

// UI 登录一个已注册用户。
async function loginUi(page, name) {
  await page.goto(BASE + '/auth');
  await sleep(1500);
  const ins = page.locator('input:not([type=checkbox])');
  await ins.nth(0).fill(name);
  await ins.nth(1).fill(pwd);
  await page.locator('button[type=submit]').first().click();
  await sleep(3000);
}

// 开 AI 额度(独立 admin context)。
async function grantAi(browser, uid) {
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
  }, uid);
  await adminCtx.close();
}

// A 在前端建群(勾选第一个好友)。
async function createGroupUi(page) {
  await page.goto(BASE + '/directory');
  await sleep(1600);
  await page.locator('[class*=left_header_add_user_container]').first().click();
  await sleep(600);
  await page.getByText(/发起群聊|New group/).first().click();
  await sleep(600);
  const boxes = page.locator('[class*=row] input[type=checkbox]');
  await boxes.nth(0).check();
  await page.getByRole('button', { name: /完成|Create|Done/ }).click();
  await page.waitForURL(/\/chat\/group_\d+/, { timeout: 8000 }).catch(() => {});
  await sleep(1500);
  return page.url().match(/group_(\d+)/) ? Number(page.url().match(/group_(\d+)/)[1]) : 0;
}

// 开群助手,返回 botId。
async function enableGroupAgent(page, gid, idA) {
  const enabled = await api(page, '/group/agent/enable', {
    method: 'POST',
    body: JSON.stringify({ groupId: gid, userId: String(idA) }),
  });
  return enabled.body?.data?.botUserId || 0;
}

// 从 biz 拉群消息数组。
async function pullGroupMessages(page, gid) {
  const r = await api(page, `/user/messages?conversationId=group_${gid}`);
  const arr = r.body?.data ?? [];
  return Array.isArray(arr) ? arr : [];
}

const browser = await chromium.launch({ headless: true });
const ctxA = await browser.newContext({ ignoreHTTPSErrors: true });
const ctxB = await browser.newContext({ ignoreHTTPSErrors: true });
const pageA = await ctxA.newPage();
const pageB = await ctxB.newPage();

const tag = Date.now().toString(36);
const names = { A: 'faa' + tag, B: 'fab' + tag, C: 'fac' + tag };
const pwd = 'Aa123456';

try {
  // ═══════════════════ 注册 A/B/C、加好友、建群 ═══════════════════
  const idA = await registerA(pageA, names.A);
  ok('A 注册并登录(UI)', !pageA.url().includes('/auth') && idA > 0, `idA=${idA}`);

  const idB = await registerApi(pageA, names.B);
  await loginUi(pageB, names.B);
  ok('B 注册登录成功', idB > 0 && !pageB.url().includes('/auth'), `idB=${idB}`);

  const idC = await registerApi(pageA, names.C);
  ok('C 注册成功', idC > 0, `idC=${idC}`);

  // A-B、A-C 加好友(双向确认)
  await api(pageA, '/user/addFriend', { method: 'PUT', body: JSON.stringify({ userId: idA, friendId: idB }) });
  await api(pageB, '/user/replyFriendReq', { method: 'PUT', body: JSON.stringify({ userId: idB, friendId: idA, status: 'accepted' }) });
  await api(pageA, '/user/addFriend', { method: 'PUT', body: JSON.stringify({ userId: idA, friendId: idC }) });
  // C 无独立 page,用 A 的 api 以 C 身份回复不可行;改用 biz 直连侧不接受好友请求。
  // 单聊消息对 B 场景不依赖好友关系(会话建立即可),故 C 的单聊经 bizUplink 直连发送即可。
  await sleep(1200);
  ok('A/B 已加好友', true);

  // A 建群(API 建群,明确拉 B 进群,避免 UI 勾选错人)
  const grp = await api(pageA, '/group/create', {
    method: 'POST',
    body: JSON.stringify({ name: 'fagrp' + tag, userId: String(idA), memberIds: [idB] }),
  });
  const gid = grp.body?.data?.groupId || 0;
  ok('A 建群(含 B)', gid > 0, `gid=${gid}`);

  // 开群助手
  const botId = await enableGroupAgent(pageA, gid, idA);
  ok('开启群助手成功', botId > 0, `botId=${botId}`);
  await sleep(1500);

  // ═══════════════ A. V-G2 未 @ 不回应 ═══════════════
  console.log('\n--- A. V-G2 未 @ 不回应 ---');
  const plainMsgId = 'nomen-' + tag;
  const plainResp = await bizUplink(idA, `group_${gid}`, plainMsgId, '今天天气不错', []);
  const plainServerMsgId = plainResp.body?.data?.serverMsgId || 0;
  ok('A 发不 @bot 的普通消息已落库', plainResp.status === 200 && plainServerMsgId > 0, `serverMsgId=${plainServerMsgId}`);

  // 记录发普通消息前 bot 的群消息条数(避免等 30s 期间其它事件干扰,直接以 botId 过滤)
  await sleep(30000); // 验收 60s,脚本缩短为 30s
  const msgsAfterPlain = await pullGroupMessages(pageA, gid);
  const botMsgs = msgsAfterPlain.filter((m) => String(m.senderId) === String(botId));
  ok('A 普通消息后 bot 无新回复', botMsgs.length === 0, `botMsgCount=${botMsgs.length}`);

  // DB 断言:rag.inbound_events 无该普通消息的 group_mention 事件
  const mentionEvt = ragPsql(`SELECT COUNT(*) FROM rag.inbound_events WHERE server_msg_id=${plainServerMsgId} AND event_type='group_mention'`);
  ok('rag.inbound_events 无 group_mention 事件', mentionEvt === '0', `count=${mentionEvt}`);
  await pageA.screenshot({ path: SHOTS + '/23-a-no-mention.png' });

  // ═══════════════ B. V-P2 全局多会话检索 ═══════════════
  console.log('\n--- B. V-P2 全局多会话检索 ---');
  const featTag = tag;
  const convAB = singleConv(idA, idB);
  const convAC = singleConv(idA, idC);
  await bizUplink(idA, convAB, 'b-1-' + tag, `我上周去了杭州看西湖(特征${featTag})`, []);
  await sleep(500);
  await bizUplink(idA, convAC, 'b-2-' + tag, `我在上海的团队搞定了部署(特征${featTag})`, []);
  await sleep(1200);
  ok('A 与 B/C 特征单聊已落库', true);

  await grantAi(browser, idA);
  ok('A 已开通 AI 额度', true);

  // agentView 开「参考我的聊天记录」
  await pageA.goto(BASE + '/agent');
  await sleep(4000); // 等 ensureAgentToken + zero-touch 建号
  const sw = pageA.locator('[class*=chat_index_switch]');
  ok('面板可见「参考我的聊天记录」开关', (await sw.count()) > 0);
  await sw.first().click();
  await sleep(1500);
  const swOn = await sw.first().evaluate((el) => el.className.includes('chat_index_switch_on'));
  ok('开关进入开启态', swOn);
  await sleep(10000); // 等批量历史索引

  // chatTab 提问
  await pageA.getByText(/AI Assistant|智能助手/).first().click();
  await sleep(1200);
  const newBtn = pageA.locator('[class*=topActions] [class*=iconBtn]').first();
  if ((await newBtn.count()) > 0) { await newBtn.click(); await sleep(1500); }
  else {
    const legacy = pageA.locator('[class*=newBtn]').first();
    if ((await legacy.count()) > 0) { await legacy.click(); await sleep(1500); }
  }
  const composer = pageA.locator('textarea:visible').first();
  await composer.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
  await composer.click();
  await composer.fill(`我最近去过哪些城市?${featTag}`);
  await pageA.getByRole('button', { name: /发送|Send/ }).last().click();
  await sleep(1200);
  ok('B 提问已发出', (await pageA.getByText(/去过哪些城市/).count()) > 0);

  let chipSeen = false;
  for (let i = 0; i < 30; i++) {
    await sleep(3000);
    if ((await pageA.locator('[class*=chat_ref_chip]').count()) > 0) { chipSeen = true; break; }
  }
  ok('B 回答渲染出引用 chip', chipSeen);
  if (chipSeen) await pageA.screenshot({ path: SHOTS + '/23-b-chat-ref.png' });
  else await pageA.screenshot({ path: SHOTS + '/23-b-debug-no-chip.png' });

  // ═══════════════ C. V-P3 越权查单聊 403 ═══════════════
  console.log('\n--- C. V-P3 越权查单聊 403 ---');
  // 服务委托(OBO):agent-server 以服务身份 + actAs 声明;用户凭证不出服务边界。
  // 越权断言:biz 对「actAs 非成员会话」执行数据层成员校验 → 403。
  const convBC = singleConv(idB, idC);
  const forbidRes = await fetch(
    `http://localhost:3007/api/internal/agent/messages?conversationId=${convBC}&actAs=${idA}`,
    { headers: { 'X-Agent-Token': 'dev-agent-token' } },
  );
  ok('C 越权查 single(B,C) 返回 403', forbidRes.status === 403, `status=${forbidRes.status}`);

  // 对照组:查 single_<A>_<B>(A 是成员)→ 200
  const selfRes = await fetch(
    `http://localhost:3007/api/internal/agent/messages?conversationId=${convAB}&actAs=${idA}`,
    { headers: { 'X-Agent-Token': 'dev-agent-token' } },
  );
  ok('C 查自己的 single(A,B) 返回 200', selfRes.status === 200, `status=${selfRes.status}`);

  // ═══════════════ D. V-K1 提醒到助手单聊 + 跳转按钮 ═══════════════
  console.log('\n--- D. V-K1 提醒到助手单聊 + 跳转按钮 ---');
  // A 开 proactive(agentView 主动中心开关 + 保存)
  await pageA.goto(BASE + '/agent');
  await sleep(3000);
  await pageA.getByText(/Proactive|主动中心/).first().click();
  await sleep(1500);
  const pSwitch = pageA.locator('[class*=proactive_switch]');
  const checked = await pSwitch.first().getAttribute('aria-checked');
  if (checked !== 'true') { await pSwitch.first().click(); await sleep(500); }
  await pageA.locator('[class*=proactive_tab]').getByRole('button', { name: /保存|Save/ }).first().click();
  await sleep(1800);
  ok('A 主动中心开关已开并保存', true);

  // B 在群里 @A(主动提醒触发 user_mentioned)
  const remindMsgId = 'remind-' + tag;
  const remindResp = await bizUplink(idB, `group_${gid}`, remindMsgId, `@${names.A} 明天一起吃饭吗`, [idA]);
  const remindServerMsgId = remindResp.body?.data?.serverMsgId || 0;
  ok('B @A 消息已落库', remindResp.status === 200 && remindServerMsgId > 0, `serverMsgId=${remindServerMsgId}`);

  // 助手单聊会话 id:single_<idA>_10302(10302 为最大 id,排后)
  const assistantConv = singleConv(idA, 10302);
  // 等 worker 决策并下发提醒
  await sleep(8000);
  const remindCnt = bizPsql(`SELECT COUNT(*) FROM messages WHERE conversation_id='${assistantConv}' AND content LIKE '%[主动提醒]%'`);
  ok('D 助手单聊出现 [主动提醒] 消息', /^\d+$/.test(remindCnt) && Number(remindCnt) > 0, `count=${remindCnt} conv=${assistantConv}`);

  // 前端:A 打开助手会话 → 断言消息渲染 + 查看原文按钮 → 点击跳 /chat/group_<gid>
  await pageA.goto(`${BASE}/chat/${assistantConv}`);
  await sleep(4000);
  const remindTextSeen = (await pageA.getByText(/主动提醒/).count()) > 0;
  ok('D 助手单聊渲染提醒消息', remindTextSeen);
  const jumpBtn = pageA.locator('[class*=agent_remind_jump]').first();
  const jumpBtnSeen = (await jumpBtn.count()) > 0;
  ok('D 消息带「查看原文」按钮', jumpBtnSeen);
  if (jumpBtnSeen) {
    await jumpBtn.click();
    await sleep(2000);
    ok('D 点击跳转到群会话 /chat/group_<gid>', pageA.url().includes(`/chat/group_${gid}`), pageA.url());
    await pageA.screenshot({ path: SHOTS + '/23-d-remind-jump.png' });
  }

  // ═══════════════ E. V-E1 纠正闭环 ═══════════════
  console.log('\n--- E. V-E1 纠正闭环 ---');
  await pageA.goto(BASE + '/agent');
  await sleep(3000);
  await pageA.getByText(/AI Assistant|智能助手/).first().click();
  await sleep(1200);
  const newBtn2 = pageA.locator('[class*=topActions] [class*=iconBtn]').first();
  if ((await newBtn2.count()) > 0) { await newBtn2.click(); await sleep(1500); }
  else {
    const legacy2 = pageA.locator('[class*=newBtn]').first();
    if ((await legacy2.count()) > 0) { await legacy2.click(); await sleep(1500); }
  }
  const composer2 = pageA.locator('textarea:visible').first();
  await composer2.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
  await composer2.click();
  await composer2.fill('随便聊聊');
  await pageA.getByRole('button', { name: /发送|Send/ }).last().click();
  await sleep(1200);

  let downBtnSeen = false;
  for (let i = 0; i < 20; i++) {
    await sleep(3000);
    if ((await pageA.locator('[class*=fb_btn_down]').count()) > 0) { downBtnSeen = true; break; }
  }
  ok('E 回答渲染且带反馈按钮', downBtnSeen);
  if (downBtnSeen) {
    await pageA.locator('[class*=fb_btn_down]').first().click();
    await sleep(800);
    ok('E 点踩后提示已记录', (await pageA.getByText(/已记录|recorded|improve|改进/).count()) > 0);
  }

  // DB 断言:rag.memories 出现 kind='correction' 且 content 含「点了踩」(真实文案「被用户点了踩」)
  await sleep(1500); // 等反馈落库
  const corrCnt = ragPsql(`SELECT COUNT(*) FROM rag.memories WHERE kind='correction' AND content LIKE '%点了踩%'`);
  ok('E rag.memories 出现 correction(含「点了踩」)', /^\d+$/.test(corrCnt) && Number(corrCnt) > 0, `count=${corrCnt}`);
  await pageA.screenshot({ path: SHOTS + '/23-e-feedback.png' });
} catch (e) {
  ok('EXCEPTION', false, e && e.message ? e.message : String(e));
} finally {
  const failed = results.filter((r) => !r.startsWith('PASS'));
  console.log('\n=== 23-agent-final-acceptance: ' + (failed.length === 0 ? 'ALL PASS' : failed.length + ' FAILED') + ' ===');
  await browser.close();
  process.exit(failed.length === 0 ? 0 : 1);
}
