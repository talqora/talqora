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
| `17` | 用户自建 Agent 端到端(`17-user-agent.mjs`,node 直跑,40 项):UI 注册 A/B → API 建群(指定 memberIds)→ `/agent` 面板 UI 创建 Agent(卡片式布局、COS 默认头像、选图裁剪上传 COS 切换预览)→ 点击「管理知识库」进入独立知识页 → 文本知识新增/抽屉编辑/历史快照/文档上传 ready/解析结果入历史/返回保持选中 → 群资料面板「邀请 Agent」→ 群成员网格展示上传头像 → 群内 @Agent 提问文本/文档知识收到真实回复 → 结构化 @ 高亮(刷新后仍保留)、手动输入 `@文本` 不高亮且不触发、@ 真人仍高亮 → 普通消息/@真人/提示注入不泄露 → 停用/启用、移出 Agent、删除知识与 Agent 均走项目统一确认弹窗(非原生 confirm)。**前置:rag-http(:3101)+ rag-worker 已起且 biz/agent-server 新 Agent 接口就绪**;截图 `/tmp/chat-e2e-shots/17-*.png` |
| `18` | Agent 复杂场景与效果验收(`18-agent-quality.mjs`,node 直跑,25 项):跨用户权限边界(读他人 Agent 404、邀请他人 Agent 403)、多 Agent 同群知识隔离、单条消息同时 @ 两个 Agent 且两个提及均高亮、12 条文本 + 长文档检索效果、未知问题不编造、多轮追问、群消息/恶意知识文档提示注入、自定义英文+固定开头要求遵循、同一 Agent+群连发 4 次 @ 限流(仅 3 次应答)、回复延迟记录、删除后 404 收尾。**前置同 17**;截图 `/tmp/chat-e2e-shots/18-*.png` |
| `19` | 管理后台 Agent 评测平台(`19-agent-eval.mjs`,node 直跑):管理员登录 `/admin/evals` → 内置 30 例评测集与用例抽屉 → 点击「开始评测」→ 后台异步执行并自动轮询 completed → 量化卡片(综合得分/严格通过率/检索/裁判四维/安全/延迟/token)与 6 类分类表现 → 历史运行表 → 运行详情抽屉逐题证据(回答/规则/裁判/检索上下文)。**前置:web:5173 + biz:3007 + gateway:8090 + rag-http:3101 + rag-worker 已起,且 biz 已加载评测代理路由**;截图 `/tmp/chat-e2e-shots/19-*.png` |
| `20` | 用户详情页与统一头像(`20-user-profile.mjs`,node 直跑,19 项):A/B 好友 + C 陌生人建群；私聊点好友头像 → `/profile/:id` 好友详情 → 备注编辑 → 发消息进单聊标题同步备注；群聊点陌生人头像 → 非好友/来源群聊 → 添加到通讯录 → 等待验证；C 群聊点 A 头像 → 新朋友通过验证 → 双方实时切好友；本人头像进入本人页并返回；通讯录右侧与左侧栏本人头像复用统一详情面板。**前置:web:5173 + biz:3007 + gateway:8090 已起**;截图 `/tmp/chat-e2e-shots/20-*.png` |
| `21` | 知识库二级面板 + 知识库对话 + Agent 授权 + 桌面/移动端适配(`21-knowledge-base.mjs`,node 直跑,23 项):UI 注册新用户 → 主导航点「知识库」→ 新建知识库 A → 文本知识新增 ready → 上传文档经 COS+worker ready → 变更历史 → 再建知识库 B → 对话子 tab 默认范围=全部自有知识库,在 A 中提问 B 事实可命中 B 并展示引用 → 切当前知识库模式引用仅 A → /agent 面板新建 Agent(确认无文件上传入口,仅知识库授权卡片)只授权 A → 回对话页切指定 Agent 模式:问 B 事实不引用/不泄露 B,问 A 事实可命中 A;桌面端无横向溢出,390x844 移动端无横向溢出、底部导航固定、子 tab 全部可见、对话输入框常驻底栏上方、编辑抽屉不超出视口、Agent 授权卡片可见。**前置:web:5173 + biz:3007 + gateway:8090 + rag-http:3101 + rag-worker 已起;旧 `17/18` 的知识管理子页面流程已由 `21` 取代**;截图 `/tmp/kb-e2e-shots/21-*.png` |
| `22` | 后端专家 Agent 群聊端到端实验(`22-backend-expert-group-experiment.mjs`,node 直跑,环境变量 `EXPERIMENT_OUT_DIR`/`EXPERIMENT_DATASET_DIR`):4 个真实用户 UI 注册建群 → 主用户 `/knowledge` UI 分批上传 155 篇中文官方文档(`backend-expert-zh-docs-v1`)→ 155/155 ready → `/agent` UI 创建 Agent 并仅授权主库(另建未授权机密库)→ 群资料邀请 Agent → 13 条噪声/手输@文本/@真人 0 误触发 → 16 grounding + 2 多轮 + 2 unknown + 1 越权 + 2 注入 + 2 指令遵循结构化 @ 实测 → 60s 内 4 连 @ 限流(仅 3 回复)+ 窗口后恢复探针;输出 `experiment-run.json` 与截图到 `$EXPERIMENT_OUT_DIR`。**前置同 17**;评测记录见 `agent-server/apps/rag-server/docs/评测/评测记录/261217群聊端到端实测/` |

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
