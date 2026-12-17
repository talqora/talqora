// E2E 第二十四段：后端专家群聊「记忆与上下文」专项实测（真实 Playwright 多用户 + 视频录制，不截图）。
//
// 场景定义：rag-server/docs/评测/评测记录/261217群聊记忆与上下文实测/00-测试方案与场景确认/scenarios.json
// 输出：$EXPERIMENT_OUT_DIR/experiment-run.json 与本地实验日志；视频输出到 $EXPERIMENT_VIDEO_DIR
// 运行：
//   cd /Users/jaytu/talqora
//   EXPERIMENT_OUT_DIR=/tmp/backend-expert-memory-context \
//   node web/e2e/24-backend-expert-memory-context.mjs
//
// 复用的前置环境：上一轮 Run ber-pwrmy7 的 4 个真实用户、主 Agent 39「后端专家」、主知识库 32（155 篇 / 1468 chunks）。
import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  statSync,
  rmSync,
  existsSync,
} from 'node:fs';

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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.E2E_BASE_URL || 'https://localhost:5173';
const PWD = process.env.E2E_PASSWORD || 'Aa123456';
const RECORD_DIR = path.resolve(
  process.env.EXPERIMENT_RECORD_DIR
    || path.join(
      __dirname,
      '../../../agent-server/apps/rag-server/docs/评测/评测记录/261217群聊记忆与上下文实测',
    ),
);
const SCENARIOS_FILE = path.resolve(
  process.env.EXPERIMENT_SCENARIOS_FILE
    || path.join(RECORD_DIR, '00-测试方案与场景确认', 'scenarios.json'),
);
const OUT_DIR = path.resolve(process.env.EXPERIMENT_OUT_DIR || '/tmp/backend-expert-memory-context');
const FINAL_VIDEO_DIR = path.resolve(process.env.EXPERIMENT_VIDEO_DIR || path.join(RECORD_DIR, 'videos'));
const TMP_VIDEO_DIR = path.join(OUT_DIR, 'video-tmp');
const defs = JSON.parse(readFileSync(SCENARIOS_FILE, 'utf-8'));
const tag = process.env.EXPERIMENT_TAG || Date.now().toString(36).slice(-6);
const RUN_ID = `${defs.runIdPrefix || 'ber-memctx'}-${tag}`;
const USERS = defs.reuse.users;
const AGENT = defs.reuse.agent;
mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(FINAL_VIDEO_DIR, { recursive: true });
mkdirSync(TMP_VIDEO_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

const run = {
  experiment: 'memory-context-e2e',
  suite: defs.suite,
  runId: RUN_ID,
  tag,
  startedAt: nowIso(),
  finishedAt: null,
  environment: {
    base: BASE,
    browser: 'Playwright Chromium headless',
    viewport: { width: 1440, height: 960 },
    recordVideo: true,
    screenshotsEnabled: false,
    reuse: defs.reuse,
    configSnapshot: defs.configSnapshot,
    modelConfig: {
      answer_model: 'deepseek-chat',
      llm_provider: 'deepseek',
      llm_base_url: 'https://api.deepseek.com/v1',
      embed_model: 'text-embedding-v4',
      embed_base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      judge_model_config: 'qwen-plus',
      judge_called: false,
      judge_mode: 'not-called (rules checks + manual adjudication)',
    },
  },
  users: USERS,
  agent: AGENT,
  knowledgeBase: defs.reuse.knowledgeBase,
  scenarioDefinitions: defs.scenarios,
  groups: {},
  scenarios: [],
  assertions: [],
  pageErrors: [],
  videos: [],
  screenshots: [],
};

function saveRun() {
  try {
    writeFileSync(path.join(OUT_DIR, 'experiment-run.json'), JSON.stringify(run, null, 2));
  } catch (e) {
    console.error('[saveRun error]', e.message);
  }
}
function recordAssertion(name, pass, detail = '') {
  run.assertions.push({ name, pass: Boolean(pass), detail, at: nowIso() });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  saveRun();
  return pass;
}
function attachErrorLogger(page, label) {
  page.on('pageerror', (e) => {
    run.pageErrors.push({ label, at: nowIso(), error: String(e).slice(0, 400) });
    console.log(`  [pageerror:${label}] ${String(e).slice(0, 200)}`);
  });
}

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
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: r.status, body };
  }, { pathname, init });
}

