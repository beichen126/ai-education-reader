import assert from 'node:assert/strict'
import { launchBrowser } from './e2e-browser.mjs'
import { seedAndBoot } from './e2e-fixture.mjs'

const browser = await launchBrowser()
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, acceptDownloads: true })
  await seedAndBoot(page, {})
  await page.getByRole('combobox', { name: '功能' }).selectOption('vocabulary')
  const panel = page.getByRole('main', { name: '背词' })
  const click = name => panel.getByRole('button', { name, exact: true }).click()
  const mode = panel.getByRole('combobox', { name: '模式' })
  const batch = panel.getByRole('combobox', { name: '批次' })
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  const openSecurity = async () => {
    await page.getByTestId('mobile-menu-toggle').click()
    await page.getByTestId('sidebar-settings').click()
    await settings.getByRole('tab', { name: '安全', exact: true }).click()
  }
  const closeSecurity = async () => {
    await page.keyboard.press('Escape')
    await settings.waitFor({ state: 'hidden' })
    if (await page.getByTestId('mobile-menu-toggle').getAttribute('aria-expanded') === 'true') {
      await page.keyboard.press('Escape')
    }
  }
  const old = {
    format: 'vocab-article-reader.personal-study', version: 1, activeBatchId: 'old-batch',
    batches: [{
      schema: 1, id: 'old-batch', name: '旧批次', created: 1, words: [{word:'apple'}, {word:'book'}],
      rounds: [{screened:{0:'learn',1:'known'}, learned:{0:true}, started:true, complete:true, view:'all', pages:{}}],
    }],
  }
  const importOld = async name => {
    const input = settings.getByTestId('vocabulary-import-file')
    await settings.getByRole('button', { name: '导出背词数据', exact: true }).click({ trial: true })
    await input.setInputFiles({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(old)) })
  }
  await openSecurity()
  await importOld('vocab-study.json')
  await settings.getByText(/已导入 1 个批次/).waitFor()
  await closeSecurity()
  await panel.getByText('背过轮次 · 1', { exact: true }).waitFor()
  await panel.getByText(/苹果/).first().waitFor()
  assert.ok(await panel.getByText(/^\/.*\/$/).count() > 0)
  await panel.getByRole('button', { name: '朗读', exact: true }).first().click()
  await panel.getByText(/DeepSeek API Key/).waitFor()
  await click('开始下一轮筛选')
  await panel.getByText('第 2 轮', { exact: true }).waitFor()
  await panel.getByText('已筛选 0/2', { exact: true }).waitFor()
  await mode.selectOption('learn')
  await panel.getByText('完成筛选后即可开始本轮背诵。').waitFor()
  await mode.selectOption('screen')
  await click('加入背诵')
  await panel.getByText('book', { exact: true }).waitFor()
  await click('认识')
  await click('开始本轮背诵')
  await click('标为已背')
  await click('完成本轮')
  await panel.getByText('背过轮次 · 1, 2', { exact: true }).waitFor()
  await openSecurity()
  await importOld('vocab-study-copy.json')
  await settings.getByText(/已导入 0 个批次/).waitFor()
  const [download] = await Promise.all([page.waitForEvent('download'), settings.getByRole('button', { name: '导出背词数据', exact: true }).click()])
  const chunks = []
  for await (const chunk of await download.createReadStream()) chunks.push(chunk)
  const exported = JSON.parse(Buffer.concat(chunks))
  assert.equal(exported.batches[0].rounds.length, 2)
  assert.deepEqual(exported.batches[0].summary, {wordCount:2,selectedCount:1,learnedCount:1})
  await page.reload({waitUntil:'networkidle'})
  await page.getByRole('combobox', { name: '功能' }).selectOption('vocabulary')
  await panel.getByText('背过轮次 · 1, 2', { exact: true }).waitFor()
  await batch.selectOption('new')
  await panel.getByRole('combobox', { name: '主词表' }).selectOption('custom')
  await panel.getByRole('textbox', { name: '自定义单词' }).fill('apple\napple\nbanana')
  await click('打乱顺序并开始筛选')
  await panel.getByText('第 1 轮', { exact: true }).waitFor()
  await panel.getByText('已筛选 0/2', { exact: true }).waitFor()
  await batch.selectOption('delete')
  const confirmation = page.getByRole('dialog', { name: '删除批次' })
  await confirmation.getByRole('button', { name: '取消', exact: true }).click()
  assert.equal(await batch.locator('option[value^="batch:"]').count(), 2)
  await batch.selectOption('delete')
  await confirmation.getByRole('button', { name: '确认删除', exact: true }).click()
  await panel.getByText('背过轮次 · 1, 2', { exact: true }).waitFor()
  assert.equal(await batch.inputValue(), 'batch:old-batch')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  console.log('PASS vocabulary study import, dictionary, pronunciation entry, rounds, export, reload and narrow viewport')
} finally {
  await browser.close()
}
