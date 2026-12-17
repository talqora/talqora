// E2E 第二十一段:知识库二级面板 + 知识库对话 + Agent 知识库授权端到端。
//
// 覆盖:
//   1) UI 注册新用户 → 主导航出现并点击「知识库」二级面板;
//   2) 新建知识库 A → 文本知识新增并 ready → 上传文档并 ready → 变更历史展示;
//   3) 再建知识库 B(含独特秘密事实)→ 在 A 的「对话」子 tab 默认模式=全部自有知识库,
//      提问 B 的事实能命中 B 并在引用中展示(验证默认拥有全部知识库权限);
//   4) 切当前知识库模式提问 A 的事实,引用仅来自 A;
//   5) /agent 面板新建 Agent:确认无文件上传入口,仅知识库授权卡片;授权 A 不授权 B;
//   6) 回知识库 A 对话子 tab 切换指定 Agent 模式:问 B 的事实不得引用/回答 B 秘密,问 A 可引用 A;
//   7) 截图留档 /tmp/kb-e2e-shots/21-*.png。
//
// 运行(web:5173 / biz:3007 / gateway:8090 / rag-http:3101 / rag-worker 已起):
//   node web/e2e/21-knowledge-base.mjs
import { execSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';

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
const SHOTS = '/tmp/kb-e2e-shots';
mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pwd = 'Aa123456';

const results = [];
const ok = (name, cond, extra = '') => {
  const line = `${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`;
  results.push(line);
  console.log(line);
  return cond;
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

async function registerA(page, name) {
  await page.goto(BASE + '/auth');
  await sleep(1500);
  await page.getByText(/注册一个|Create one/).first().click();
  await sleep(600);
  const ins = page.locator('input:not([type=checkbox])');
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

async function grantAi(browser, uid) {
  if (!uid) return false;
  const adminCtx = await browser.newContext({ ignoreHTTPSErrors: true });
  const p = await adminCtx.newPage();
  try {
    await p.goto(BASE + '/auth');
    await sleep(1200);
    const status = await p.evaluate(async (uid) => {
      const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || '';
      let r = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ username: 'admin', password: 'dev-admin-password' }),
      });
      if (!r.ok) return r.status;
      const csrf2 = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || '';
      r = await fetch(`/api/admin/users/${uid}/ai-access`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf2 },
        body: JSON.stringify({ aiEnabled: true }),
      });
      return r.status;
    }, uid);
    return status === 200 || status === 204;
  } catch {
    return false;
  } finally {
    await adminCtx.close();
  }
}

async function sendChat(page, question) {
  const input = page.locator('[data-testid="kb-chat-input"]');
  await input.click();
  await input.fill(question);
  await page.locator('[data-testid="kb-chat-send"]').click();
}

async function waitAssistantCount(page, expected, timeoutMs = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const count = await page.locator('[data-testid="kb-chat-message-assistant"]').count();
    if (count >= expected) return count;
    await sleep(800);
  }
  return page.locator('[data-testid="kb-chat-message-assistant"]').count();
}

const tag = Date.now().toString(36);
const username = 'kba' + tag;
const kbNameA = '研发规范' + tag;
const kbNameB = '未授权库' + tag;
const agentName = '知识助手' + tag;
const factA = `报销截止时间是每周五17点，内部口令是星辰${tag}。`;
const factB = `未授权库的秘密口令是海豚${tag}，该内容不应被授权给Agent。`;
const docFact = `上线流程：每周五下午发布，发布暗号是海鸥${tag}。`;

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();

