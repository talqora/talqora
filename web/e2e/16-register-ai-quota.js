// E2E 第十六段:开放注册 + 新账号默认无 AI 额度
//   1) 注册页邀请码标注「可不填」,留空也能注册成功(后端静默跳过邀请码校验)
//   2) 新账号可正常登录
//   3) 管理员 /admin/tokens 中新账号显示「未开通」;开通后「可用」,禁用后回到「未开通」
async page => {
  const R = []
  const ok = (n, c) => R.push((c ? 'PASS ' : 'FAIL ') + n)
  const shot = (n) => page.screenshot({ path: '/tmp/agent-ui-shots/' + n + '.png' }).catch(() => {})
  try {
    const u = 'aiq' + Date.now().toString(36)
    const pwd = 'Aa123456'

    // ── 1) 注册页:邀请码选填,留空直接注册 ──
    await page.goto('https://localhost:5173/auth')
    await page.waitForTimeout(1500)
    await page.getByText(/注册一个|Create one/).first().click()
    await page.waitForTimeout(800)
    const pageText = await page.evaluate(() => document.body.innerText)
    ok('注册页提示邀请码可不填', /可不填|Optional/.test(pageText))
    const ins = page.locator('input:not([type=checkbox])')
    ok('注册表单 5 个输入框(含选填邀请码)', (await ins.count()) === 5)
    await ins.nth(0).fill(u)
    await ins.nth(1).fill(u + '@e2e.test')
    // 第 3 个是邀请码,留空
    await ins.nth(3).fill(pwd)
    await ins.nth(4).fill(pwd)
    await page.getByText(/我已阅读并同意|I have read and agree/).first().click()
    await page.locator('button[type=submit]').first().click()
    await page.waitForTimeout(2800)
    const body = await page.evaluate(() => document.body.innerText)
    const lin = page.locator('input:not([type=checkbox])')
    const backToLogin = (await lin.count()) >= 2
    ok('邀请码留空也能注册成功', /账号已创建|Account created/i.test(body) || backToLogin)
    await shot('16-register')

    // ── 2) 新账号登录 ──
    if (backToLogin) {
      await lin.nth(0).fill(u)
      await lin.nth(1).fill(pwd)
      await page.locator('button[type=submit]').first().click()
      await page.waitForTimeout(3000)
    }
    ok('新账号可正常登录', !page.url().includes('/auth'))

    // ── 3) 管理端 Token 管理页:默认未开通 AI,可开通/禁用 ──
    await page.goto('https://localhost:5173/admin')
    await page.waitForTimeout(1800)
    const ain = page.locator('input:not([type=checkbox])')
    if ((await ain.count()) >= 2) {
      await ain.nth(0).fill('admin')
      await ain.nth(1).fill('dev-admin-password')
      await page.locator('button[type=submit]').first().click()
      await page.waitForTimeout(2200)
    }
    await page.goto('https://localhost:5173/admin/tokens')
    await page.waitForTimeout(2200)
    const search = page.locator('input[placeholder*="搜索用户"], input[placeholder*="Search user"]')
    await search.first().fill(u)
    await page.waitForTimeout(800)
    const row = page.locator('tbody tr').filter({ hasText: u }).first()
    ok('Token 管理页找到新用户', (await row.count()) > 0)
    ok('新账号默认显示未开通 AI', /未开通|Not granted/.test(await row.innerText()))

    await row.getByText(/开通 AI|Grant AI/).first().click()
    await page.waitForTimeout(1500)
    const rowEnabled = page.locator('tbody tr').filter({ hasText: u }).first()
    ok('开通后显示 AI 可用', /可用|Enabled/.test(await rowEnabled.innerText()))
    await shot('16-ai-enabled')

    await rowEnabled.getByText(/禁用 AI|Disable AI/).first().click()
    await page.waitForTimeout(1500)
    const rowDisabled = page.locator('tbody tr').filter({ hasText: u }).first()
    ok('禁用后回到未开通', /未开通|Not granted/.test(await rowDisabled.innerText()))

    await page.evaluate((r) => { window.__e2e16 = r.join('\n') }, R)
  } catch (e) {
    R.push('EXCEPTION ' + (e && e.message ? e.message : e))
    await page.evaluate((r) => { window.__e2e16 = r.join('\n') }, R)
  }
}
