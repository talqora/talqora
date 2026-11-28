// E2E 第十段:新注册用户默认收到官方账号「涂将」的招呼消息
async page => {
  const R = []
  const ok = (n, c) => R.push((c ? 'PASS ' : 'FAIL ') + n)
  try {
    // 确保登出
    await page.goto('https://localhost:5173/auth')
    await page.waitForTimeout(1500)
    await page.evaluate(async () => {
      const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || ''
      try { await fetch('/api/logout', { method: 'POST', headers: { 'X-CSRF-Token': csrf } }) } catch (e) {}
    })
    await page.goto('https://localhost:5173/auth')
    await page.waitForTimeout(1500)

    // 注册强制邀请码:管理员经 API 生成一枚(dev 凭据,见 docker/.env.debug)
    const invite = await page.evaluate(async () => {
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
    ok('预生成邀请码', !!invite)

    // 注册全新用户
    const u = 'greet' + Date.now().toString(36)
    const pwd = 'Aa123456'
    await page.getByText(/注册一个|Create one/).first().click()
    await page.waitForTimeout(600)
    const ins = page.locator('input:not([type=checkbox])')
    await ins.nth(0).fill(u)
    await ins.nth(1).fill(u + '@e2e.test')
    await ins.nth(2).fill(invite)
    await ins.nth(3).fill(pwd)
    await ins.nth(4).fill(pwd)
    await page.getByText(/我已阅读并同意|I have read and agree/).first().click()
    await page.locator('button[type=submit]').first().click()
    await page.waitForTimeout(3500)
    // 登录
    const lin = page.locator('input:not([type=checkbox])')
    if ((await lin.count()) >= 2) {
      await lin.nth(0).fill(u)
      await lin.nth(1).fill(pwd)
      await page.locator('button[type=submit]').first().click()
      await page.waitForTimeout(3500)
    }
    ok('新用户注册 + 登录成功', !page.url().includes('/auth'))

    // chat 列表:应出现涂将会话
    await page.goto('https://localhost:5173/chat')
    await page.waitForTimeout(2500)
    const convCount = await page.locator('[class*=display_item]').count()
    ok('chat 列表出现会话(≥1)', convCount >= 1)
    const firstText = await page.locator('[class*=display_item]').first().innerText().catch(() => '')
    ok('会话对方是涂将', firstText.includes('涂将') || firstText.includes('Tu Jiang'))
    ok('列表预览含招呼消息', firstText.includes('hello~快来和我聊天!'))

    // 打开会话:消息正文
    await page.locator('[class*=display_item]').first().click()
    await page.waitForTimeout(2000)
    const body = await page.evaluate(() => document.body.innerText)
    ok('会话内可见招呼消息正文', body.includes('hello~快来和我聊天!'))

    await page.evaluate((r) => { window.__e2e10 = r.join('\n') }, R)
  } catch (e) {
    R.push('EXCEPTION ' + (e && e.message ? e.message : e))
    await page.evaluate((r) => { window.__e2e10 = r.join('\n') }, R)
  }
}
