// E2E 第九段:会话列表搜索框(chatView)
//   1) 输入无匹配关键词 → 列表清空 + 「没有找到相关结果」空态
//   2) 输入部分匹配关键词 → 列表按显示名过滤
//   3) 清空关键词 → 列表恢复全量
async page => {
  const R = []
  const ok = (n, c) => R.push((c ? 'PASS ' : 'FAIL ') + n)
  const count = () => page.locator('[class*=display_item]').count()
  const fillSearch = async (text) => {
    const input = page.locator('[class*=container] input').first()
    await input.fill(text)
    await page.waitForTimeout(600)
  }
  try {
    await page.goto('https://localhost:5173/chat')
    await page.waitForTimeout(2000)
    // 未登录则注册随机用户并登录(搜索是纯本地功能,不依赖好友数据)
    if (page.url().includes('/auth')) {
      const u = 'e2es' + Date.now().toString(36)
      const pwd = 'Aa123456'
      await page.getByText(/注册一个|Create one/).first().click()
      await page.waitForTimeout(600)
      const ins = page.locator('input:not([type=checkbox])')
      await ins.nth(0).fill(u)
      await ins.nth(1).fill(u + '@e2e.test')
      await ins.nth(2).fill(pwd)
      await ins.nth(3).fill(pwd)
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
      ok('注册 + 登录成功', !page.url().includes('/auth'))
    }
    await page.waitForSelector('[class*=display_item]', { timeout: 6000 }).catch(() => {})
    // 新用户没有会话 → 用修复后的 updateConversationTime(number 形态)造一条与涂将(10301)的会话
    if ((await count()) === 0) {
      const made = await page.evaluate(async () => {
        const raw = localStorage.getItem('persist:root')
        const uid = raw ? JSON.parse(JSON.parse(raw).user).id : 0
        const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || ''
        const conv = 'single_' + Math.min(uid, 10301) + '_' + Math.max(uid, 10301)
        const r = await fetch('/user/updateConversationTime', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
          body: JSON.stringify({ conversationId: conv, userId: uid }),
        })
        return r.status
      })
      ok('无会话时自动造会话(updateConversationTime ' + made + ')', made === 200)
      await page.reload()
      await page.waitForTimeout(2000)
    }
    const before = await count()
    ok('会话列表有会话可测(≥1)', before >= 1)

    // 无匹配:清空 + 空态
    await fillSearch('zzz_should_match_nothing')
    const afterNone = await count()
    const hasEmpty = (await page.getByText(/没有找到相关结果|No results/).count()) > 0
    ok('无匹配关键词列表清空', afterNone === 0)
    ok('无匹配时显示空态文案', hasEmpty)

    // 部分匹配:取第一个会话标题的一个片段做过滤词
    await fillSearch('')
    await page.waitForTimeout(300)
    const firstTitle = await page.evaluate(() => {
      const el = document.querySelector('[class*=display_item] [class*=title]')
      return el ? el.textContent.trim() : ''
    })
    const frag = firstTitle.slice(0, 2)
    if (frag) {
      await fillSearch(frag)
      const afterPartial = await count()
      ok(`部分匹配「${frag}」列表被过滤(≤${before})`, afterPartial >= 1 && afterPartial <= before)
    }

    // 清空恢复
    await fillSearch('')
    const afterClear = await count()
    ok('清空关键词列表恢复全量', afterClear === before)

    await page.evaluate((r) => { window.__e2e9 = r.join('\n') }, R)
  } catch (e) {
    R.push('EXCEPTION ' + (e && e.message ? e.message : e))
    await page.evaluate((r) => { window.__e2e9 = r.join('\n') }, R)
  }
}
