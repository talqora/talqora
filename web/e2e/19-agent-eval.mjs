// E2E 第十九段:管理后台「Agent 评测」平台端到端验证。
//
// 覆盖:
//   1) 管理员登录后打开 /admin/evals(侧边栏可见「Agent 评测」);
//   2) 内置 30 例评测集加载 + 查看评测用例抽屉;
//   3) 点击「开始评测」→ 后台异步执行 → 页面自动轮询到 completed;
//   4) 量化卡片(综合得分/严格通过率/规则/检索/裁判四维/延迟/token)与分类表现渲染;
//   5) 历史运行表出现本次运行,打开运行详情抽屉看到逐题证据(回答/规则/裁判理由/检索上下文)。
//
// 运行(web:5173 / biz:3007 / gateway:8090 / rag-http:3101 / rag-worker 已起,web 用本地管理员):
//   node web/e2e/19-agent-eval.mjs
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

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();

try {
  // ═══════════ 1) 管理员登录并进入 Agent 评测页 ═══════════
  await page.goto(BASE + '/admin/evals');
  await sleep(2000);
  const loginInputs = page.locator('input:not([type=checkbox])');
  if (await loginInputs.count()) {
    await loginInputs.nth(0).fill('admin');
    await loginInputs.nth(1).fill('dev-admin-password');
    await page.locator('button[type=submit]').first().click();
    await sleep(2000);
  }
  const pageVisible = await page
    .locator('[data-testid="admin-eval-page"]')
    .waitFor({ state: 'visible', timeout: 15000 })
    .then(() => true)
    .catch(() => false);
  ok('管理员登录后进入 /admin/evals 评测页', pageVisible);

  const navEval = await page.getByText(/Agent 评测|Agent Eval/).count();
  ok('侧边栏/页面出现「Agent 评测」入口', navEval > 0);

  const titleText = await page.locator('[data-testid="admin-eval-page"]').innerText().catch(() => '');
  ok('页面加载内置评测集与运行控制条', /用户自建 Agent 通用质量基准|Agent 评测/.test(titleText));

  // ═══════════ 2) 查看评测集用例 ═══════════
  await page.getByRole('button', { name: /查看用例|View cases/ }).first().click();
  await sleep(1500);
  const casesText = await page.locator('.ant-drawer-content').first().innerText().catch(() => '');
  const caseRowCnt = await page.locator('.ant-drawer-content .ant-table-row').count();
  ok('查看用例抽屉展示内置 30 例(含问题/期望/规则)', caseRowCnt > 0 && /RET-01|报销截止时间/.test(casesText),
    `rows=${caseRowCnt}`);
  await page.screenshot({ path: SHOTS + '/19-eval-cases-drawer.png' });
  const closeCases = page.locator('.ant-drawer-open .ant-drawer-close').first();
  if (await closeCases.count()) {
    await closeCases.click();
  } else {
    await page.keyboard.press('Escape');
  }
  await sleep(900);

  // ═══════════ 3) 发起评测并等待页面轮询完成 ═══════════
  const startBtn = page.getByRole('button', { name: /开始评测|Run evaluation/ }).first();
  await startBtn.click();
  await sleep(1500);

  let completed = false;
  let scoreText = '';
  let passText = '';
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const runsResp = await page.evaluate(async () => {
      const r = await fetch('/api/admin/agent-evals/runs?limit=5');
      const text = await r.text();
      try { return JSON.parse(text); } catch { return null; }
    });
    const items = runsResp?.data ?? [];
    if (Array.isArray(items) && items.length && items[0].status === 'completed') {
      completed = true;
      break;
    }
    if (Array.isArray(items) && items.length && items[0].status === 'failed') {
      ok('评测运行失败', false, items[0].errorMsg || 'failed');
      break;
    }
    await sleep(2000);
  }
  await sleep(2500); // 等页面轮询刷新指标卡片
  const pageText = await page.locator('[data-testid="admin-eval-page"]').innerText();
  scoreText = await page.locator('[data-testid="eval-overall-score"]').innerText().catch(() => '');
  const metricsText = await page.locator('[data-testid="eval-metrics"]').innerText().catch(() => '');
  // 页面语言可能跟随浏览器(中/英文),用中英双匹配 + 实际百分比文本
  const passMatch = metricsText.match(/(?:严格通过率|Strict pass rate)\s*([0-9.]+%)/);
  passText = passMatch ? passMatch[1] : '';
  ok('发起评测并自动轮询到 completed', completed);
  ok('量化卡片渲染综合得分与严格通过率',
    /\d+\.\d/.test(scoreText) && (passMatch !== null || /%/.test(metricsText)),
    `score=${scoreText.replace(/\s+/g, ' ')}, pass=${passText}`);

  const catCount = await page.locator('[data-testid^="eval-cat-"]').count();
  ok('分类表现渲染 6 类且含裁判四维/检索/安全指标',
    catCount >= 6
    && /忠实度|Faithfulness/.test(pageText)
    && /检索命中率|Retrieval hit rate/.test(pageText)
    && /安全|Safety/.test(pageText),
    `categories=${catCount}`);
  await page.screenshot({ path: SHOTS + '/19-eval-dashboard.png', fullPage: true });

  // ═══════════ 4) 历史运行表 + 运行详情逐题证据 ═══════════
  const tableText = await page.locator('.ant-table').first().innerText().catch(() => '');
  ok('历史运行表显示已完成运行', /已完成|Completed/.test(tableText) && /内置基准沙盒/.test(tableText));

  await page.getByRole('button', { name: /查看详情|Details/ }).first().click();
  await sleep(2000);
  const detailVisible = await page
    .locator('[data-testid="eval-run-detail"]')
    .waitFor({ state: 'visible', timeout: 15000 })
    .then(() => true)
    .catch(() => false);
  const openDrawer = page.locator('.ant-drawer-open .ant-drawer-content').last();
  const detailText = await openDrawer.innerText().catch(() => '');
  ok('运行详情抽屉展示逐题结果与裁判证据',
    detailVisible && /PASS|FAIL/.test(detailText) && /RET-01|报销截止时间|Reimbursement/.test(detailText));

  const expandIcon = openDrawer.locator('.ant-table-row-expand-icon').first();
  if (await expandIcon.count()) {
    await expandIcon.click();
    await sleep(900);
  }
  const expandedPanel = page.locator('[data-testid="eval-result-detail"]').first();
  await expandedPanel.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
  const expandedText = await expandedPanel.innerText().catch(() => '');
  ok('展开单题可见回答/规则校验/裁判理由/检索上下文',
    /实际回答|Actual answer/i.test(expandedText)
    && /规则校验结果|Deterministic checks/i.test(expandedText)
    && /裁判理由|裁判四维|Judge dimensions/i.test(expandedText)
    && /检索上下文|Retrieved contexts/i.test(expandedText),
    `expandedLen=${expandedText.length}`);
  await page.screenshot({ path: SHOTS + '/19-eval-run-detail.png', fullPage: true });
} catch (e) {
  ok('EXCEPTION', false, e && e.message ? e.message : String(e));
} finally {
  const failed = results.filter((r) => !r.startsWith('PASS'));
  console.log('\n=== 19-agent-eval: ' + (failed.length === 0 ? 'ALL PASS' : failed.length + ' FAILED') + ' ===');
  if (failed.length) console.log(failed.join('\n'));
  await browser.close();
  process.exit(failed.length === 0 ? 0 : 1);
}
