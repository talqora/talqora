// E2E 第十二段:群聊多人会议(视频)。
//
// 覆盖:3 个独立浏览器上下文(真实登录态)在同一个群里
//   A 发起视频会议 → B/C 收到邀请并加入 → 三方各看到 3 个画面 →
//   B 静音后 A 侧出现静音角标 → C 离开后剩余 2 人 → A(主持人)结束会议 → B 收到结束态。
//
// 运行(需要 web:5173 / biz:3007 / gateway:8090 已起):
//   node e2e/12-group-conference.mjs
//
// 与 01-11 的差异:会议必须"多人同时在线",所以不使用 playwright-cli 的单 page 模式,
// 而是直接启动 Chromium(带伪造摄像头/麦克风参数)并创建多个 context。
import { execSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';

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
const SHOTS = '/tmp/conference-e2e-shots';
mkdirSync(SHOTS, { recursive: true });

const results = [];
const ok = (name, cond, extra = '') => {
  const line = `${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`;
  results.push(line);
  console.log(line);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(page, pathname, init = {}) {
  return page.evaluate(
    async ({ pathname, init }) => {
      const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || '';
      const r = await fetch(pathname, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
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
    },
    { pathname, init },
  );
}

async function newContext() {
  const ctx = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 820 },
  });
  await ctx.grantPermissions(['camera', 'microphone'], { origin: BASE });
  return ctx;
}

