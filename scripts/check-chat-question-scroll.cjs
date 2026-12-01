// Exercise the real ChatPage with the fixture's local session bridge.
const assert = require('node:assert/strict')
const { chromium } = require('playwright')
let browser
;(async () => {
  browser = await chromium.launch({ headless: true,
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) })
  const app = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const base = process.env.BASE_URL || 'http://127.0.0.1:5184'
  await app.goto(base + '/components/app-shell/input/__tests__/fixtures/ppt-composer.html?scroll=1')
  await app.waitForFunction(() => window.pptFixture)
  await app.evaluate(async () => {
    const { id } = await window.pptFixture.seedSession('PRO', 50)
    window.pptFixture.configure({ id, ppt: false, mode: 'PRO' })
  })
  const messages = app.locator('[data-radix-scroll-area-viewport]').filter({ hasText: 'Message 50' }).last()
  await messages.waitFor()
  // The fixture accepts a question and the first reply in the same commit.
  const send = async text => {
    await app.locator('[contenteditable="true"]').fill(text)
    await app.getByRole('button', { name: '发送消息', exact: true }).click()
    const bubble = app.getByText(text, { exact: true }).last()
    await bubble.waitFor()
    return bubble.locator('xpath=ancestor::*[@data-chat-turn-key][1]')
  }
  const offset = row => row.evaluate(el => el.getBoundingClientRect().top -
    el.closest('[data-radix-scroll-area-viewport]').getBoundingClientRect().top)
  const trackQuestion = (text, { interrupt = false, remeasure = false } = {}) => app.evaluate(({ text, interrupt, remeasure }) => {
    const samples = window.questionOffsets = []
    const times = window.questionFrameTimes = []
    const sample = now => {
      if (window.questionOffsets !== samples) return
      const row = [...document.querySelectorAll('[data-chat-turn-key]')].find(el => el.textContent.includes(text))
      if (row) {
        const viewport = row.closest('[data-radix-scroll-area-viewport]')
        const top = () => row.getBoundingClientRect().top - viewport.getBoundingClientRect().top
        samples.push(top())
        times.push(now)
        if (remeasure && top() > 17 && top() <= 48 && window.remeasuredFrame === undefined) {
          // Move the measured row between frames, as when an earlier turn changes height.
          window.remeasuredFrame = samples.length - 1
          row.closest('[data-index]').style.translate = '0 48px'
          queueMicrotask(() => { window.layoutShift = top() - samples[window.remeasuredFrame] })
        }
        if (interrupt && samples[0] - top() > 12 && top() > 50) {
          viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -90, bubbles: true }))
          viewport.scrollTop -= 90
          window.interruptedOffset = top()
          return
        }
      }
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
  }, { text, interrupt, remeasure })
  await trackQuestion('检查新问题的阅读位置', { remeasure: true })
  const question = await send('检查新问题的阅读位置')
  await app.waitForFunction(() => {
    const last = window.questionOffsets.slice(-3)
    return last.length === 3 && Math.abs(last[0] - 16) < 1 && last.every(y => y === last[0])
  })
  const aligned = await offset(question)
  assert.ok(aligned >= 0 && aligned <= 32, `question should be below the title, got ${aligned}px`)
  const [samples, times] = await app.evaluate(() => [window.questionOffsets, window.questionFrameTimes])
  const remeasured = await app.evaluate(() => window.remeasuredFrame)
  assert.ok(Number.isInteger(remeasured), 'the row was remeasured during the landing')
  assert.ok(Math.abs(await app.evaluate(() => window.layoutShift)) <= 1, 'remeasurement preserves the visible position before paint')
  for (let i = remeasured + 1; i < samples.length; i++) {
    const movement = samples[i - 1] - samples[i]
    assert.ok(movement >= -1 && movement <= 16, `landing jumped ${movement}px after remeasurement`)
  }
  const intermediate = samples.filter(y => y > aligned + 2 && y < samples[0] - 2)
  assert.ok(new Set(intermediate).size >= 3, 'the question moves through multiple frames before settling')
  const start = samples.findIndex(y => y < samples[0] - 1) - 1
  const end = samples.findIndex(y => Math.abs(y - aligned) < 1)
  // At 60 Hz the 360 ms Android curve can round straight from two pixels
  // to zero. Check the duration of the landing across frames instead.
  const nearEnd = samples.findIndex(y => y <= aligned + 10)
  const landingMs = times[end] - times[nearEnd]
  assert.ok(landingMs <= 100, `the last ten pixels should settle promptly, took ${landingMs} ms`)
  const midpoint = (times[start] + times[end]) / 2
  const after = times.findIndex(time => time >= midpoint)
  const before = after - 1
  const fraction = (midpoint - times[before]) / (times[after] - times[before])
  const halfwayOffset = samples[before] + (samples[after] - samples[before]) * fraction
  const halfwayProgress = (samples[0] - halfwayOffset) / (samples[0] - aligned)
  assert.ok(halfwayProgress > 0.7, `the scroll should ease out, traveled ${Math.round(halfwayProgress * 100)}% by halfway`)
  for (const height of [700, 1000]) {
    await app.setViewportSize({ width: 1440, height })
    await app.waitForTimeout(250)
    assert.ok(Math.abs(await offset(question) - aligned) <= 2, 'resizing a short answer keeps the question at the top')
  }
  const reply = messages.getByText('已收到 PPT 需求，可继续补充资料或调整内容。', { exact: true }).last()
  for (const height of [350, 1200, 80]) {
    await reply.evaluate((el, h) => { el.style.minHeight = h + 'px' }, height)
    await app.waitForTimeout(250)
    assert.ok(Math.abs(await offset(question) - aligned) <= 2, 'reply height changes preserve the question position')
  }
  await messages.hover()
  await app.mouse.wheel(0, -300)
  await app.waitForTimeout(250)
  const reading = await offset(question)
  assert.ok(reading > aligned + 50, 'reader can scroll back to earlier turns')
  await reply.evaluate(el => { el.style.minHeight = '720px' })
  await app.waitForTimeout(250)
  assert.ok(Math.abs(await offset(question) - reading) <= 2, 'reply growth preserves manual scrolling')
  await trackQuestion('继续检查第二个问题')
  const nextQuestion = await send('继续检查第二个问题')
  await app.waitForFunction(aligned => Math.abs(window.questionOffsets.at(-1) - aligned) <= 1, aligned)
  assert.ok(Math.abs(await offset(nextQuestion) - aligned) <= 2, 'the next send anchors its own question')
  await reply.evaluate(el => { el.style.minHeight = '2000px' })
  await messages.hover()
  await app.mouse.wheel(0, 3000)
  await app.waitForTimeout(400)
  const bottomGap = () => messages.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)
  assert.ok(await bottomGap() <= 2, 'reader can reach the latest reply')
  await reply.evaluate(el => { el.style.minHeight = '2300px' })
  await app.waitForTimeout(1200)
  assert.ok(await bottomGap() <= 2, 'scrolling to the bottom restores live follow')

  await trackQuestion('在置顶动画中接管滚动', { interrupt: true })
  const interrupted = await send('在置顶动画中接管滚动')
  await app.waitForFunction(() => Number.isFinite(window.interruptedOffset))
  await app.waitForTimeout(500)
  assert.ok(Math.abs(await offset(interrupted) - await app.evaluate(() => window.interruptedOffset)) <= 2,
    'manual scrolling during the animation cancels the remaining frames')
  await app.emulateMedia({ reducedMotion: 'reduce' })
  await trackQuestion('减少动态效果时直接定位')
  await send('减少动态效果时直接定位')
  await app.waitForFunction(() => window.questionOffsets.length >= 3)
  const reduced = await app.evaluate(() => window.questionOffsets)
  assert.ok(reduced.every(y => Math.abs(y - aligned) <= 2), 'reduced motion aligns on the first frame')

  await app.evaluate(() => window.pptFixture.configure({ ppt: false, mode: 'NORM' }))
  await app.locator('[contenteditable="true"]').fill('空白会话的第一条消息')
  await app.getByRole('button', { name: '发送消息', exact: true }).click()
  await app.waitForFunction(() => window.pptFixture.calls.sends.length === 5)
  await app.evaluate(() => window.pptFixture.openCreated())
  const first = app.locator('[data-chat-turn-key]').filter({ hasText: '空白会话的第一条消息' }).first()
  await first.waitFor()
  await app.getByText('已收到 PPT 需求，可继续补充资料或调整内容。', { exact: true }).last()
    .evaluate(el => { el.style.minHeight = '1800px' })
  await app.waitForTimeout(600)
  assert.ok(Math.abs(await offset(first) - aligned) <= 2, 'first send stays anchored across draft navigation')
  console.log('PASS: animated question alignment, manual interruption, reduced motion and reply resizing')
})().catch(error => { console.error(error); process.exitCode = 1 }).finally(() => browser?.close())
