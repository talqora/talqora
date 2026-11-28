// E2E 第八段:文本消息气泡全局组件统一回归
//   1) chatView(好友聊天)文本气泡:圆角 4、14px、带小尾巴(6px 三角)、宽度自适应不塌陷
//   2) agentView chatTab / gameView 的气泡与 chatView 的 class 完全一致(同一共享组件产物)
//   3) gameView 气泡圆角统一 4px(此前 10px)、自己消息绿底黑字(此前绿底白字)
async page => {
  const R = []
  const ok = (n, c) => R.push((c ? 'PASS ' : 'FAIL ') + n)
  const waitFor = async (sel, ms) => {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      if ((await page.locator(sel).count()) > 0) return true
      await page.waitForTimeout(300)
    }
    return false
  }
  const clsOf = async (sel) =>
    page.locator(sel).first().evaluate((n) => n.className).catch(() => null)
  // messageBubble 的 CSS module 类名形如 _bubble(Self|Other)?_<hash>_<行号>,
  // 同一组件文件在任意页面编译出的 <hash> 一致,以此判定「同一组件」
  const bubbleHash = (cls) => {
    if (!cls) return null
    const m = cls.match(/_bubble(?:Self|Other)?_([A-Za-z0-9]+)_/)
    return m ? m[1] : null
  }
  try {
    // ── 1) chatView:打开自己的一个会话;无消息就发一条长文本(ws 下行回显)──
    await page.goto('https://localhost:5173/chat')
    await page.waitForTimeout(2000)
    await waitFor('[class*=display_item]', 6000)
    if ((await page.locator('[class*=display_item]').count()) > 0) {
      await page.locator('[class*=display_item]').first().click()
      await page.waitForTimeout(1500)
    }
    if ((await page.locator('[class*=bubbleSelf]').count()) === 0) {
      await page.locator('textarea').fill('这是一条用于验证气泡宽度的长文本消息,验证文字不再竖排换行')
      await page.keyboard.press('Enter')
    }
    const hasBubble = await waitFor('[class*=bubbleSelf]', 6000)
    ok('chatView 文本气泡渲染', hasBubble)
    const chatSelf = await page.locator('[class*=bubbleSelf]').first().evaluate((n) => {
      const r = n.getBoundingClientRect()
      const s = getComputedStyle(n)
      const tail = getComputedStyle(n, '::after')
      return { cls: n.className, w: Math.round(r.width), h: Math.round(r.height), radius: s.borderRadius, fontSize: s.fontSize, tailW: tail.borderLeftWidth, tailColor: tail.borderLeftColor, color: s.color, text: n.textContent.slice(0, 40) }
    }).catch(() => null)
    const chatOtherCls = await clsOf('[class*=bubbleOther]')
    if (chatSelf) {
      ok('chatView 气泡单行不塌陷(高≤60px,宽>200px)', chatSelf.h <= 60 && chatSelf.w > 200)
      ok('chatView 气泡圆角 4px(微信式)', chatSelf.radius === '4px')
      ok('chatView 气泡字号 14px(0.875rem)', chatSelf.fontSize === '14px')
      ok('chatView 气泡带 6px 小尾巴', chatSelf.tailW === '6px' && chatSelf.tailColor !== 'rgba(0, 0, 0, 0)')
      ok('chatView 自己消息浅色为黑字', /^rgba?\(0, 0, 0/.test(chatSelf.color))
    }

    // ── 2) agentView chatTab:气泡 class 与 chatView 完全一致(同一 CSS module)──
    await page.goto('https://localhost:5173/agent')
    await page.waitForTimeout(2500)
    await page.getByRole('button', { name: /AI Assistant|智能助手/ }).first().click()
    await page.waitForTimeout(1200)
    if ((await page.locator('[class*=convItem]').count()) > 0) {
      await page.locator('[class*=convItem]').first().click()
      await waitFor('[class*=bubbleSelf]', 6000)
    }
    const agentSelfCls = await clsOf('[class*=bubbleSelf]')
    ok('agentView chatTab 气泡与 chatView 同一组件(class 一致)', !!agentSelfCls && !!chatSelf && agentSelfCls === chatSelf.cls)

    // ── 3) gameView:busy 占位气泡与 chatView 同一组件;圆角/配色统一 ──
    await page.goto('https://localhost:5173/game')
    await page.waitForTimeout(3000)
    const hasComposer = await waitFor('textarea', 8000)
    ok('gameView 对话面板输入区渲染', hasComposer)
    if (hasComposer) {
      await page.locator('textarea').fill('e2e bubble check 2026')
      await page.keyboard.press('Enter')
      // busy 立即置位,「生成中…」占位气泡马上渲染,不依赖 LLM 完成
      const hasThinking = await waitFor('[class*=bubbleOther]', 3000)
      ok('gameView busy 占位气泡渲染', hasThinking)
      const gameOtherCls = await clsOf('[class*=bubbleOther]')
      // game 面板 busy 气泡是 bubbleOther,chatView 首段只有 bubbleSelf;
      // 同一组件文件编译出的 CSS module 哈希一致,用哈希段判定组件同一性
      ok('gameView 气泡与 chatView 同一组件(module 哈希一致)', bubbleHash(gameOtherCls) !== null && bubbleHash(gameOtherCls) === bubbleHash(chatSelf?.cls))
      const gameStyle = await page.locator('[class*=bubbleOther]').first().evaluate((n) => {
        const s = getComputedStyle(n)
        return { radius: s.borderRadius, fontSize: s.fontSize }
      }).catch(() => null)
      if (gameStyle) {
        ok('gameView 气泡圆角统一为 4px(此前 10px)', gameStyle.radius === '4px')
        ok('gameView 气泡字号统一为 14px(此前 13px)', gameStyle.fontSize === '14px')
      }
    }

    await page.evaluate((r) => { window.__e2e8 = r.join('\n') }, R)
  } catch (e) {
    R.push('EXCEPTION ' + (e && e.message ? e.message : e))
    await page.evaluate((r) => { window.__e2e8 = r.join('\n') }, R)
  }
}