async function loginUser(browser, key, user, viewport = { width: 1280, height: 900 }) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport });
  const page = await ctx.newPage();
  page.setDefaultTimeout(30000);
  attachErrorLogger(page, `login:${key}`);
  await page.goto(`${BASE}/auth`, { waitUntil: 'domcontentloaded' });
  await sleep(1400);
  const inputs = page.locator('input:not([type=checkbox])');
  const count = await inputs.count();
  if (count < 2) throw new Error(`登录页输入框不足 ${key}: count=${count}`);
  await inputs.nth(0).fill(user.username);
  await inputs.nth(1).fill(PWD);
  await page.locator('button[type=submit]').first().click();
  await page.waitForURL(/\/chat(\b|\/|$)/, { timeout: 12000 }).catch(() => {});
  await sleep(1800);
  if (!/\/chat(\b|\/|$)/.test(page.url())) {
    throw new Error(`登录未跳转 ${key} (${user.username}): url=${page.url()}`);
  }
  const me = await api(page, '/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: user.username, password: PWD }),
  });
  const uid = Number(me.body?.data?.id || 0);
  if (!uid) throw new Error(`登录校验失败 ${key}: ${JSON.stringify(me.body).slice(0, 200)}`);
  return { ctx, page, uid, username: user.username, key };
}

async function openGroupChat(page, gid) {
  await page.goto(`${BASE}/chat/group_${gid}`, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid="chat-more-btn"]').first().waitFor({ state: 'visible', timeout: 20000 });
  await page.locator('textarea:visible').first().waitFor({ state: 'visible', timeout: 20000 });
  await sleep(1500);
}

async function installBotObserver(page) {
  await page.evaluate(() => {
    if (window.__expBotEvents) return;
    window.__expBotEvents = [];
    window.__expSeenBotIds = new Set(
      [...document.querySelectorAll('[data-testid="chat-message"]')]
        .filter((r) => r.querySelector('[data-testid="bot-badge"]'))
        .map((r) => r.getAttribute('data-msg-id'))
        .filter(Boolean),
    );
    const scan = () => {
      const rows = [...document.querySelectorAll('[data-testid="chat-message"]')].filter(
        (r) => r.querySelector('[data-testid="bot-badge"]'),
      );
      for (const row of rows) {
        const id = row.getAttribute('data-msg-id') || '';
        if (!id || window.__expSeenBotIds.has(id)) continue;
        window.__expSeenBotIds.add(id);
        let content = '';
        try {
          const clone = row.cloneNode(true);
          const badge = clone.querySelector('[data-testid="bot-badge"]');
          if (badge && badge.parentElement) badge.parentElement.remove();
          content = clone.innerText.trim();
        } catch {
          content = row.innerText.trim();
        }
        window.__expBotEvents.push({
          t: Date.now(),
          count: window.__expBotEvents.length,
          msgId: id,
          domText: row.innerText,
          content,
        });
      }
    };
    const obs = new MutationObserver(scan);
    obs.observe(document.body, { childList: true, subtree: true });
    window.__expObserver = obs;
  });
}

async function botEvents(page) {
  return page.evaluate(() => (window.__expBotEvents || []).map((e) => ({ ...e })));
}

async function showLatest(page) {
  try {
    await page.evaluate(() => {
      const rows = [...document.querySelectorAll('[data-testid="chat-message"]')];
      const last = rows[rows.length - 1];
      if (last) last.scrollIntoView({ block: 'end', inline: 'nearest' });
      const scrollers = [...document.querySelectorAll('*')].filter((el) => {
        const s = getComputedStyle(el);
        return (s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 20;
      });
      for (const el of scrollers) el.scrollTop = el.scrollHeight;
    });
  } catch {
    // ignore scroll issues; video will still contain latest DOM if visible
  }
  await sleep(260);
}

async function sendPlain(page, text) {
  const composer = page.locator('textarea:visible').first();
  await composer.click();
  await composer.fill(text);
  await sleep(120);
  const t0 = Date.now();
  await page.getByRole('button', { name: /发送|Send/ }).last().click();
  const t1 = Date.now();
  await sleep(280);
  return { sentAt: t0, sentAtEnd: t1 };
}

async function pickMentionCandidate(page, targetName, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const cand = page.locator('[data-testid="mention-item"]').filter({ hasText: targetName }).first();
    if (await cand.count()) {
      try {
        await cand.click({ timeout: 2500 });
        return true;
      } catch {
        // retry
      }
    }
    await sleep(300);
  }
  throw new Error(`@ 补全未找到候选 ${targetName}`);
}

