// E2E 第七段:好友列表「发消息」链路回归(biz Go 移植后 JSON number userId 被
// string 绑定吞错导致 403 的回归)。
//   1) addFriend / replyFriendReq / updateConversationTime:number 与 string 形态都 200
//   2) 通讯录点好友 → 点「发消息」:无「拒绝访问」toast,跳进 /chat/single_x_y,消息区渲染
async page => {
  const R = []
  const ok = (n, c) => R.push((c ? 'PASS ' : 'FAIL ') + n)
  const shot = (n) => page.screenshot({ path: '/tmp/agent-ui-shots/' + n + '.png' }).catch(() => {})
  const waitFor = async (sel, ms) => {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      if ((await page.locator(sel).count()) > 0) return true
      await page.waitForTimeout(300)
    }
    return false
  }
  // 注册强制邀请码:用管理员账号经 API 生成(dev 凭据,见 docker/.env.debug)
  const genInvite = async () => {
    return await page.evaluate(async () => {
      const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || ''
      const login = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ username: 'admin', password: 'dev-admin-password' }),
      })
      if (!login.ok) return ''
      const lcsrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || ''
      const r = await fetch('/api/admin/invite-codes', {
        method: 'POST',
        headers: { 'X-CSRF-Token': lcsrf },
      })
      const j = await r.json()
      return (j.data && j.data.code) || ''
    })
  }
  try {
    // 预生成两枚邀请码(A/B 各一;生成会把会话切到管理员,故在注册前一次性生成)
    const inviteA = await genInvite()
    const inviteB = await genInvite()
    ok('预生成两枚邀请码', !!inviteA && !!inviteB)
    // ── 0) 确保登录(A)。未登录则注册一个随机用户并登录 ──
    await page.goto('https://localhost:5173/chat')
    await page.waitForTimeout(2000)
    if (page.url().includes('/auth')) {
      const u = 'e2ea' + Date.now().toString(36)
      const pwd = 'Aa123456'
      await page.getByText(/注册一个|Create one/).first().click()
      await page.waitForTimeout(600)
      const ins = page.locator('input:not([type=checkbox])')
      await ins.nth(0).fill(u)
      await ins.nth(1).fill(u + '@e2e.test')
      await ins.nth(2).fill(inviteA)
      await ins.nth(3).fill(pwd)
      await ins.nth(4).fill(pwd)
      await page.getByText(/我已阅读并同意|I have read and agree/).first().click()
      await page.locator('button[type=submit]').first().click()
      await page.waitForTimeout(3200)
      const lin = page.locator('input:not([type=checkbox])')
      if ((await lin.count()) >= 2) {
        await lin.nth(0).fill(u)
        await lin.nth(1).fill(pwd)
        await page.locator('button[type=submit]').first().click()
        await page.waitForTimeout(3000)
      }
      ok('A 注册 + 登录成功', !page.url().includes('/auth'))
    }
    const meId = await page.evaluate(() => {
      const raw = localStorage.getItem('persist:root')
      return raw ? JSON.parse(JSON.parse(raw).user).id : 0
    })
    ok('拿到当前用户 id(' + meId + ')', meId > 0)

    // ── 1) 注册用户 B(不登录,仅建号)──
    await page.goto('https://localhost:5173/auth')
    await page.waitForTimeout(1500)
    const bName = 'e2eb' + Date.now().toString(36)
    const pwd = 'Aa123456'
    await page.getByText(/注册一个|Create one/).first().click()
    await page.waitForTimeout(600)
    const rins = page.locator('input:not([type=checkbox])')
    await rins.nth(0).fill(bName)
    await rins.nth(1).fill(bName + '@e2e.test')
    await rins.nth(2).fill(inviteB)
    await rins.nth(3).fill(pwd)
    await rins.nth(4).fill(pwd)
    await page.getByText(/我已阅读并同意|I have read and agree/).first().click()
    await page.locator('button[type=submit]').first().click()
    await page.waitForTimeout(3200)

    // ── 2) A 发起好友请求(number 形态,修复验证)──
    const bId = await page.evaluate(async ({ name, me }) => {
      const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || ''
      const r = await fetch(`/user/searchUser?keyword=${name}&userId=${me}`, { headers: { 'X-CSRF-Token': csrf } })
      const j = await r.json()
      // 契约:{ exist, isFriend, friendInfo: { id, username, ... } }(friendApi.ts SearchUserResponse)
      const info = j.data && j.data.exist && j.data.friendInfo ? j.data.friendInfo : null
      return { id: info && info.id ? info.id : 0, status: r.status }
    }, { name: bName, me: meId })
    ok('搜索到用户 B(id=' + bId.id + ')', bId.id > 0)
    const addFriendResp = await page.evaluate(async ({ a, b }) => {
      const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || ''
      const r = await fetch('/user/addFriend', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ userId: a, friendId: b }),
      })
      return { status: r.status, body: (await r.text()).slice(0, 80) }
    }, { a: meId, b: bId.id })
    ok('addFriend(number 形态)返回 200', addFriendResp.status === 200)

    // ── 3) 登出 A → 登录 B → 同意好友请求(number 形态,修复验证)──
    await page.evaluate(async () => {
      const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || ''
      await fetch('/api/logout', { method: 'POST', headers: { 'X-CSRF-Token': csrf } })
    })
    await page.goto('https://localhost:5173/auth')
    await page.waitForTimeout(1500)
    const lin2 = page.locator('input:not([type=checkbox])')
    await lin2.nth(0).fill(bName)
    await lin2.nth(1).fill(pwd)
    await page.locator('button[type=submit]').first().click()
    await page.waitForTimeout(3000)
    ok('B 登录成功', !page.url().includes('/auth'))
    const bIdSelf = await page.evaluate(() => {
      const raw = localStorage.getItem('persist:root')
      return raw ? JSON.parse(JSON.parse(raw).user).id : 0
    })
    const replyResp = await page.evaluate(async ({ b, a }) => {
      const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || ''
      const r = await fetch('/user/replyFriendReq', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ userId: b, friendId: a, status: 'accepted' }),
      })
      return { status: r.status, body: (await r.text()).slice(0, 80) }
    }, { b: bIdSelf, a: meId })
    ok('replyFriendReq(number 形态)返回 200', replyResp.status === 200)

    // ── 4) B 视角:通讯录点好友 A → 点「发消息」──
    await page.goto('https://localhost:5173/directory')
    await page.waitForTimeout(2000)
    const hasRow = await waitFor('[class*=display_item]', 6000)
    ok('通讯录好友行渲染', hasRow)
    // 挂响应监听:记录发消息链路两个请求的状态码
    const codes = { touch: 0, msgs: 0 }
    page.on('response', (r) => {
      if (r.url().includes('/user/updateConversationTime')) codes.touch = r.status()
      if (r.url().includes('/user/messages')) codes.msgs = r.status()
    })
    await page.locator('[class*=display_item]').first().click()
    await page.waitForTimeout(1000)
    const hasModal = await waitFor('[class*=action]', 4000)
    ok('好友资料卡弹出(含发消息按钮)', hasModal)
    await page.getByText('发消息', { exact: true }).first().click()
    await page.waitForTimeout(2000)
    ok('点击发消息后跳进单聊会话', page.url().includes('/chat/single_'))
    ok('updateConversationTime 返回 200(此前 403)', codes.touch === 200)
    ok('messages 接口返回 200', codes.msgs === 200)
    const noForbidden = await page.evaluate(() => !document.body.innerText.includes('拒绝访问'))
    ok('页面无「拒绝访问」toast', noForbidden)
    ok('聊天消息区已渲染', (await page.locator('[class*=chat_body]').count()) > 0)
    await shot('05-friend-send-msg')

    await page.evaluate((r) => { window.__e2e7 = r.join('\n') }, R)
  } catch (e) {
    R.push('EXCEPTION ' + (e && e.message ? e.message : e))
    await page.evaluate((r) => { window.__e2e7 = r.join('\n') }, R)
  }
}
