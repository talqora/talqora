// E2E 第六段:agent 面板 UI 回归
//   1) 文档库 tab 刷新按钮:纯图标、加载态禁用 + 图标旋转
//   2) 消息文字颜色:浅色黑字 / 深色白字
//   3) 选区:文字不换色;对方消息绿色覆盖、自己消息半透明白覆盖(绿底区分)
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
  try {
    // ── 0) 未登录则注册随机用户并登录(our-chat 会话是 agent 一键鉴权的前提)──
    await page.goto('https://localhost:5173/agent')
    await page.waitForTimeout(2500)
    if (page.url().includes('/auth')) {
      const toReg = page.getByText(/注册一个|Create one/).first()
      await toReg.click()
      await page.waitForTimeout(800)
      const u = 'uie2e' + Date.now().toString(36)
      const pwd = 'Aa123456'
      const regInputs = page.locator('input:not([type=checkbox])')
      await regInputs.nth(0).fill(u)
      await regInputs.nth(1).fill(u + '@e2e.test')
      await regInputs.nth(2).fill(pwd)
      await regInputs.nth(3).fill(pwd)
      await page.getByText(/我已阅读并同意|I have read and agree/).first().click()
      await page.waitForTimeout(300)
      await page.locator('button[type=submit]').first().click()
      // 注册成功 1.5s 后自动切回登录表单 → 再点一次登录才真正进 app
      await page.waitForTimeout(3200)
      const loginInputs = page.locator('input:not([type=checkbox])')
      if ((await loginInputs.count()) >= 2) {
        await loginInputs.nth(0).fill(u)
        await loginInputs.nth(1).fill(pwd)
        await page.locator('button[type=submit]').first().click()
        await page.waitForTimeout(3500)
      }
      ok('注册 + 登录成功进入 app', !page.url().includes('/auth'))
      await page.goto('https://localhost:5173/agent')
    }
    await waitFor('[class*=refreshBtn]', 8000)

    // ── 1) 文档库 tab 右上角刷新按钮 ──
    const refreshBtn = page.locator('[class*=refreshBtn]').first()
    ok('刷新按钮存在', (await refreshBtn.count()) > 0)
    ok('刷新按钮为 icon-reload 图标按钮', (await refreshBtn.locator('[class*=icon-reload]').count()) > 0)
    const label = (await refreshBtn.innerText().catch(() => '')).trim()
    ok('刷新按钮为纯图标(无文字标签)', label === '')
    // 延迟 documents 接口,验证加载态(禁用 + 图标旋转)确定性可见。
    // 注意:CORS 预检 OPTIONS 也会命中该 pattern,需立即放行;continue 兜底吞错
    // (同请求被多处处理时 playwright 会抛 "already handled")。
    await page.route('**/api/documents', async (route) => {
      try {
        if (route.request().method() !== 'GET') return route.continue()
        await page.waitForTimeout(1200)
        await route.continue()
      } catch (e) { /* swallow */ }
    })
    await refreshBtn.click()
    await page.waitForTimeout(400)
    ok('点击后按钮进入禁用加载态', await refreshBtn.isDisabled())
    ok('加载态图标带旋转动画类', (await refreshBtn.locator('[class*=spinning]').count()) > 0)
    await shot('01-docs-refresh-loading')
    await page.unroute('**/api/documents')
    await page.waitForTimeout(1800)
    await shot('02-docs-refresh-idle')

    // ── 2) chat tab:确保有会话与消息(发送一条,user 气泡立现,不依赖 LLM 内容)──
    await page.getByRole('button', { name: /AI Assistant|智能助手/ }).first().click()
    await page.waitForTimeout(1200)
    if ((await page.locator('[class*=convItem]').count()) === 0) {
      await page.locator('[class*=newBtn]').first().click()
      await page.waitForTimeout(1500)
    }
    await page.locator('[class*=convItem]').first().click()
    await page.waitForTimeout(1200)
    if ((await page.locator('[class*=bubbleSelf]').count()) === 0) {
      await page.locator('textarea').fill('hello ui check 2026')
      await page.keyboard.press('Enter')
    }
    const hasSelf = await waitFor('[class*=bubbleSelf]', 6000)
    ok('发送后用户消息气泡渲染', hasSelf)

    const colorOf = (sel) =>
      page.locator(sel).first().evaluate((n) => getComputedStyle(n).color).catch(() => null)
    const selBgOf = (sel) =>
      page.locator(sel).first().evaluate((n) => getComputedStyle(n, '::selection').backgroundColor).catch(() => null)
    const cssVar = (name) =>
      page.evaluate((v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim(), name)

    // ── 3) 浅色模式:消息文字为黑 + 自己消息选中为半透明白 ──
    const lightSelf = await colorOf('[class*=bubbleSelf]')
    const lightSelfSel = await selBgOf('[class*=bubbleSelf]')
    const lightOtherToken = await cssVar('--bubble-other-text')
    ok('浅色模式自己消息文字为黑', lightSelf !== null && /^rgba?\(0, 0, 0/.test(lightSelf))
    ok('浅色模式对方消息 token 为黑', /^rgba?\(0, 0, 0/.test(lightOtherToken))
    ok('浅色模式自己消息选中为半透明白', lightSelfSel === 'rgba(255, 255, 255, 0.5)')
    await shot('03-light-chat')

    // ── 4) 深色模式:消息文字为白(运行时切 data-theme,CSS token 即时生效)──
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })
    await page.waitForTimeout(800)
    const darkOtherToken = await cssVar('--bubble-other-text')
    const darkSelfSel = await selBgOf('[class*=bubbleSelf]')
    const darkSelfColor = await colorOf('[class*=bubbleSelf]')
    ok('深色模式对方消息 token 为白', darkOtherToken.toLowerCase() === '#ffffff' || darkOtherToken.startsWith('rgb(255, 255, 255'))
    ok('深色模式自己消息选中为半透明白', darkSelfSel === 'rgba(255, 255, 255, 0.45)')
    ok('深色模式自己消息文字仍为黑(选中不改色)', darkSelfColor !== null && /^rgba?\(0, 0, 0/.test(darkSelfColor))
    await shot('04-dark-chat')

    // ── 5) 选区:文字不换色;对方绿色覆盖、自己消息半透明白覆盖 ──
    const selInfo = await page.evaluate(() => {
      const self = document.querySelector('[class*=bubbleSelf]')
      const other = document.querySelector('[class*=bubbleOther]')
      const pick = (el) => el ? {
        color: getComputedStyle(el, '::selection').color,
        base: getComputedStyle(el).color,
        bg: getComputedStyle(el, '::selection').backgroundColor,
      } : null
      return { self: pick(self), other: pick(other) }
    })
    if (selInfo.self) {
      ok('选中后文字颜色不变(自己消息)', selInfo.self.color === selInfo.self.base)
      ok('自己消息选中覆盖为半透明白', selInfo.self.bg === 'rgba(255, 255, 255, 0.45)')
    } else {
      ok('选区:找到自己消息气泡', false)
    }
    if (selInfo.other) {
      ok('对方消息选中覆盖为绿色(非半透明白)', selInfo.other.bg !== 'rgba(0, 0, 0, 0)' && selInfo.other.bg !== 'transparent' && selInfo.other.bg !== 'rgba(255, 255, 255, 0.45)')
    }
    const selRule = await page.evaluate(() => {
      for (const sheet of Array.from(document.styleSheets)) {
        let rules
        try { rules = sheet.cssRules } catch (e) { continue }
        for (const r of Array.from(rules)) {
          if (r.selectorText && r.selectorText.includes('::selection')) return r.cssText
        }
      }
      return null
    })
    ok('::selection 规则存在', !!selRule)
    ok('::selection 规则不含 color 声明', !!selRule && !/color\s*:/.test(selRule))

    // ── 6) 恢复浅色 ──
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light'
      localStorage.setItem('oc.theme', 'light')
    })
    await page.waitForTimeout(400)

    await page.evaluate((r) => { window.__e2e6 = r.join('\n') }, R)
  } catch (e) {
    R.push('EXCEPTION ' + (e && e.message ? e.message : e))
    await page.evaluate((r) => { window.__e2e6 = r.join('\n') }, R)
  }
}
