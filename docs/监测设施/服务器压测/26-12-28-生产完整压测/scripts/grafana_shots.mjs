import { chromium } from '/Users/jaytu/.npm/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const PASS = process.env.GF_PASS;
if (!PASS) throw new Error('GF_PASS missing');
const reportDir = '/Users/jaytu/talqora/docs/监测设施/服务器压测/26-12-28-生产完整压测';
const shotsDir = `${reportDir}/shots`;
mkdirSync(shotsDir, { recursive: true });
const base = 'https://tujiang.tech/monitor';
const DASH = {
  tracing: `${base}/d/talqora-tracing/67b17413-bb92-573b-8235-4bcb9cce64a8`,
  overview: `${base}/d/talqora-overview/talqora-e69c8d-e58aa1-e79b91-e68ea7-e680bb-e8a788`,
  slo: `${base}/d/talqora-slo/8dc102d3-4213-5281-8f34-bbd3b8825ca0`,
};

const targets = [
  { name: 's1_on_r1_tracing', key: 's1_on_r1', dash: 'tracing', pad: 3000 },
  { name: 's1_on_r1_overview', key: 's1_on_r1', dash: 'overview', pad: 3000 },
  { name: 's5_on_tracing', key: 's5_on', dash: 'tracing', pad: 3000 },
  { name: 's4_on_tracing', key: 's4_on', dash: 'tracing', pad: 3000 },
  { name: 'rate_rate_12_overview', key: 'rate_rate_12', dash: 'overview', pad: 3000 },
];

const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--ignore-certificate-errors'] });
const ctx = await browser.newContext({ viewport: { width: 1680, height: 1050 }, ignoreHTTPSErrors: true });
const page = await ctx.newPage();

await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded', timeout: 30000 });
await page.waitForSelector('input[name="user"]', { timeout: 15000 });
await page.fill('input[name="user"]', 'admin');
await page.fill('input[name="password"]', PASS);
await page.click('button[type="submit"]');
await page.waitForTimeout(2500);
const urlAfter = page.url();
console.log('after login url:', urlAfter);

const indexRows = [];
for (const t of targets) {
  const run = JSON.parse(readFileSync(`${reportDir}/data/${t.key}.json`, 'utf8'));
  const from = Math.floor(run.startedAt) - t.pad;
  const to = Math.floor(run.endedAt) + t.pad;
  const url = `${DASH[t.dash]}?orgId=1&from=${from}&to=${to}`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(12000);
  const file = `${shotsDir}/${t.name}.png`;
  await page.screenshot({ path: file, fullPage: true });
  indexRows.push(`| \`${t.key}\` | \`${t.name}.png\` | ${from} .. ${to} (${t.dash}) | \`data/${t.key}.json\` |`);
  console.log('shot', t.name, from, to, 'title=', await page.title());
}
writeFileSync(`${shotsDir}/grafana_index.md`, `# Grafana 截图索引（26-12-28 生产完整压测）\n\n> 时间窗为绝对毫秒；截图来自真实 Grafana 页面（Playwright + Chrome 登录后截图，非 /render 占位图或自绘 SVG）。\n\n| 场景 | 截图 | Grafana from..to | 对应数据 |\n|---|---|---|---|\n${indexRows.join('\n')}\n`);
await browser.close();
console.log('done', indexRows.length, 'shots');
