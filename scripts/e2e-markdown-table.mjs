import assert from 'node:assert/strict'
import { launchBrowser } from './e2e-browser.mjs'
import { msg, seedAndBoot } from './e2e-fixture.mjs'

const cellSource = '第一行<br>**第二行<BR />第三行**<br/>最后一行'
const source = [
  '| 状态 | 说明 | 示例 | 结果 |',
  '| --- | --- | --- | --- |',
  '| **Valid** | ' + cellSource + ' | 可横向浏览的宽表格示例，比较模型输出与原文的排版 | 保留最后一列的完整说明 |',
  '| Voidable | `<br>` 与 &lt;br&gt; | <img src="about:blank"> | 普通文本 |',
  '',
  '段落中的 <br> 按原文显示。',
].join('\n')

const browser = await launchBrowser()
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 844 }, hasTouch: true, isMobile: true })
  await seedAndBoot(page, {
    convs: [{ id: 'table-chat', title: 'Markdown tables', createdAt: 1, updatedAt: 1, messages: [
      msg('table-user', 'user', source), msg('table-reply', 'assistant', source),
    ] }],
    settings: { lastConversationId: 'table-chat' },
  })
  await page.setViewportSize({ width: 390, height: 844 })

  for (const id of ['table-user', 'table-reply']) {
    const message = page.locator(`[data-message-id="${id}"]`).first()
    const table = message.locator('table')
    const cell = table.locator('td[data-row="1"][data-col="1"]')
    assert.equal(await cell.innerText(), '第一行\n第二行\n第三行\n最后一行')
    assert.equal(await cell.locator('br').count(), 3)
    assert.equal(await table.locator('td[data-row="2"][data-col="1"]').innerText(), '<br> 与 <br>')
    assert.equal(await table.locator('img').count(), 0)
    assert.match(await message.locator('p').last().innerText(), /段落中的 <br>/)
    const raw = await cell.evaluate(element => {
      const range = document.createRange()
      range.selectNodeContents(element)
      const selection = getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
      const data = new DataTransfer()
      element.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }))
      selection.removeAllRanges()
      return data.getData('text/plain')
    })
    assert.equal(raw, cellSource)
  }

  const table = page.locator('[data-message-id="table-reply"]').first().locator('table')
  const scroller = table.locator('xpath=..')
  await scroller.scrollIntoViewIfNeeded()
  assert.ok(await scroller.evaluate(el => el.scrollWidth > el.clientWidth))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  const box = await scroller.boundingBox()
  const client = await page.context().newCDPSession(page)
  const startX = box.x + box.width * 0.82
  const y = box.y + Math.min(box.height / 2, 80)
  await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: startX, y }] })
  for (const offset of [30, 60, 100, 145, 180]) {
    await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: startX - offset, y }] })
  }
  await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await page.waitForFunction(el => el.scrollLeft > 0, await scroller.elementHandle())
  await scroller.evaluate(el => { el.scrollLeft = el.scrollWidth })
  assert.ok(await table.locator('td[data-row="1"][data-col="3"]').evaluate(el =>
    el.getBoundingClientRect().right <= el.closest('table').parentElement.getBoundingClientRect().right + 1))
  console.log('PASS Markdown table breaks, safe text, source copy and touch scrolling within the conversation')
} finally { await browser.close() }
