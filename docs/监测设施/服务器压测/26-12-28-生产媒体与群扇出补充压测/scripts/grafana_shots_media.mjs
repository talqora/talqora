import { chromium } from '/Users/jaytu/.npm/_npx/e41f203b7505f1fb/node_modules/playwright/index.mjs';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const PASS = process.env.GF_PASS;
if (!PASS) throw new Error('GF_PASS missing');
const reportDir = '/Users/jaytu/talqora/docs/监测设施/服务器压测/26-12-28-生产媒体与群扇出补充压测';
const shotsDir = `${reportDir}/shots`;
mkdirSync(shotsDir, { recursive: true });
const base = 'https://tujiang.tech/monitor';
const DASH = {
  overview: `${base}/d/talqora-overview/talqora-e69c8d-e58aa1-e79b91-e68ea7-e680bb-e8a788`,
};
const group = JSON.parse(readFileSync(`${reportDir}/data/media_group_fanout_bench.json`, 'utf8'));
const callLoad = JSON.parse(readFileSync(`${reportDir}/data/media_call_load_100.json`, 'utf8')).load;
const confLoad = JSON.parse(readFileSync(`${reportDir}/data/media_conference_load_6x16.json`, 'utf8')).load;
const targets = [
  { name: 'call_load_100_overview', from: callLoad.startedAt - 30000, to: callLoad.endedAt + 30000 },
  { name: 'group_500_online_overview', from: group.scenarios.large_online.startedAt - 30000, to: group.scenarios.large_online.endedAt + 30000 },
  { name: 'conference_load_6x16_overview', from: confLoad.startedAt - 30000, to: confLoad.endedAt + 30000 },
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
const rows = [];
for (const t of targets) {
  const url = `${DASH.overview}?orgId=1&from=${Math.floor(t.from)}&to=${Math.floor(t.to)}`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(12000);
  await page.screenshot({ path: `${shotsDir}/${t.name}.png`, fullPage: true });
  rows.push(`| \`${t.name}\` | ${Math.floor(t.from)} .. ${Math.floor(t.to)} | \`${t.name}.png\` |`);
  console.log('shot', t.name);
}
writeFileSync(`${shotsDir}/grafana_index.md`, `# Grafana 截图索引（26-12-28 生产媒体与群扇出补充压测）\n\n> 真实 Grafana 页面（Playwright + Chrome 登录后截图）；trace-off 轮次无新增 trace，故展示总览仪表盘。\n\n| 场景 | from..to (ms) | 截图 |\n|---|---|---|\n${rows.join('\n')}\n`);
await browser.close();
