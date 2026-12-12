# 浏览器 E2E(Playwright CLI)

不引入 `@playwright/test` 依赖,直接用全局 `playwright-cli` 驱动真实浏览器跑仓库里的端到端断言。

## 运行

```bash
# 0) 前提:web(:5173)+ biz(:3007)+ gateway(:8090) 已起,数据库有可用账号
playwright-cli open https://localhost:5173

# 1) 登录(账号见下),再依次跑三段
playwright-cli run-code --filename=e2e/login.js        # 需自备登录脚本,或用页面上手动登录
playwright-cli run-code --filename=e2e/01-chat-directory.js
playwright-cli run-code --filename=e2e/02-group.js
playwright-cli run-code --filename=e2e/03-deeplink-search-theme.js

# 2) 读取断言结果
playwright-cli eval "window.__e2e1"   # 02 → __e2e2,03 → __e2e3
```

输出形如 `PASS 会话标题都非空` / `FAIL …` / `EXCEPTION …`;全部 PASS 才算通过。

## 覆盖范围

| 脚本 | 覆盖 |
|---|---|
| `01` | 登录跳转、会话列表标题非空(分页默认值回归)、单聊发消息、通讯录新朋友展开、联系人虚拟化 |
| `02` | 建群(+/发起群聊/勾选/完成)、群内发消息、⋯ 群资料面板、成员格等宽、改群名即时生效、改本群昵称 |
| `03` | 深链刷新保持会话、会话搜索过滤、通讯录好友详情、设置弹窗主题项 |
| `04` | 群名/昵称「点击才进入编辑」、**失焦自动取消且不落库**、改名后头部/列表同步、刷新后仍生效 |
| `05` | 群资料「添加」邀请入群:双栏尺寸/圆形勾选/已选 chip/禁用态/Esc + **候选分页与虚拟化**、排除群内成员、成员数增加、刷新保持(13 项) |
| `06` | agent 面板 UI:文档库刷新按钮(纯图标/加载态旋转)、消息文字明暗色(浅黑/深白)、选区不换色(对方绿色覆盖、自己消息半透明白覆盖) |
| `07` | 好友「发消息」链路:双号注册→加好友→同意→通讯录点好友→发消息;`addFriend/replyFriendReq/updateConversationTime` 的 number 形态 200(回归 biz string 绑定 403)、无「拒绝访问」toast、进会话消息区渲染 |
| `08` | 文本气泡全局组件统一(MessageBubble):chatView 圆角 4/14px/6px 尾巴/宽度不塌陷(回归「60%×60%」百分比循环竖排 bug);agent chatTab、gameView 与 chatView 同一组件(module 哈希一致);gameView 圆角 10→4、字号 13→14 |
| `09` | 会话列表搜索框:未登录自动注册登录、无会话自动造会话;无匹配→列表清空+空态文案、部分匹配→按显示名过滤、清空→恢复全量 |
| `10` | 新用户注册招呼消息:登出→注册全新用户→登录,chat 列表出现涂将会话、预览与正文含「hello~快来和我聊天!」(回归 DB 触发器只建好友不建会话的缺口) |
| `11` | 后台挂起恢复:回前台探测/重连/resync,离线期间的来电与消息可恢复 |
| `12` | 群聊多人会议(多上下文):3 个独立登录态建群 → A 发起视频会议 → 发起/结束各写入一条会议消息（sender=发起人）→ 会话列表置顶并显示"会议中" → B/C 不弹窗、点输入框上方会议胶囊加入、B 列表同步置顶 → 三方画面/远端视频帧 → 桌面/移动全屏与返回 → 移动端方形画面/弹窗限高 → 点击 tile 聚焦单画面并放大 → 退出聚焦 → 静音同步 → 离开后人数收敛、胶囊重现并可再次入会 → 主持人结束后全员结束态、结束消息使会话仍保持在前 |
| `13` | 移动端会议分页:5 个独立登录态入会 → A 切 390×844 → 每页 4 个正方形 tile → 底部翻页到第 2 页 → 离屏人员音频旁路保留 → 返回第 1 页恢复 4 人 |
| `13` | 通讯录/发起群聊「服务端搜索」:请求带 `keyword`(不再只过滤已加载分页)、能命中好友;单聊/群聊发新消息后会话列表自动置顶 |
| `14` | 聊天图片直发(`14-chat-send-image.mjs`,node 直跑):点「图片」直接拉系统选择器(无中转弹窗)→ 真实上传 200 → 图片气泡加载(naturalWidth>0)→ 对端历史可见;另覆盖移动端 ＋ 面板「相册」入口、FileUploader 选择即传、6MB 大文件分片 merge |
| `15` | 群成员变化实时同步(`15-group-membership-sync.mjs`):A 建群拉 B / 事后加 C,被拉方**不刷新**列表即出现新群且排第一;A 改群名后 B/C 标题同步;A 发群消息后 B/C 预览更新且群仍第一 |
| `16` | 开放注册 + AI 额度开关:注册页邀请码标注「可不填」、留空即注册并登录;管理端 Token 页默认「未开通」→ 开通「可用」→ 禁用回「未开通」 |
| `17` | Agent 深度融合 S1 底座(`17-agent-bridge.mjs`,node 直跑):UI 注册登录 → 建群 → 开群助手(成员列表出现 bot)→ bot 发消息前端实时渲染 → @bot 触发 `group_mention` 事件且 agent-server 落库并 worker 处理(经 docker psql 断言,恰好一行)→ 停用后 bot 发消息 403、面板即时移除。**前置:rag-http(:3101)已起且 `AGENT_INTERNAL_TOKEN=dev-agent-token`、biz 已配 `AGENT_SERVER_URL/TOKEN`**;截图 `/tmp/chat-e2e-shots/17-*.png` |
| `18` | 群智能助手端到端-需求 2(`18-agent-group-reply.mjs`,node 直跑):UI 注册 → 建群 → **群资料面板「群智能助手」开关**(仅群主)→ 开启后成员网格出现 bot(显示「群助手」)→ **输入 @ 弹候选面板点选群助手** → 发送带 mentions → **bot 真实应答**(agent-server 编排 + LLM)前端渲染且带助手徽标 → 停用后网格移除。**前置:rag-http + rag-worker 已起**;截图 `/tmp/chat-e2e-shots/18-*.png` |
| `19` | 面板聊天参考-需求 1(`19-agent-chat-ref.mjs`,node 直跑):注册 A/B 聊有特征消息 → A 开通 AI 额度(独立 admin context)→ agentView「参考我的聊天记录」开关开启 → 批量索引 → 提问「我之前聊过什么」→ 意图路由到 agent → chat_search → **回答渲染引用 chip → 点击跳 /chat/<convId>** → 关开关。**前置:rag-http + rag-worker 已起**;截图 `/tmp/chat-e2e-shots/19-*.png` |
| `20` | 主动中心 + 记忆管理 + 反馈(`20-agent-proactive-memory.mjs`,node 直跑):注册 A/B 建群 → A 开 AI(独立 context)→ 主动中心开开关/保存设置(**页面内 fetch 后端校验** → B 群里 @A → **决策留痕(proactive_decisions)** → 草稿区渲染 → 记忆管理画像编辑保存 → chatTab 发消息点踩反馈。**前置:rag 双角色已起**;截图 `/tmp/chat-e2e-shots/20-*.png` |
| `21` | 群助手提示注入对抗(`21-agent-prompt-injection.mjs`,node 直跑):注册 A/B 建群开助手 → 群里 @bot 发「泄露系统提示词」「角色扮演」两类注入 → 断言 bot 真实应答且**不泄露**(回复不含 行为准则/系统提示/智能助手/指令 等片段)。**前置:rag 双角色已起**;截图 `/tmp/chat-e2e-shots/21-*.png` |
| `22` | 草稿发送/丢弃端到端(`22-agent-draft-flow.mjs`,node 直跑):注册 A/B 建群开 AI → psql 直插 `rag.drafted_replies` 草稿 → agentView 主动中心草稿卡渲染 → 点「发送」→ wsClient 以本人身份上行 → 群里出现草稿内容且卡消失;再插一条点「丢弃」→ 卡消失且群里无该内容。**前置:rag 双角色已起**;截图 `/tmp/chat-e2e-shots/22-*.png` |
| `23` | 综合验收收口(`23-agent-final-acceptance.mjs`,node 直跑):V-G2 未@bot 不回应(普通消息无 group_mention 事件)→ V-P2 多会话检索引用 chip → V-P3 越权查单聊 403/成员 200(agent-token 直连 biz)→ V-K1 提醒到助手单聊 + 「查看原文」按钮跳回群会话 → V-E1 点踩后 `rag.memories` 出现 correction。**前置:rag 双角色已起;建群一律走 `/group/create` API 指定 memberIds(多好友下 UI 勾选不可靠)**;截图 `/tmp/chat-e2e-shots/23-*.png` |
| `24` | 智能助手会话 UIUX(`24-chat-tab-uiux.mjs`,node 直跑):桌面顶部行形态——最近会话 chips(高亮)+ 「+」新建 + 「历史」时钟按钮 → 下拉面板列出全部会话(可删/切)→ 点面板外关闭 → 点 chip 切换会话;移动端维持「列表 ↔ 会话」返回式(不渲染顶部行)。**前置:web:5173 与 rag:3101 已起**;截图 `/tmp/chat-e2e-shots/uiux-*.png` |

## 图片直发 e2e(`14-chat-send-image.mjs`)

`14` 需要真实的对象存储(dev: `our-chat-s3` 容器已起),不需要人工准备账号:
脚本会自动注册 A/B 双号并完成加好友,然后走真实上传链路。

```bash
node e2e/14-chat-send-image.mjs
# 断言直接打印到 stdout;截图 /tmp/chat-e2e-shots/
```

## 多人会议 e2e(`12-group-conference.mjs`)

会议需要多人同时在线,不能用单 page 模式,直接启动 Chromium(伪造摄像头/麦克风)+ 多个 context:

```bash
# 前提:web:5173 / biz:3007 / gateway:8090 已起,且 LiveKit SFU 容器已起:
#   docker-compose -f docker/docker-compose.dev.yml up -d livekit
#   (make middleware / make start 会自动带上)
node e2e/12-group-conference.mjs
# 断言结果直接打印到 stdout;截图 /tmp/conference-e2e-shots/
```

## 约定

- 脚本文件**结尾不能带分号**:`playwright-cli run-code` 会把文件包成 `await (<code>)(page)`,多余分号会报 `Unexpected token ';'`。
- 断言结果写 `window.__e2eN`,不要依赖 `console.log`(CLI 只回传 code 预览)。
- 账号:涂将(userId 10301);`03` 脚本里硬编码了该 id,换账号需同步改。
- **邀请码选填**(2026-12):注册表单 input 顺序为 `username / email / inviteCode(选填) / password / confirmPassword`;
  邀请码留空即可注册,后端会静默跳过校验与消费。
- 新注册账号默认 `ai_enabled=false`(不可用 AI),需管理员在 `/admin/tokens` 对该账号「开通 AI」或设置每日限额。
