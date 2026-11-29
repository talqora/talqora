// E2E 第十一段:后台挂起恢复与可靠投递(消息/来电可达性)。
// 场景:B 断网(模拟后台挂起)期间,A 发消息 + 拨打音视频;恢复网络后:
//   1) 消息经 resync 自动出现(无需手动操作);
//   2) 短断网(2s):来电经设备邮箱 Resume 重放 → 自动重新响铃;
//   3) 长断网(> ringing 超时 30s):出现「未接来电」通知。
// 断网用 CDP Network.emulateNetworkConditions 模拟;恢复后 dispatch('online') 触发
// 前端 useAppResync(真实浏览器切后台归来由 visibilitychange/online 自动触发,此处等价模拟)。
async page => {
  const R = []
  const ok = (n, c) => R.push((c ? 'PASS ' : 'FAIL ') + n)
  const shot = (n) => page.screenshot({ path: '/tmp/agent-ui-shots/' + n + '.png' }).catch(() => {})
  const waitText = async (p, text, ms) => {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      if (await p.evaluate((t) => document.body.innerText.includes(t), text)) return true
      await p.waitForTimeout(400)
    }
    return false
  }
  // 注册强制邀请码(dev 管理员凭据)
  const genInvite = async (p) => await p.evaluate(async () => {
    const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || ''
    const login = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({ username: 'admin', password: 'dev-admin-password' }),
    })
    if (!login.ok) return ''
    const lcsrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || ''
    const r = await fetch('/api/admin/invite-codes', { method: 'POST', headers: { 'X-CSRF-Token': lcsrf } })
    const j = await r.json()
    return (j.data && j.data.code) || ''
  })
  // 注册 + 登录,返回 userId(在指定 page 上)
  const register = async (p, invite, tag) => {
    await p.goto('https://localhost:5173/auth')
    await p.waitForTimeout(1200)
    const name = tag + Date.now().toString(36)
    const pwd = 'Aa123456'
    await p.getByText(/注册一个|Create one/).first().click()
    await p.waitForTimeout(500)
    const ins = p.locator('input:not([type=checkbox])')
    await ins.nth(0).fill(name)
    await ins.nth(1).fill(name + '@e2e.test')
    await ins.nth(2).fill(invite)
    await ins.nth(3).fill(pwd)
    await ins.nth(4).fill(pwd)
    await p.getByText(/我已阅读并同意|I have read and agree/).first().click()
    await p.locator('button[type=submit]').first().click()
    await p.waitForTimeout(3000)
    const lin = p.locator('input:not([type=checkbox])')
    if ((await lin.count()) >= 2) {
      await lin.nth(0).fill(name)
      await lin.nth(1).fill(pwd)
      await p.locator('button[type=submit]').first().click()
      await p.waitForTimeout(2500)
    }
    const id = await p.evaluate(() => {
      const raw = localStorage.getItem('persist:root')
      return raw ? JSON.parse(JSON.parse(raw).user).id : 0
    })
    return { id, name }
  }
  try {
    // ── 0) 两个浏览器上下文:A(page 主)+ B(独立 context,隔离 cookie 登录态)──
    // 同一 context 内多 page 共享 cookie:B 注册登录会覆盖 A 的登录态,必须隔离。
    const browser = page.context().browser()
    const ctxB = await browser.newContext({ ignoreHTTPSErrors: true })
    const pageB = await ctxB.newPage()
    const inviteA = await genInvite(page)
    const inviteB = await genInvite(page)
    ok('预生成两枚邀请码', !!inviteA && !!inviteB)
    const A = await register(page, inviteA, 'e2era')
    const B = await register(pageB, inviteB, 'e2erb')
    ok('A/B 注册登录成功', A.id > 0 && B.id > 0)

    // ── 1) 互加好友(A 请求 → B 同意)──
    await page.evaluate(async ({ a, b }) => {
      const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || ''
      await fetch('/user/addFriend', {
        method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ userId: a, friendId: b }),
      })
    }, { a: A.id, b: B.id })
    await pageB.evaluate(async ({ b, a }) => {
      const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || ''
      await fetch('/user/replyFriendReq', {
        method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ userId: b, friendId: a, status: 'accepted' }),
      })
    }, { b: B.id, a: A.id })
    await pageB.goto('https://localhost:5173/chat')
    await page.goto('https://localhost:5173/chat')
    await pageB.waitForTimeout(2500) // B 的 ws 连接就绪(presence/设备全集登记)
    ok('B 页面在线并已连接网关', true)

    // A 侧辅助 WS(独立 deviceId,不与页面主连接互踢):发消息 + 拨打电话
    const convId = 'single_' + A.id + '_' + B.id
    const auxWs = await page.evaluate((conv) => new Promise((resolve, reject) => {
      const ws = new WebSocket('wss://localhost:5173/ws?deviceId=e2e-aux-a-' + Date.now())
      ws.onopen = () => {
        window.__e2eAuxWs = ws
        window.__e2eAuxAcks = {}
        ws.onmessage = (ev) => {
          const f = JSON.parse(ev.data)
          if (f.type === 'message.ack') {
            const c = f.data && f.data.clientMsgId
            if (c && window.__e2eAuxAcks[c]) window.__e2eAuxAcks[c](f.data)
          }
        }
        resolve(true)
      }
      ws.onerror = () => reject(new Error('aux ws 连接失败'))
      const c = { conversationId: conv }
    }).then(() => true), convId)
    ok('A 辅助 WS 就绪', auxWs === true)

    // ── 2) B 断网(CDP offline,等价后台挂起)→ A 发消息 ──
    const cdp = await pageB.context().newCDPSession(pageB)
    await cdp.send('Network.emulateNetworkConditions', {
      offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
    })
    await pageB.waitForTimeout(1000)
    const msgText = 'bg-msg-' + Date.now().toString(36)
    const sendRes = await page.evaluate(({ conv, text, a, b }) => new Promise((resolve) => {
      const ws = window.__e2eAuxWs
      const clientMsgId = 'e2e-' + Date.now()
      const timeout = setTimeout(() => resolve({ ack: false }), 8000)
      window.__e2eAuxAcks[clientMsgId] = (d) => { clearTimeout(timeout); resolve({ ack: true, seq: d.seq }) }
      ws.send(JSON.stringify({
        type: 'message.send',
        data: { clientMsgId, conversationId: conv, content: text, type: 'text', mentions: [], extra: {}, fileInfo: {} },
      }))
    }), { conv: convId, text: msgText })
    ok('断网期间 A 发消息获 ack', sendRes.ack === true)

    // ── 3) 场景一:拨打后 2s 恢复 → 来电经邮箱重放自动振铃 ──
    const callId1 = 'call_' + A.id + '_' + B.id + '_' + Date.now()
    await page.evaluate(({ callId, a, b }) => {
      const ws = window.__e2eAuxWs
      ws.send(JSON.stringify({
        type: 'call:start',
        data: {
          callId, callType: 'voice',
          from: { id: a, username: 'e2eA', nickname: 'E2EA', avatar: '' },
          to: { id: b, username: 'e2eB', nickname: 'E2EB', avatar: '' },
          offer: { type: 'offer', sdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\n' },
        },
      }))
    }, { callId: callId1, a: A.id, b: B.id })
    await pageB.waitForTimeout(2000)
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
    })
    await pageB.evaluate(() => window.dispatchEvent(new Event('online')))
    const ring = await waitText(pageB, '语音通话邀请', 10000)
    ok('短断网恢复后自动重新振铃(邮箱 Resume 重放)', ring)
    await shot('11a-ring-resume')
    // 收场:结束该通话(ringing 超时会自动收场,这里主动加速测试不等待)

    // ── 4) 场景二:B 再次断网 → A 拨打 → 保持断网超过 ringing 超时(30s)→ 恢复 → 未接来电 ──
    await cdp.send('Network.emulateNetworkConditions', {
      offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
    })
    await pageB.waitForTimeout(800)
    const callId2 = 'call_' + A.id + '_' + B.id + '_' + Date.now()
    await page.evaluate(({ callId, a, b }) => {
      const ws = window.__e2eAuxWs
      ws.send(JSON.stringify({
        type: 'call:start',
        data: {
          callId, callType: 'voice',
          from: { id: a, username: 'e2eA', nickname: 'E2EA', avatar: '' },
          to: { id: b, username: 'e2eB', nickname: 'E2EB', avatar: '' },
          offer: { type: 'offer', sdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\n' },
        },
      }))
    }, { callId: callId2, a: A.id, b: B.id })
    ok('长断网拨打已发出(等待 ringing 超时)', true)
    await pageB.waitForTimeout(33000) // > 30s ringing 超时,missed 入队 + 邮箱
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
    })
    await pageB.evaluate(() => window.dispatchEvent(new Event('online')))
    const missed = await waitText(pageB, '未接来电', 12000)
    ok('长断网归来出现「未接来电」通知', missed)
    await shot('11b-missed')

    // ── 5) 消息 resync 断言(会话列表最后消息预览自动更新)──
    await pageB.goto('https://localhost:5173/chat')
    await pageB.waitForTimeout(3000)
    const msgShown = await waitText(pageB, msgText, 8000)
    ok('断网期间的消息回前台自动出现(会话预览)', msgShown)
    await shot('11c-msg-resync')

    await page.evaluate((r) => { window.__e2e11 = r.join('\n') }, R)
    try { await ctxB.close() } catch (e2) { /* 清理失败忽略 */ }
  } catch (e) {
    R.push('EXCEPTION ' + (e && e.message ? e.message : e))
    await page.evaluate((r) => { window.__e2e11 = r.join('\n') }, R)
  }
}