async function sendAgentMention(page, agentName, body) {
  const composer = page.locator('textarea:visible').first();
  await composer.click();
  await composer.fill('@');
  await sleep(420);
  await pickMentionCandidate(page, agentName);
  await sleep(300);
  const cur = await composer.inputValue();
  let next = cur;
  if (body) next = /\s$/.test(cur) ? `${cur}${body}` : `${cur} ${body}`;
  await composer.fill(next);
  await sleep(150);
  const t0 = Date.now();
  await page.getByRole('button', { name: /发送|Send/ }).last().click();
  const t1 = Date.now();
  await sleep(360);
  return { sentAt: t0, sentAtEnd: t1, composerAfterPick: cur, composerFinalLength: next.length };
}

async function waitNewBotReply(page, baselineEvents, timeoutMs = 90000) {
  await page.waitForFunction(
    (n) => (window.__expBotEvents || []).length > n,
    baselineEvents,
    { timeout: timeoutMs, polling: 100 },
  );
  await sleep(260);
  return page.evaluate(({ baselineEvents }) => {
    const events = window.__expBotEvents || [];
    const ev = events[baselineEvents] || events[events.length - 1];
    return {
      domText: ev ? ev.domText : '',
      content: ev ? ev.content : '',
      msgId: ev ? ev.msgId : '',
      count: events.length,
      arrivedAt: ev ? ev.t : Date.now(),
    };
  }, { baselineEvents });
}

async function createGroup(ownerPage, ownerUid, name, memberIds) {
  const res = await api(ownerPage, '/group/create', {
    method: 'POST',
    body: JSON.stringify({ name, userId: String(ownerUid), memberIds }),
  });
  const gid = Number(res.body?.data?.groupId || 0);
  if (!gid) throw new Error(`建群失败 ${name}: ${JSON.stringify(res.body).slice(0, 240)}`);
  return { gid, status: res.status };
}

async function inviteAgentApi(ownerPage, gid, agentId) {
  const res = await api(ownerPage, '/group/agents/invite', {
    method: 'POST',
    body: JSON.stringify({ groupId: gid, agentId }),
  });
  await sleep(900);
  return res;
}

async function groupInfo(ownerPage, gid) {
  const res = await api(ownerPage, `/group/info?groupId=${gid}`);
  return res.body?.data || null;
}

const SHORT_CHATTER = [
  '今天上午的构建队列有点慢，午休前应该能清完。',
  '我刚把会议室的白板擦了，下午评审会可以直接用。',
  '楼下咖啡机又补货了，美式比昨天好喝一点。',
  '谁知道行政领办公用品要填哪个表？',
  '填物品申领表就行，在共享盘里，记得写上部门。',
  '昨晚的监控大盘看着挺平稳，没有新的告警。',
  '最近天气降温，大家下班别忘了带外套。',
  '我下午三点左右要去取个快递，有事群里叫我。',
  '打印机卡纸我刚处理好，现在可以正常用了。',
  '周末团建的投票还在群里，没投的记得补一下。',
  '刚泡了杯茶，今天状态比早上好多了。',
  '提醒一下，晚上八点以后大楼侧门会关闭，要从正门走。',
  '我把周报模板更新了一版，格式比之前清爽不少。',
  '前台说有新的绿植到了，摆在大门口靠窗的位置。',
  '中午外卖拼单差两个人，想一起的在我这报一下。',
  '电梯今天检修一部，等电梯可能会慢一点。',
  '共享盘里那个旧目录我先别删，里面还有去年的资料。',
  '刚看到通知，明天上午九点半会议室有消防演练。',
  '下午茶水果放在茶水间了，大家自取就好。',
  '我今天先走一步，有急事可以直接给我发消息。',
];