async function uiLogin(page, username, password) {
  await page.goto(`${BASE}/auth`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(800);
  const inputs = page.locator('input:not([type=checkbox])');
  await inputs.nth(0).fill(username);
  await inputs.nth(1).fill(password);
  await page.locator('button[type=submit]').first().click();
  await page.waitForURL(/\/chat/, { timeout: 20000 });
  await page.waitForTimeout(1200);
}

async function readUserId(page) {
  const handle = await page.waitForFunction(
    () => {
      const raw = localStorage.getItem('persist:root');
      if (!raw) return false;
      try {
        const id = JSON.parse(JSON.parse(raw).user).id;
        return id || false;
      } catch {
        return false;
      }
    },
    null,
    { timeout: 20000 },
  );
  return handle.jsonValue();
}

async function waitTiles(page, n, timeout = 30000) {
  await page.waitForFunction(
    (n) => document.querySelectorAll('[data-testid="conf-tile"]').length === n,
    n,
    { timeout },
  );
}

async function remoteVideoReady(page, need) {
  return page.waitForFunction(
    (need) => {
      const videos = Array.from(document.querySelectorAll('[data-testid="conf-tile"] video'));
      return videos.filter((v) => v.srcObject && v.srcObject.getVideoTracks().length > 0 && v.videoWidth > 0).length >= need;
    },
    need,
    { timeout: 25000 },
  ).then(() => true).catch(() => false);
}

const browser = await chromium.launch({
  headless: true,
  args: [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--allow-insecure-localhost',
  ],
});

let ctxA, ctxB, ctxC;
try {
  // ── 0) 管理员会话:生成 3 枚邀请码并注册 3 个用户 ──
  const setupCtx = await browser.newContext({ ignoreHTTPSErrors: true });
  const setup = await setupCtx.newPage();
  await setup.goto(`${BASE}/auth`, { waitUntil: 'domcontentloaded' });
  await api(setup, '/api/check-username?username=probe');

  const admin = await api(setup, '/api/admin/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'admin', password: 'dev-admin-password' }),
  });
  ok('管理员登录', admin.status === 200 && admin.body?.success !== false, `status=${admin.status}`);

  const codes = [];
  for (let i = 0; i < 3; i++) {
    const r = await api(setup, '/api/admin/invite-codes', { method: 'POST', body: '{}' });
    codes.push(r.body?.data?.code || '');
  }
  ok('生成 3 枚邀请码', codes.every(Boolean), codes.join(','));

  const suffix = Date.now().toString(36);
  const users = ['ca', 'cb', 'cc'].map((p, i) => ({
    username: `${p}${suffix}`,
    email: `${p}${suffix}@e2e.test`,
    password: 'Aa123456',
    inviteCode: codes[i],
  }));

  for (const u of users) {
    const r = await api(setup, '/api/register', {
      method: 'POST',
      body: JSON.stringify({
        username: u.username,
        email: u.email,
        password: u.password,
        phone: null,
        nickname: u.username,
        avatar: '',
        bio: '',
        status: 'online',
        inviteCode: u.inviteCode,
      }),
    });
    ok(`注册 ${u.username}`, r.status < 400 && r.body?.success !== false, `status=${r.status}`);
  }

  // ── 1) 三个独立上下文登录 ──
  ctxA = await newContext();
  const pageA = await ctxA.newPage();
  await uiLogin(pageA, users[0].username, users[0].password);
  const idA = await readUserId(pageA);
  ok('A 登录并拿到 userId', !!idA, String(idA));

  ctxB = await newContext();
  const pageB = await ctxB.newPage();
  await uiLogin(pageB, users[1].username, users[1].password);
  const idB = await readUserId(pageB);
  ok('B 登录并拿到 userId', !!idB, String(idB));

  ctxC = await newContext();
  const pageC = await ctxC.newPage();
  await uiLogin(pageC, users[2].username, users[2].password);
  const idC = await readUserId(pageC);
  ok('C 登录并拿到 userId', !!idC, String(idC));

  // ── 2) A 建群(三人)──
  const created = await api(pageA, '/group/create', {
    method: 'POST',
    body: JSON.stringify({ userId: String(idA), memberIds: [idB, idC], name: `会议测试${suffix}` }),
  });
  const conversationId = created.body?.data?.conversationId;
  ok('A 创建三人群', created.status === 200 && !!conversationId, `conv=${conversationId}`);

  // 旁路群:更新时间更晚,用于证明"会议会话置顶"不是碰巧本来就排第一。
  await pageA.waitForTimeout(1100);
  const other = await api(pageA, '/group/create', {
    method: 'POST',
    body: JSON.stringify({ userId: String(idA), memberIds: [idB], name: `旁路群${suffix}` }),
  });
  const otherConversationId = other.body?.data?.conversationId;
  ok('A 创建旁路群', other.status === 200 && !!otherConversationId, `conv=${otherConversationId}`);

  const chatUrl = `${BASE}/chat/${conversationId}`;
  for (const p of [pageA, pageB, pageC]) {
    await p.goto(chatUrl, { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(1500);
  }
  ok('三人进入同一群聊', [pageA, pageB, pageC].every((p) => p.url().includes(conversationId)));

  // 未开会时,更新的旁路群应排在会议群前面
  const firstBeforeMeeting = await pageA
    .locator('[data-conversation-id]')
    .first()
    .getAttribute('data-conversation-id');
  ok(
    '非会议会话按活跃时间排序',
    firstBeforeMeeting === otherConversationId,
    `first=${firstBeforeMeeting} other=${otherConversationId}`,
  );

  // ── 3) A 发起视频会议 ──
  // 群聊头部与单聊一致:视频按钮直接发起视频会议(不再二次选择)。
  await pageA.locator('[data-testid="conf-entry"]').click();
  await waitTiles(pageA, 1, 20000);
  ok('A 发起会议并出现本地画面', true);
  await pageA.screenshot({ path: `${SHOTS}/01-a-started.png` }).catch(() => {});

  // 会话列表:会议群置顶 + "会议中"标签 + 会议预览覆盖最后一条消息
  await pageA
    .locator(`[data-conversation-id="${conversationId}"][data-meeting="true"]`)
    .waitFor({ timeout: 10000 });
  const meetingRowText = await pageA.locator(`[data-conversation-id="${conversationId}"]`).innerText();
  const firstAfterMeeting = await pageA
    .locator('[data-conversation-id]')
    .first()
    .getAttribute('data-conversation-id');
  ok(
    '会议群会话置顶',
    firstAfterMeeting === conversationId,
    `first=${firstAfterMeeting} meeting=${conversationId}`,
  );
  ok(
    '会议群显示会议中状态',
    /会议中|In meeting/.test(meetingRowText) && /视频会议|Video meeting/.test(meetingRowText),
    meetingRowText.replace(/\n/g, ' | '),
  );

  // 发起会议 = 一条群消息记录
  await pageA
    .locator('[data-testid="chat-message"]')
    .getByText(/发起了视频会议|发起了语音会议|Started a (video|voice) meeting/)
    .first()
    .waitFor({ timeout: 10000 });
  ok('会议发起写入群消息记录', true);

  // 其他成员看到的记录必须归属发起人(群聊消息行会显示发送者昵称)
  const bStartRecord = pageB
    .locator('[data-testid="chat-message"]')
    .filter({ hasText: /发起了视频会议|发起了语音会议|Started a (video|voice) meeting/ })
    .first();
  await bStartRecord.waitFor({ timeout: 10000 });
  const bStartRecordText = await bStartRecord.innerText();
  ok(
    '会议记录归属发起人',
    bStartRecordText.includes(users[0].username),
    bStartRecordText.replace(/\n/g, ' | '),
  );

  // ── 4) B/C 不弹窗,仅通过输入框上方的会议胶囊自行加入 ──
  await pageB.locator('[data-testid="conf-capsule"]').waitFor({ timeout: 20000 });
  ok('B 未弹出邀请弹窗', (await pageB.locator('[data-testid="conf-incoming"]').count()) === 0);

  // 非主持人也通过 conf:room-state 收到状态:会话列表显示会议中并置顶
  await pageB
    .locator(`[data-conversation-id="${conversationId}"][data-meeting="true"]`)
    .waitFor({ timeout: 10000 });
  const bFirstConversation = await pageB
    .locator('[data-conversation-id]')
    .first()
    .getAttribute('data-conversation-id');
  ok(
    'B 的会话列表会议群置顶',
    bFirstConversation === conversationId,
    `first=${bFirstConversation} meeting=${conversationId}`,
  );

  // 胶囊必须在输入框正上方(用户反馈过位置错误)
  const capsuleBox = await pageB.locator('[data-testid="conf-capsule"]').boundingBox();
  const composerBox = await pageB.locator('textarea').first().boundingBox();
  ok(
    '胶囊位于输入框上方',
    !!capsuleBox && !!composerBox && capsuleBox.y + capsuleBox.height <= composerBox.y + 4,
    `capsule=${JSON.stringify(capsuleBox)} composer=${JSON.stringify(composerBox)}`,
  );
  await pageB.screenshot({ path: `${SHOTS}/08-capsule.png` }).catch(() => {});
  await pageB.locator('[data-testid="conf-capsule"]').click();
  ok('B 点击胶囊加入会议', true);
  await pageB.waitForTimeout(600);

  await pageC.locator('[data-testid="conf-capsule"]').waitFor({ timeout: 20000 });
  ok('C 未弹出邀请弹窗', (await pageC.locator('[data-testid="conf-incoming"]').count()) === 0);
  await pageC.locator('[data-testid="conf-capsule"]').click();
  ok('C 点击胶囊加入会议', true);
  await pageC.waitForTimeout(600);

  await waitTiles(pageA, 3, 35000);
  await waitTiles(pageB, 3, 35000);
  await waitTiles(pageC, 3, 35000);
  ok('三方各看到 3 个参会画面', true);

  // 本地自视镜像(照镜子习惯),远端画面必须保持正常
  const mirrorState = await pageA.evaluate((localId) => {
    const tiles = Array.from(document.querySelectorAll('[data-testid="conf-tile"]'));
    const transformOf = (tile) => {
      const video = tile?.querySelector('video');
      return video ? getComputedStyle(video).transform : '';
    };
    const local = tiles.find((t) => t.getAttribute('data-user-id') === String(localId));
    const remote = tiles.find((t) => t.getAttribute('data-user-id') !== String(localId));
    return { local: transformOf(local), remote: transformOf(remote) };
  }, idA);
  ok(
    '群聊本地画面镜像、远端画面正常',
    mirrorState.local.includes('-1') && !mirrorState.remote.includes('-1'),
    JSON.stringify(mirrorState),
  );

  // 3 人小会应订阅最高档(桌面 1080p / 移动 720p)
  const highTiles = await pageA.locator('[data-testid="conf-tile"][data-quality="high"]').count();
  ok('3 人会议使用高档位画质', highTiles >= 3, `high tiles=${highTiles}`);

  // 桌面全屏:面板占满视口,左上角返回退出
  const normalStageBox = await pageA.locator('[data-testid="conf-stage"]').boundingBox();
  await pageA.locator('[data-testid="conf-fullscreen"]').click();
  await pageA.locator('[data-testid="conf-stage"][data-fullscreen="true"]').waitFor({ timeout: 10000 });
  const fullscreenStageBox = await pageA.locator('[data-testid="conf-stage"]').boundingBox();
  const fsBackBox = await pageA.locator('[data-testid="conf-fs-exit"]').boundingBox();
  ok(
    '桌面全屏后面板占满视口',
    !!normalStageBox &&
      !!fullscreenStageBox &&
      fullscreenStageBox.width > normalStageBox.width * 1.15 &&
      fullscreenStageBox.height > normalStageBox.height * 1.15,
    `normal=${normalStageBox?.width}x${normalStageBox?.height} full=${fullscreenStageBox?.width}x${fullscreenStageBox?.height}`,
  );
  ok('全屏返回按钮位于左上角', !!fsBackBox && fsBackBox.x < 80 && fsBackBox.y < 80, JSON.stringify(fsBackBox));
  await pageA.screenshot({ path: `${SHOTS}/10-fullscreen.png` }).catch(() => {});
  await pageA.locator('[data-testid="conf-fs-exit"]').click();
  await pageA.locator('[data-testid="conf-stage"][data-fullscreen="false"]').waitFor({ timeout: 10000 });
  ok('退出全屏恢复面板', true);

  // 移动端:弹窗不铺满屏幕 + 正方形 tile + 移动端全屏
  await pageA.setViewportSize({ width: 390, height: 844 });
  await pageA.waitForTimeout(700);
  const mobileStageBox = await pageA.locator('[data-testid="conf-stage"]').boundingBox();
  const mobileTileBox = await pageA.locator('[data-testid="conf-tile"]').first().boundingBox();
  ok(
    '移动端会议弹窗不铺满屏幕',
    !!mobileStageBox && mobileStageBox.width < 390 && mobileStageBox.height < 844,
    JSON.stringify(mobileStageBox),
  );
  ok(
    '移动端人员画面为正方形',
    !!mobileTileBox && Math.abs(mobileTileBox.width - mobileTileBox.height) <= 2,
    JSON.stringify(mobileTileBox),
  );
  ok('移动端一页显示 3 人', (await pageA.locator('[data-testid="conf-tile"]').count()) === 3);
  await pageA.screenshot({ path: `${SHOTS}/11-mobile.png` }).catch(() => {});

  await pageA.locator('[data-testid="conf-fullscreen"]').click();
  await pageA.locator('[data-testid="conf-stage"][data-fullscreen="true"]').waitFor({ timeout: 10000 });
  const mobileFullscreenBox = await pageA.locator('[data-testid="conf-stage"]').boundingBox();
  ok(
    '移动端全屏占满视口',
    !!mobileFullscreenBox && mobileFullscreenBox.width >= 388 && mobileFullscreenBox.height >= 842,
    JSON.stringify(mobileFullscreenBox),
  );
  await pageA.locator('[data-testid="conf-fs-exit"]').click();
  await pageA.locator('[data-testid="conf-stage"][data-fullscreen="false"]').waitFor({ timeout: 10000 });
  await pageA.setViewportSize({ width: 1280, height: 800 });
  await pageA.waitForTimeout(500);
  await waitTiles(pageA, 3, 10000);
  ok('恢复桌面布局后仍有 3 人画面', true);

  // 聚焦模式:点击 B 的画面 → 只保留 B 的 tile、画面放大、强制最高档;退出恢复宫格
  const remoteTile = pageA.locator('[data-testid="conf-tile"]').nth(1);
  const beforeFocus = await remoteTile.boundingBox();
  await remoteTile.click();
  await pageA.locator('[data-testid="conf-focus-exit"]').waitFor({ timeout: 10000 });
  const focusedCount = await pageA.locator('[data-testid="conf-tile"]').count();
  const focusedBox = await pageA.locator('[data-testid="conf-tile"]').boundingBox();
  const focusedQuality = await pageA.locator('[data-testid="conf-tile"]').getAttribute('data-quality');
  ok('聚焦后只显示 1 路画面', focusedCount === 1, `tiles=${focusedCount}`);
  ok(
    '聚焦画面明显放大',
    !!beforeFocus && !!focusedBox && focusedBox.width > beforeFocus.width * 1.5,
    `before=${beforeFocus?.width} after=${focusedBox?.width}`,
  );
  ok('聚焦画面使用最高档', focusedQuality === 'high', `quality=${focusedQuality}`);
  const audioSinks = await pageA.locator('[data-testid="conf-audio-sink"]').count();
  ok('聚焦时保留其他人的音频旁路', audioSinks === 1, `sinks=${audioSinks}`);
  const audioWired = await pageA.evaluate(() => {
    const el = document.querySelector('[data-testid="conf-audio-sink"]');
    return !!(el && el.srcObject && el.srcObject.getAudioTracks().length > 0);
  });
  ok('音频旁路已接入远端音轨', audioWired);
  await pageA.screenshot({ path: `${SHOTS}/09-focus.png` }).catch(() => {});

  await pageA.locator('[data-testid="conf-focus-exit"]').click();
  await waitTiles(pageA, 3, 20000);
  ok('退出聚焦恢复 3 人宫格', true);

  const videoReady = await remoteVideoReady(pageA, 2);
  ok('A 侧收到 2 路远端视频帧', videoReady);
  await pageA.screenshot({ path: `${SHOTS}/02-a-three.png` }).catch(() => {});
  await pageB.screenshot({ path: `${SHOTS}/03-b-three.png` }).catch(() => {});

  // 群头部"会议中"角标
  const badge = await pageA.locator('[class*="conf_badge"]').count();
  ok('群头部显示会议人数角标', badge > 0);

  // ── 5) B 静音 → A 侧出现静音角标 ──
  await pageB.locator('[data-testid="conf-mute"]').click();
  await pageA.waitForFunction(
    () => document.querySelectorAll('[data-testid="conf-mic-off"]').length >= 1,
    null,
    { timeout: 15000 },
  );
  ok('B 静音状态同步到 A', true);
  await pageA.screenshot({ path: `${SHOTS}/04-a-mute.png` }).catch(() => {});

  // ── 6) C 离开 → A/B 剩 2 人 ──
  await pageC.locator('[data-testid="conf-leave"]').click();
  await waitTiles(pageA, 2, 20000);
  await waitTiles(pageB, 2, 20000);
  ok('C 离开后 A/B 只剩 2 人', true);

  // ── 7) C 离会后:胶囊重新出现,点击胶囊再次入会(用户反馈的失败路径)──
  await pageC.waitForFunction(
    () => !!document.querySelector('[class*="conf_badge"]'),
    null,
    { timeout: 15000 },
  );
  ok('C 离开后群头部仍显示进行中会议', true);
  await pageC.locator('[data-testid="conf-capsule"]').waitFor({ timeout: 15000 });
  ok('C 离开后会议胶囊重新出现', true);
  await pageC.locator('[data-testid="conf-capsule"]').click();
  await waitTiles(pageC, 3, 30000);
  await waitTiles(pageA, 3, 30000);
  ok('C 通过胶囊重新加入成功', true);
  await pageC.screenshot({ path: `${SHOTS}/07-c-rejoined.png` }).catch(() => {});

  // ── 8) A(主持人)结束会议 → B/C 收到结束态;会话列表取消置顶 ──
  await pageA.locator('[data-testid="conf-leave"]').click();
  await pageB.locator('[data-testid="conf-ended"]').waitFor({ timeout: 15000 });
  ok('主持人结束会议,B 收到结束态', true);
  await pageB.screenshot({ path: `${SHOTS}/05-b-ended.png` }).catch(() => {});

  // 结束会议 = 又一条群消息记录;会话因这条新消息继续保持在前
  await pageA
    .locator('[data-testid="chat-message"]')
    .getByText(/结束了视频会议|结束了语音会议|Ended the (video|voice) meeting/)
    .first()
    .waitFor({ timeout: 10000 });
  ok('会议结束写入群消息记录', true);

  await pageA
    .locator(`[data-conversation-id="${conversationId}"][data-meeting="false"]`)
    .waitFor({ timeout: 10000 });
  const firstAfterEnd = await pageA
    .locator('[data-conversation-id]')
    .first()
    .getAttribute('data-conversation-id');
  const endRowText = await pageA.locator(`[data-conversation-id="${conversationId}"]`).innerText();
  ok(
    '会议结束后因会议消息仍排在前',
    firstAfterEnd === conversationId,
    `first=${firstAfterEnd} meeting=${conversationId}`,
  );
  ok(
    '会话预览显示会议结束记录',
    /结束了视频会议|结束了语音会议|Ended the (video|voice) meeting/.test(endRowText),
    endRowText.replace(/\n/g, ' | '),
  );
} catch (e) {
  ok('E2E 执行未抛异常', false, e?.message || String(e));
  try {
    await (await browser.contexts()[0]?.pages()[0])?.screenshot({ path: `${SHOTS}/99-failure.png` });
  } catch {
    /* ignore */
  }
} finally {
  console.log('\n===== 会议 E2E 结果 =====');
  console.log(results.join('\n'));
  const failed = results.filter((r) => r.startsWith('FAIL')).length;
  console.log(`\n${results.length - failed}/${results.length} 通过`);
  for (const c of [ctxA, ctxB, ctxC]) {
    if (c) await c.close().catch(() => {});
  }
  await browser.close().catch(() => {});
  process.exit(failed ? 1 : 0);
}
