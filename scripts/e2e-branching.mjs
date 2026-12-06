import assert from 'node:assert/strict'
import { launchBrowser } from './e2e-browser.mjs'
import { msg, seedAndBoot, installMockModel, getLastRequestBody } from './e2e-fixture.mjs'

const browser = await launchBrowser()
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const source = {
    id: 'fork-source', title: '原对话', createdAt: 1, updatedAt: 1,
    messages: [
      msg('first-question', 'user', '第一问'),
      msg('fork-point', 'assistant', '分支点的回答'),
      msg('later-question', 'user', '分支点之后的问题'),
      msg('later-answer', 'assistant', '分支点之后的回答'),
    ],
  }
  await seedAndBoot(page, { convs: [source], settings: { lastConversationId: source.id, apiKey: 'sk-test' } })
  const history = page.getByTestId('history-session')
  const menu = page.getByTestId('message-action-menu')
  const openForkMenu = () => page.getByTestId('message-actions').first().click()
  await openForkMenu()
  assert.equal(await menu.getByRole('menuitem').count(), 1, 'the message menu only offers the ordinary fork')
  await menu.getByRole('menuitem', { name: '从这里分支' }).click()
  const fork = history.getByText('分支1 原对话', { exact: true })
  await fork.waitFor()
  assert.equal(await fork.locator('..').getAttribute('aria-current'), 'true')
  await page.getByText('分支点的回答', { exact: true }).waitFor()
  assert.equal(await page.getByText('分支点之后的问题', { exact: true }).count(), 0)
  assert.equal(await page.locator('[data-message-id="fork-point"]').count(), 0, 'copied messages have independent IDs')
  assert.equal(await page.getByRole('button', { name: '切换路线' }).count(), 0)

  await installMockModel(page, ['分支独有回答'])
  const composer = page.getByRole('textbox', { name: '输入消息', exact: true })
  await composer.fill('在分支中继续')
  await composer.press('Enter')
  await page.getByText('分支独有回答', { exact: true }).waitFor()
  const request = JSON.stringify(getLastRequestBody().messages)
  assert.ok(request.includes('分支点的回答'))
  assert.ok(!request.includes('分支点之后的问题'))

  const original = history.getByText('原对话', { exact: true })
  await original.click()
  await page.getByText('分支点之后的回答', { exact: true }).waitFor()
  assert.equal(await page.getByText('分支独有回答', { exact: true }).count(), 0)
  await openForkMenu()
  await menu.getByRole('menuitem', { name: '从这里分支' }).click()
  await history.getByText('分支2 原对话', { exact: true }).waitFor()
  await page.reload({ waitUntil: 'networkidle' })
  assert.equal(await history.getByText('分支2 原对话', { exact: true }).locator('..').getAttribute('aria-current'), 'true')
  await fork.click()
  await page.getByText('分支独有回答', { exact: true }).waitFor()
  const feature = page.getByRole('combobox', { name: '功能' })
  assert.deepEqual(await feature.locator('option').allTextContents(), ['对话', '阅读', '背词', '陪伴'])
  await composer.fill('切换功能时暂存的草稿')
  for (const [value, label] of [['reading', '阅读'], ['vocabulary', '背词'], ['companion', '陪伴']]) {
    await feature.selectOption(value)
    await page.getByRole('main', { name: label, exact: true }).waitFor()
    assert.equal(await composer.isVisible(), false)
  }
  await feature.selectOption('chat')
  await page.getByText('分支独有回答', { exact: true }).waitFor()
  assert.equal(await composer.inputValue(), '切换功能时暂存的草稿')
  console.log('PASS independent fork chats, inherited request history, numbering, and reload')
} finally {
  await browser.close()
}