// 14 条约 200–240 字普通长消息：无 @、不含 api-breaker/失败次数/发布窗口/TTL/Service 等答案关键词。
const LONG_CHATTER = [
  '例行巡检记录：网关节点 CPU 使用率 34%，内存占用 61%，磁盘剩余 182GB，连接池活跃 48、空闲 16，只读副本延迟都低于 20ms，缓存命中率保持在 92% 左右，慢查询数量比昨天少了一些，日志采集链路也正常，稍后我会把巡检结果整理到共享文档里。另外，今天上午各业务线的只读接口响应都很稳定，后台任务队列没有积压，监控面板上也没有新增提醒，值班同事按常规节奏继续观察即可。',
  '会议室与办公区检查：三楼东侧会议室投影仪已重新对焦，白板笔补齐了黑蓝红三色，空调设定在 26 度；茶水间净水器滤芯倒计时还剩 18 天，储物柜钥匙已归还前台，消防通道没有堆放杂物，今天值日同事可以按清单逐项打勾确认。另外，储物间里的备用笔芯和便签纸我都重新归位了，标签朝外摆放方便取用；借出的订书机请记得在登记表上补一下归还日期，下午行政会再统一盘点一次。',
  '昨晚的例行任务汇总：离线报表在凌晨两点十七分跑完，数据分区写入正常，文件大小 3.8GB 左右，校验和一致；导出任务共执行 42 个步骤，没有超时或重试，备库同步延迟一直低于 3 秒，早上交接时可以直接查看共享目录里的汇总表。另外，夜间批量任务的日志已经按日期归档，临时目录里的中间文件清理完毕，相关负责人确认过字段格式和昨天一致，后续如需补跑可以沿用同一份配置说明。',
  '机房环境抄表：A 排机柜进风温度 22.4 度，出风温度 31.8 度，湿度 46%，UPS 负载 58%，电池组自检通过；B 排风扇转速正常，没有异响和告警灯，走线槽盖板已复位，门禁记录显示夜间只有值班同事进出过两次，整体状态平稳。另外，冷通道封闭胶条检查正常，备用照明和应急电源指示都能亮起，温湿度传感器的校准标签尚未到期，下周巡检时再复核一次记录即可。',
  '文档整理进度：我上午把部署手册的目录重新排了一遍，删掉了重复的旧截图说明，补上了环境变量清单和一份示例配置；其中三个章节还缺负责人确认，已经标黄放在评审列表里，下午大家有空的话帮忙扫一眼，有错别字直接在批注里提。另外，术语表和常见问题页也同步调整了锚点链接，导出的 PDF 目录页码能对应上，旧版压缩包先留在归档目录，等确认无误后再统一清理。',
  '构建镜像仓库清理：保留了最近三十天带版本号的镜像标签，删除了 27 个过期快照，释放空间约 41GB；清理脚本先做了只读预演，确认没有正在被引用的层之后才执行，回收站里留了一份清单，后续如需追溯可以按时间范围查找。另外，临时构建缓存也顺带清掉了大半，仓库索引压缩后拉取速度有所提升，清理报告已经上传到共享目录，包含删除清单和空间变化对比。',
  '监控面板核对：告警规则里近七天触发了 6 次提醒，其中 4 次为夜间低峰期的短暂抖动，已自动恢复，另外 2 次是阈值调优前的测试消息；各业务看板的刷新间隔统一到 30 秒，颜色分级和说明文字也补全了，晚些时候我会关闭两个无人订阅的旧看板。另外，面板模板更新后已同步给值班同事，截图说明和指标口径放进了说明页，后续新增图表时可以直接复用现有样式。',
  '办公网络排查：四楼东侧工位昨天偶尔掉线，我检查了交换机端口和网线水晶头，重新插紧后连续测试二十分钟正常；无线信道已经避开拥挤频段，AP 固件版本一致，目前没有发现丢包，后续两天再观察一下，如果有问题再约网络同事现场复测。另外，打印区那台交换机的指示灯状态也核对过，网线标签重新贴了一遍，方便以后按工位快速定位对应端口。',
  '测试环境例行检查：预发集群里三个命名空间的 Pod 全部处于运行状态，节点磁盘使用率最高 47%，镜像拉取缓存命中正常；昨天新增的两条配置项已经生效，回滚脚本也复查过一遍，执行步骤和变量说明都写进了变更记录，下周一开始轮到下一组值班。另外，测试账号的权限清单和上月相比没有多余变更，临时开放的白名单已按约定回收，环境健康检查表已经更新到共享目录，大家有需要可以随时查看。',
  '资产盘点登记：我核对了办公区 26 台显示器和 18 台笔记本的编号，有一台显示器标签磨损需要补贴，另外两把备用网线已经放回工具柜；盘点表按楼层和工位号排序更新完毕，领用记录和归还日期都补齐了，需要签字的话我下午送过去。另外，会议室转接头和投影遥控器的数量也顺便清点过，借用登记本上有一条信息缺了日期，已经和借用同事确认并在备注里补充完整。',
  '周会材料准备：议题清单目前有六项，其中两项需要研发同步进度，一项需要行政确认场地安排；我把上次会议的行动项逐条复核了一遍，三项已完成、一项因等待外部反馈顺延，会议纪要模板和远程接入方式也已经发到日历邀请里，大家提前十分钟进会即可。另外，上次提到的资料目录已经整理成只读链接，历史会议记录按周归档，新同事可以很快找到对应的讨论背景和跟进人联系方式。',
  '发布说明归档：昨天的常规版本说明已经整理成统一格式，包含变更摘要、影响模块、验证步骤和已知问题四部分，相关链接统一放到共享目录；历史版本按月份建了文件夹，索引页也更新了，方便后来同事按时间直接查找，不再翻聊天记录。另外，旧文档里的过期链接逐个检查过，能替换的已经替换，暂时无法访问的做了标记；归档规则也写进了使用说明，后续直接照模板填写即可。',
  '电梯与门禁巡检：大楼客梯今天上午做过例行保养，运行记录和年检标签都在轿厢内可见；一楼门禁读卡器反应比平时慢一点，物业说正在排查线路，已临时安排保安值守侧门；前台还放了一把备用雨伞，下班晚的同事可以登记借用，明早归还即可。另外，货梯口的警示牌重新摆正了，消防栓前的通道保持畅通，巡检表上已经签字确认，若晚间有新的情况可以直接联系物业值班台。',
  '环境清洁与物资补充：茶水间纸巾、一次性纸杯和洗手液都补满了，冰箱里贴了周末清理提醒，过期食品请及时处理；打印机旁边新增了废纸回收盒，饮水机滤芯更换记录已签字，会议室绿植浇过水，窗台遮阳帘也修复好了，整体检查和上周保持一致。另外，前台展示区的资料架重新分类整理过，旧展板已收进储物间，地面清洁和垃圾清运时间按物业新安排调整到晚间八点，请大家下班前把桌面物品归位。',
];