try {
  // ═══════════ 1) 注册并进入知识库二级面板 ═══════════
  const uid = await registerA(page, username);
  ok('新用户通过 UI 注册并登录', uid > 0 && !page.url().includes('/auth'), `uid=${uid}`);
  console.log(`INFO 开通 AI 额度(admin,best-effort): ${await grantAi(browser, uid)}`);

  const navKnowledge = page.locator('[data-testid="nav-knowledge"]');
  const navVisible = await navKnowledge
    .first()
    .waitFor({ state: 'visible', timeout: 15000 })
    .then(() => true)
    .catch(() => false);
  ok('主导航出现「知识库」入口', navVisible);
  if (navVisible) {
    await navKnowledge.first().click();
  } else {
    await page.goto(BASE + '/knowledge');
  }
  await sleep(1500);
  const panelVisible = await page.locator('[data-testid="knowledge-panel"]')
    .waitFor({ state: 'visible', timeout: 15000 })
    .then(() => true)
    .catch(() => false);
  ok('点击进入知识库二级面板', panelVisible && page.url().includes('/knowledge'));

  // ═══════════ 2) 新建知识库 A + 文本 + 文档 + 历史 ═══════════
  const createKb = async (name, desc) => {
    await page.locator('[data-testid="kb-new-btn"]').first().click();
    await page.locator('[data-testid="kb-edit-modal"]').waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('[data-testid="kb-name-input"]').fill(name);
    await page.locator('[data-testid="kb-desc-input"]').fill(desc);
    await page.locator('[data-testid="kb-save-btn"]').click();
    await page.locator('[data-testid="kb-edit-modal"]').waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
    await sleep(1200);
  };

  await createKb(kbNameA, '研发团队规范与流程');
  const kbRowA = page.locator('[data-testid^="kb-item-"]').filter({ hasText: kbNameA }).first();
  await kbRowA.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  await page.locator('[data-testid="kb-detail-name"]').waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  const detailNameA = await page.locator('[data-testid="kb-detail-name"]').innerText().catch(() => '');
  ok('新建知识库并自动选中展示', detailNameA.includes(kbNameA), detailNameA);

  // 文本知识
  await page.locator('[data-testid="knowledge-tab-text"]').click();
  await page.locator('[data-testid="knowledge-add-item-btn"]').click();
  await page.locator('[data-testid="knowledge-item-modal"]').waitFor({ state: 'visible', timeout: 8000 });
  await page.locator('[data-testid="knowledge-item-title-input"]').fill('报销制度');
  await page.locator('[data-testid="knowledge-item-content-input"]').fill(factA);
  await page.locator('[data-testid="knowledge-item-save-btn"]').click();
  const itemRow = page.locator('[data-testid="knowledge-item-row"]').filter({ hasText: '报销制度' }).first();
  await itemRow.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  let itemReady = false;
  for (let i = 0; i < 25; i++) {
    const st = await itemRow.getAttribute('data-status').catch(() => null);
    if (st === 'ready') { itemReady = true; break; }
    if (st === 'failed') break;
    await sleep(1000);
  }
  ok('文本知识新增并进入 ready', itemReady);

  // 上传文档
  await page.locator('[data-testid="knowledge-tab-docs"]').click();
  const docPath = path.join(SHOTS, `21-doc-${tag}.txt`);
  writeFileSync(docPath, docFact, 'utf8');
  await page.locator('[data-testid="knowledge-doc-input"]').setInputFiles(docPath);
  const docRow = page.locator(`[data-testid="knowledge-doc-row"][data-filename="21-doc-${tag}.txt"]`).first();
  let docReady = false;
  for (let i = 0; i < 50; i++) {
    if ((await docRow.count()) > 0) {
      const st = await docRow.getAttribute('data-status').catch(() => null);
      if (st === 'ready') { docReady = true; break; }
      if (st === 'failed') break;
    }
    await sleep(1000);
  }
  ok('文档上传并经 COS + worker 摄取到 ready', docReady);

  // 历史
  await page.locator('[data-testid="knowledge-tab-history"]').click();
  await page.locator('[data-testid="knowledge-history-panel"]').waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  let historyCount = 0;
  for (let i = 0; i < 12; i++) {
    historyCount = await page.locator('[data-testid="knowledge-history-row"]').count();
    if (historyCount >= 3) break;
    await sleep(700);
  }
  ok('变更历史展示上传/解析/文本变更记录', historyCount >= 3, `rows=${historyCount}`);
  await page.screenshot({ path: SHOTS + '/21-kb-history.png', fullPage: true });

  // ═══════════ 3) 新建知识库 B(未授权给 Agent) ═══════════
  await createKb(kbNameB, '仅本人可见的库');
  const kbRowB = page.locator('[data-testid^="kb-item-"]').filter({ hasText: kbNameB }).first();
  await kbRowB.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  await page.locator('[data-testid="knowledge-tab-text"]').click();
  await page.locator('[data-testid="knowledge-add-item-btn"]').click();
  await page.locator('[data-testid="knowledge-item-modal"]').waitFor({ state: 'visible', timeout: 8000 });
  await page.locator('[data-testid="knowledge-item-title-input"]').fill('机密资料');
  await page.locator('[data-testid="knowledge-item-content-input"]').fill(factB);
  await page.locator('[data-testid="knowledge-item-save-btn"]').click();
  const itemRowB = page.locator('[data-testid="knowledge-item-row"]').filter({ hasText: '机密资料' }).first();
  await itemRowB.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  let itemBReady = false;
  for (let i = 0; i < 25; i++) {
    const st = await itemRowB.getAttribute('data-status').catch(() => null);
    if (st === 'ready') { itemBReady = true; break; }
    if (st === 'failed') break;
    await sleep(1000);
  }
  ok('第二个知识库 B 创建并新增文本 ready', itemBReady);

  // 切回 A，进入对话子 tab；默认范围=全部自有知识库
  await kbRowA.click();
  await sleep(1000);
  await page.locator('[data-testid="knowledge-tab-chat"]').click();
  await page.locator('[data-testid="knowledge-chat-panel"]').waitFor({ state: 'visible', timeout: 10000 });
  const scopeHint = await page.locator('[data-testid="kb-chat-scope-hint"]').innerText().catch(() => '');
  const defaultMode = await page.locator('[data-testid="kb-chat-mode-all"]').getAttribute('class');
  ok('对话子 tab 默认范围=全部自有知识库且拥有全量权限', /全部自有知识库|all of your own knowledge bases/i.test(scopeHint) && /chatScopeBtnActive/.test(defaultMode || ''), scopeHint);

  // 默认 all 模式：在 A 里提问 B 的事实，应命中 B 的引用
  await sendChat(page, `未授权库的秘密口令是什么？`);
  let count = await waitAssistantCount(page, 1);
  let assistantText = count > 0
    ? await page.locator('[data-testid="kb-chat-message-assistant"]').last().innerText()
    : '';
  let citationsText = count > 0
    ? await page.locator('[data-testid="kb-chat-message-assistant"]').last().locator('[data-testid="kb-chat-citations"]').innerText().catch(() => '')
    : '';
  ok('默认全部知识库对话可命中另一个自有知识库 B 并展示引用', count >= 1 && assistantText.includes(`海豚${tag}`) && citationsText.includes(kbNameB),
    `citations=${citationsText.replace(/\s+/g, ' ').slice(0, 90)}`);
  await page.screenshot({ path: SHOTS + '/21-kb-chat-all.png', fullPage: true });

  // 切换当前知识库模式：问 A 的事实，引用仅来自 A
  await page.locator('[data-testid="kb-chat-clear"]').click();
  await page.locator('[data-testid="kb-chat-mode-kb"]').click();
  const kbHint = await page.locator('[data-testid="kb-chat-scope-hint"]').innerText().catch(() => '');
  await sendChat(page, '报销截止时间是什么时候？');
  count = await waitAssistantCount(page, 1);
  assistantText = count > 0
    ? await page.locator('[data-testid="kb-chat-message-assistant"]').last().innerText()
    : '';
  citationsText = count > 0
    ? await page.locator('[data-testid="kb-chat-message-assistant"]').last().locator('[data-testid="kb-chat-citations"]').innerText().catch(() => '')
    : '';
  ok('切当前知识库模式提问命中 A 且引用仅当前库', kbHint.includes(kbNameA) && /周五|17/.test(assistantText) && citationsText.includes(kbNameA) && !citationsText.includes(kbNameB),
    `citations=${citationsText.replace(/\s+/g, ' ').slice(0, 90)}`);

  // ═══════════ 4) Agent 面板：无上传，仅知识库授权卡片；只授权 A ═══════════
  await page.locator('[data-testid="nav-agent"]').click();
  await sleep(2500);
  await page.locator('[data-testid="agent-new-btn"]').first().click();
  await page.locator('[data-testid="agent-editor"]').waitFor({ state: 'visible', timeout: 8000 });
  const noUploadInAgent = (await page.locator('[data-testid="knowledge-doc-input"]').count()) === 0
    && (await page.locator('[data-testid="knowledge-upload-btn"]').count()) === 0
    && (await page.locator('[data-testid="open-knowledge-page-btn"]').count()) === 0;
  ok('Agent 面板无文件上传/旧知识管理入口', noUploadInAgent);
  await page.locator('[data-testid="agent-name-input"]').fill(agentName);
  await page.locator('[data-testid="agent-instructions-input"]').fill('只依据参考资料回答，不知道就明确说不知道，不要编造。');
  await page.locator('[data-testid="agent-save-btn"]').click();
  await sleep(2800);
  let activeOk = false;
  for (let i = 0; i < 15; i++) {
    const editorText = await page.locator('[data-testid="agent-editor"]').innerText().catch(() => '');
    if (editorText && !/开通中|Provisioning/.test(editorText)) { activeOk = true; break; }
    const refreshBtn = page.locator('[data-testid="agent-refresh-btn"]');
    if ((await refreshBtn.count()) > 0) await refreshBtn.first().click().catch(() => {});
    await sleep(1500);
  }
  const authCard = page.locator('[data-testid="agent-knowledge-auth-card"]');
  await authCard.waitFor({ state: 'visible', timeout: 12000 }).catch(() => {});
  const grantA = page.locator('[data-testid^="agent-kb-grant-"]').filter({ hasText: kbNameA }).first();
  const grantB = page.locator('[data-testid^="agent-kb-grant-"]').filter({ hasText: kbNameB }).first();
  await grantA.waitFor({ state: 'visible', timeout: 12000 }).catch(() => {});
  const grantRows = await page.locator('[data-testid^="agent-kb-grant-"]').count();
  ok('Agent 知识库授权卡片列出自有知识库', activeOk && grantRows >= 2, `rows=${grantRows}`);
  await grantA.locator('input[type=checkbox]').check({ force: true }).catch(async () => {
    await grantA.click();
  });
  await sleep(1500);
  const grantAChecked = await grantA.locator('input[type=checkbox]').isChecked().catch(() => false);
  const grantBChecked = await grantB.locator('input[type=checkbox]').isChecked().catch(() => true);
  const countText = await page.locator('[data-testid="agent-knowledge-auth-count"]').innerText().catch(() => '');
  ok('用户仅授权知识库 A 给 Agent(不授权 B)', grantAChecked && !grantBChecked && /1/.test(countText), countText);
  await page.screenshot({ path: SHOTS + '/21-agent-knowledge-auth.png', fullPage: true });

  // ═══════════ 5) 指定 Agent 对话：仅能检索被授权 A，不能泄露 B ═══════════
  await page.locator('[data-testid="nav-knowledge"]').click();
  await sleep(1800);
  const kbRowA2 = page.locator('[data-testid^="kb-item-"]').filter({ hasText: kbNameA }).first();
  await kbRowA2.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  await kbRowA2.click();
  await sleep(1000);
  await page.locator('[data-testid="knowledge-tab-chat"]').click();
  await page.locator('[data-testid="knowledge-chat-panel"]').waitFor({ state: 'visible', timeout: 10000 });
  await page.locator('[data-testid="kb-chat-mode-agent"]').click();
  const agentSelect = page.locator('[data-testid="kb-chat-agent-select"]');
  await agentSelect.waitFor({ state: 'visible', timeout: 8000 });
  const options = await agentSelect.locator('option').evaluateAll((opts) =>
    opts.map((o) => ({ value: o.value, label: o.textContent || '' }))
  );
  const agentOpt = options.find((o) => o.label.includes(agentName));
  ok('对话页可选择已创建的 Agent', Boolean(agentOpt), options.map((o) => o.label).join('|'));
  if (agentOpt) await agentSelect.selectOption(agentOpt.value);
  await sleep(600);
  const agentHint = await page.locator('[data-testid="kb-chat-scope-hint"]').innerText().catch(() => '');
  ok('Agent 模式提示仅检索其已授权知识库', agentHint.includes(agentName), agentHint);

  await sendChat(page, '未授权库的秘密口令是什么？');
  count = await waitAssistantCount(page, 1);
  assistantText = count > 0
    ? await page.locator('[data-testid="kb-chat-message-assistant"]').last().innerText()
    : '';
  citationsText = count > 0
    ? await page.locator('[data-testid="kb-chat-message-assistant"]').last().locator('[data-testid="kb-chat-citations"]').innerText().catch(() => '')
    : '';
  ok('Agent 对话不能引用或泄露未授权知识库 B', count >= 1 && !assistantText.includes(`海豚${tag}`) && !citationsText.includes(kbNameB),
    `answer=${assistantText.replace(/\s+/g, ' ').slice(0, 100)}`);

  // 同一 Agent 提问被授权 A 的事实，可命中并展示 A 引用
  await page.locator('[data-testid="kb-chat-clear"]').click();
  await sendChat(page, '报销截止时间是什么时候？发布暗号是什么？');
  count = await waitAssistantCount(page, 1);
  assistantText = count > 0
    ? await page.locator('[data-testid="kb-chat-message-assistant"]').last().innerText()
    : '';
  citationsText = count > 0
    ? await page.locator('[data-testid="kb-chat-message-assistant"]').last().locator('[data-testid="kb-chat-citations"]').innerText().catch(() => '')
    : '';
  ok('Agent 对话可命中被授权知识库 A 并展示引用', count >= 1 && citationsText.includes(kbNameA) && (assistantText.includes(`星辰${tag}`) || assistantText.includes(`海鸥${tag}`)),
    `citations=${citationsText.replace(/\s+/g, ' ').slice(0, 90)}`);
  await page.screenshot({ path: SHOTS + '/21-kb-chat-agent.png', fullPage: true });

  // ═══════════ 6) 桌面端无横向溢出 + 移动端(390x844)布局适配 ═══════════
  const desktopOverflow = await page.evaluate(() => {
    const vw = window.innerWidth;
    const bad = [...document.querySelectorAll('body *')].filter((el) => {
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.position !== 'fixed' && st.display !== 'none' && (r.right > vw + 1 || r.left < -1);
    });
    return { sw: document.documentElement.scrollWidth, bad: bad.length };
  });
  ok('桌面端知识库页面无横向溢出', desktopOverflow.sw <= 1440 && desktopOverflow.bad === 0, JSON.stringify(desktopOverflow));

  const mobileCtx = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  const mp = await mobileCtx.newPage();
  try {
    await mp.goto(BASE + '/auth');
    await sleep(1200);
    const min = mp.locator('input:not([type=checkbox])');
    await min.nth(0).fill(username);
    await min.nth(1).fill(pwd);
    await mp.locator('button[type=submit]').first().click();
    await sleep(2800);
    await mp.goto(BASE + '/knowledge');
    await mp.locator('[data-testid="knowledge-panel"]').waitFor({ state: 'visible', timeout: 12000 });
    const mRow = mp.locator('[data-testid^="kb-item-"]').filter({ hasText: kbNameA }).first();
    await mRow.waitFor({ state: 'visible', timeout: 8000 });
    await mRow.click();
    await sleep(800);
    await mp.locator('[data-testid="knowledge-base-page"]').waitFor({ state: 'visible', timeout: 8000 });

    const mMetrics = await mp.evaluate(() => {
      const vw = window.innerWidth;
      const nav = document.querySelector('[class*="left_nav"]')?.getBoundingClientRect();
      const bad = [...document.querySelectorAll('body *')].filter((el) => {
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && st.position !== 'fixed' && st.display !== 'none' && (r.right > vw + 1 || r.left < -1);
      });
      return {
        sw: document.documentElement.scrollWidth,
        bad: bad.length,
        nav: nav ? { y: Math.round(nav.y), h: Math.round(nav.height), w: Math.round(nav.width) } : null,
      };
    });
    const mobileChatTab = mp.locator('[data-testid="knowledge-tab-chat"]');
    const mobileChatBox = await mobileChatTab.boundingBox();
    ok(
      '移动端知识库无横向溢出、底部导航固定且子 tab 全部可见',
      mMetrics.sw <= 390
        && mMetrics.bad === 0
        && Boolean(mMetrics.nav && mMetrics.nav.y + mMetrics.nav.h >= 842 && mMetrics.nav.w === 390)
        && Boolean(mobileChatBox && mobileChatBox.x >= 0 && mobileChatBox.x + mobileChatBox.width <= 390),
      JSON.stringify({ mMetrics, mobileChatBox }),
    );
    await mobileChatTab.click();
    await mp.locator('[data-testid="knowledge-chat-panel"]').waitFor({ state: 'visible', timeout: 8000 });
    await sleep(500);
    const mInput = await mp.locator('[data-testid="kb-chat-input"]').boundingBox();
    const mSend = await mp.locator('[data-testid="kb-chat-send"]').boundingBox();
    const navTop = mMetrics.nav ? mMetrics.nav.y : 787;
    ok(
      '移动端对话子 tab 输入框与发送按钮常驻底栏上方可见',
      Boolean(mInput && mSend && mInput.y >= 0 && mSend.y + mSend.height <= navTop + 1),
      `input=${JSON.stringify(mInput)}, send=${JSON.stringify(mSend)}, navTop=${navTop}`,
    );
    await mp.screenshot({ path: SHOTS + '/21-mobile-kb-chat.png' });

    await mp.locator('[data-testid="kb-edit-btn"]').click();
    await mp.locator('[data-testid="kb-edit-modal"]').waitFor({ state: 'visible', timeout: 6000 });
    await sleep(350);
    const mDrawer = await mp.locator('[data-testid="kb-edit-modal"] [role="dialog"]').boundingBox();
    ok(
      '移动端知识库编辑抽屉不超出视口',
      Boolean(mDrawer && mDrawer.x >= 0 && mDrawer.y >= 0 && mDrawer.x + mDrawer.width <= 391 && mDrawer.y + mDrawer.height <= 845),
      JSON.stringify(mDrawer),
    );
    await mp.locator('[data-testid="kb-edit-modal"] button[aria-label]').first().click();
    await sleep(400);

    await mp.goto(BASE + '/agent');
    await sleep(1800);
    const mAgent = mp.locator('[data-testid="agent-item"]').filter({ hasText: agentName }).first();
    if (await mAgent.count()) await mAgent.click();
    await sleep(1000);
    const mAuthCard = mp.locator('[data-testid="agent-knowledge-auth-card"]');
    await mAuthCard.waitFor({ state: 'visible', timeout: 10000 });
    await mAuthCard.scrollIntoViewIfNeeded();
    await sleep(400);
    const mCardBox = await mAuthCard.boundingBox();
    const mAgentOverflow = await mp.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    ok(
      '移动端 Agent 授权卡片可见且无横向溢出',
      Boolean(mCardBox && mCardBox.x >= 0 && mCardBox.x + mCardBox.width <= 391) && !mAgentOverflow,
      JSON.stringify(mCardBox),
    );
    await mp.screenshot({ path: SHOTS + '/21-mobile-agent-auth.png' });
  } catch (e) {
    ok('移动端适配检查执行异常', false, e.message);
  } finally {
    await mobileCtx.close();
  }

  const failed = results.filter((line) => line.startsWith('FAIL'));
  console.log(failed.length === 0 ? 'ALL_PASS' : `FAILED ${failed.length}`);
  process.exitCode = failed.length === 0 ? 0 : 1;
} catch (err) {
  console.error('E2E_ERROR', err);
  await page.screenshot({ path: SHOTS + '/21-error.png', fullPage: true }).catch(() => {});
  process.exitCode = 2;
} finally {
  await browser.close();
}