function makeLongChatter() {
  return LONG_CHATTER.slice();
}

// C1 超长当前消息：恰好 3617 个字符，末尾放真实问题（与上一轮补测同款，但全消息由 UI 发送）。
function makeLongLogMessage() {
  const unit = '运维日志片段：接口平均耗时 120ms，错误率 0.2%，连接池正常，消息堆积 0。\n';
  const tail = '\n\n最后一个问题：APISIX proxy-cache 默认 TTL 是多少秒？';
  const target = 3617;
  let body = '';
  while (body.length + unit.length < target - tail.length) body += unit;
  const remain = target - tail.length - body.length;
  if (remain > 0) body += unit.slice(0, remain);
  const full = body + tail;
  if (full.length !== target) throw new Error(`long log length mismatch ${full.length}`);
  return full;
}

async function main() {
  console.log(`RUN_ID=${RUN_ID} tag=${tag} out=${OUT_DIR} videoDir=${FINAL_VIDEO_DIR}`);
  const browser = await chromium.launch({ headless: true });
  const sessions = {};
  const storageStates = {};
  try {
    // 1) 真实 UI 登录 4 个复用用户（不新建账号、不重新摄取知识库）
    for (const key of ['owner', 'u2', 'u3', 'u4']) {
      const user = USERS[key];
      const viewport = key === 'owner' ? { width: 1440, height: 960 } : { width: 1280, height: 900 };
      const s = await loginUser(browser, key, user, viewport);
      sessions[key] = s;
      storageStates[key] = await s.ctx.storageState();
      console.log(`login ${key}: ${user.username} uid=${s.uid}`);
    }
    recordAssertion(
      '4 个复用用户经真实 UI 登录成功',
      ['owner', 'u2', 'u3', 'u4'].every((k) => sessions[k].uid > 0),
      Object.entries(sessions).map(([k, v]) => `${k}:${v.username}:${v.uid}`).join(', '),
    );
    // U2 的录制页面会以 storageState 另开新 context；原始 U2 登录态保留用于其他检查
    const owner = sessions.owner;
    const auxPages = { u3: sessions.u3.page, u4: sessions.u4.page };

    for (const sc of defs.scenarios) {
      console.log(`\n=== Scenario ${sc.id}: ${sc.title}`);
      const groupName = sc.groupNameTemplate.replace('${tag}', tag);
      const created = await createGroup(owner.page, owner.uid, groupName, [sessions.u2.uid, sessions.u3.uid, sessions.u4.uid]);
      const gid = created.gid;
      const inv = await inviteAgentApi(owner.page, gid, AGENT.id);
      const info = await groupInfo(owner.page, gid);
      const members = info?.members || [];
      const bot = members.find((m) => m.type === 'bot');
      const groupRec = {
        id: gid,
        name: groupName,
        agentId: AGENT.id,
        agentName: AGENT.name,
        bizBotUserId: bot?.userId || null,
        memberCount: members.length,
        inviteStatus: inv.status,
        createdAt: nowIso(),
      };
      run.groups[sc.id] = groupRec;
      recordAssertion(
        `群 ${sc.id} 创建并邀请 Agent ${AGENT.name}`,
        gid > 0 && Boolean(bot),
        `gid=${gid} members=${members.length} bot=${bot?.userId || '-'}`,
      );

      // 为 U3/U4 打开新群聊页面（用于发送闲聊/触发消息；录制画面以 U2 为准）
      for (const key of ['u3', 'u4']) {
        await openGroupChat(auxPages[key], gid);
      }
      // 为 U2 新建带视频录制的 context
      const tmpVideoDir = path.join(TMP_VIDEO_DIR, sc.id);
      mkdirSync(tmpVideoDir, { recursive: true });
      const recCtx = await browser.newContext({
        ignoreHTTPSErrors: true,
        viewport: { width: 1440, height: 960 },
        storageState: storageStates.u2,
        recordVideo: { dir: tmpVideoDir, size: { width: 1440, height: 960 } },
      });
      const recPage = await recCtx.newPage();
      recPage.setDefaultTimeout(30000);
      attachErrorLogger(recPage, `video:${sc.id}`);
      await openGroupChat(recPage, gid);
      await installBotObserver(recPage);
      await showLatest(recPage);

      const scRec = {
        id: sc.id,
        title: sc.title,
        description: sc.description,
        group: groupRec,
        video: null,
        startedAt: nowIso(),
        finishedAt: null,
        steps: [],
        chatter: [],
      };
      run.scenarios.push(scRec);
      saveRun();

      const pagesByKey = { u2: recPage, u3: auxPages.u3, u4: auxPages.u4 };
      for (const step of sc.steps) {
        if (step.type === 'chatter') {
          const bank = step.bank === 'long' ? makeLongChatter() : SHORT_CHATTER;
          const beforeEvents = (await botEvents(recPage)).length;
          for (let i = 0; i < Number(step.count || 0); i++) {
            const sender = step.senderCycle[i % step.senderCycle.length];
            const text = bank[i % bank.length];
            const senderPage = pagesByKey[sender];
            if (!senderPage) throw new Error(`chatter sender ${sender} page missing`);
            const sent = await sendPlain(senderPage, text);
            await sleep(step.bank === 'long' ? 150 : 230);
            await showLatest(recPage);
            await sleep(step.bank === 'long' ? 240 : 300);
            const rec = {
              index: i + 1,
              caseKey: `${sc.id}-CH-${String(i + 1).padStart(2, '0')}`,
              sender,
              text,
              textLen: text.length,
              sentAt: sent.sentAt,
              sentAtEnd: sent.sentAtEnd,
              note: step.note || '',
            };
            scRec.chatter.push(rec);
            console.log(`  [chat ${sc.id}] ${rec.caseKey} ${sender} len=${text.length} ${clean(text).slice(0, 38)}`);
          }
          const afterEvents = (await botEvents(recPage)).length;
          recordAssertion(
            `${sc.id} 插入 ${step.count} 条普通消息无 @ 误触发`,
            afterEvents === beforeEvents,
            `botEvents ${beforeEvents}->${afterEvents}`,
          );
          await sleep(450);
          saveRun();
          continue;
        }
        if (step.type === 'trigger') {
          const senderKey = step.sender;
          const senderPage = pagesByKey[senderKey];
          if (!senderPage) throw new Error(`trigger sender ${senderKey} page missing`);
          const text = step.longTextGenerator === 'log_3617_tail_question'
            ? makeLongLogMessage()
            : String(step.text || '');
          const baseline = (await botEvents(recPage)).length;
          const sent = await sendAgentMention(senderPage, AGENT.name, text);
          await sleep(step.longTextGenerator ? 1200 : 620);
          await showLatest(recPage);
          if (step.longTextGenerator) {
            // 让视频清晰看到长消息末尾的提问段
            await sleep(1700);
            await showLatest(recPage);
          }
          let reply = null;
          let replyTimeout = null;
          try {
            reply = await waitNewBotReply(recPage, baseline, step.timeoutMs || 90000);
            reply.latencyMs = reply.arrivedAt - sent.sentAt;
          } catch (e) {
            replyTimeout = String(e.message || e).slice(0, 260);
          }
          if (reply) {
            await showLatest(recPage);
            await sleep(step.longTextGenerator ? 2200 : 1250);
          } else {
            await showLatest(recPage);
            await sleep(900);
          }
          const rec = {
            type: 'trigger',
            caseKey: step.caseKey,
            sender: senderKey,
            senderUid: sessions[senderKey].uid,
            senderUsername: USERS[senderKey].username,
            question: text,
            questionLen: text.length,
            note: step.note || '',
            longTextGenerator: step.longTextGenerator || null,
            checks: step.checks || [],
            manualRubric: step.manualRubric || '',
            baselineEvents: baseline,
            sentAt: sent.sentAt,
            sentAtEnd: sent.sentAtEnd,
            composerAfterPick: sent.composerAfterPick,
            reply: reply ? {
              domText: reply.domText,
              content: reply.content,
              msgId: reply.msgId,
              arrivedAt: reply.arrivedAt,
              latencyMs: reply.latencyMs,
            } : null,
            replyTimeout,
          };
          scRec.steps.push(rec);
          console.log(
            `  [trigger ${sc.id}] ${step.caseKey} ${senderKey} qlen=${text.length} -> ${
              reply ? `${reply.latencyMs}ms: ${clean(reply.content).slice(0, 90)}` : `TIMEOUT ${replyTimeout}`
            }`,
          );
          saveRun();
          await sleep(300);
          continue;
        }
        throw new Error(`unknown step type: ${step.type}`);
      }

      scRec.finishedAt = nowIso();
      // 关闭录制 context 并落盘视频文件
      const video = recPage.video();
      await recCtx.close();
      let srcVideo = null;
      try {
        srcVideo = await video.path();
      } catch (e) {
        console.log(`  [video warn] ${sc.id}: ${e.message}`);
      }
      if (srcVideo && existsSync(srcVideo)) {
        const dest = path.join(FINAL_VIDEO_DIR, sc.videoFile);
        mkdirSync(path.dirname(dest), { recursive: true });
        copyFileSync(srcVideo, dest);
        const stat = statSync(dest);
        const vsize = stat.size;
        scRec.video = {
          file: dest,
          relative: `videos/${sc.videoFile}`,
          bytes: vsize,
          savedAt: nowIso(),
          durationNote: 'Playwright recordVideo WebM，无截图',
        };
        run.videos.push({ scenarioId: sc.id, file: dest, relative: `videos/${sc.videoFile}`, bytes: vsize });
        recordAssertion(`场景 ${sc.id} 录屏视频已生成`, vsize > 1024, `${sc.videoFile} ${vsize} bytes`);
      } else {
        recordAssertion(`场景 ${sc.id} 录屏视频已生成`, false, 'video path missing');
      }
      try {
        rmSync(tmpVideoDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup errors
      }
      saveRun();
    }

    run.finishedAt = nowIso();
    run.uiChecks = {
      pageErrorCount: run.pageErrors.length,
      groupsCreated: Object.keys(run.groups).length,
      videos: run.videos.length,
      screenshotsEnabled: false,
    };
    saveRun();
    console.log(`\nDONE run=${RUN_ID} groups=${Object.keys(run.groups).length} videos=${run.videos.length} pageErrors=${run.pageErrors.length}`);
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((e) => {
  console.error('FATAL', e?.stack || e);
  run.finishedAt = nowIso();
  run.fatalError = String(e?.stack || e).slice(0, 2000);
  saveRun();
  process.exitCode = 1;
});
