import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { strFromU8, unzipSync } from 'fflate'
import { launchBrowser } from './e2e-browser.mjs'
import { seedAndBoot } from './e2e-fixture.mjs'
import { openSettings } from './e2e-navigation.mjs'

const browser = await launchBrowser()
try {
  const page = await browser.newPage({ viewport: { width: 360, height: 740 } })
  const auth = { apiBaseUrl: 'https://companion.example/v1', apiKey: 'test-key', model: 'reply-model' }
  await seedAndBoot(page, { settings: {
    ...auth, apiProfiles: [{ id: 'analysis', name: '分析专用', config: { ...auth, model: 'analysis-model', apiKey: 'analysis-key' } }],
  } })
  const userText = '我喜欢喝茉莉花茶'
  const changeText = '我现在改喝乌龙茶，明天和小林见面'
  const conflictText = '我喝红茶'
  const responseText = '今天喝一杯花茶也不错。'
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
  const requests = []
  await page.route('https://companion.example/v1/chat/completions', async route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    const request = route.request().postDataJSON()
    requests.push({ ...request, authorization: route.request().headers().authorization })
    const message = request.messages.at(-1).content
    if (!request.stream) {
      const batch = JSON.parse(message)
      const source = batch.messages.filter(line => line.role === 'user').at(-1)
      const item = (key, text, category, date) => ({ sourceId: source.id, key, text, category, evidence: source.text, date, entities: [] })
      return route.fulfill({ headers: cors, json: { choices: [{ message: { content: JSON.stringify({
        summary: '用户聊起喝茶。',
        memories: source?.text === userText ? [item('tea', '用户喜欢茉莉花茶', 'preference'),
          { ...item('fake', '编造的记忆', 'preference'), evidence: '我喜欢咖啡' }] :
          source?.text === changeText ? [item('tea', '用户改喝乌龙茶', 'preference'), item('', '和小林见面', 'encounter', '2026-12-07')] :
          source?.text === conflictText ? [item('tea', '用户喝红茶', 'preference')] : [],
      }) }, finish_reason: 'stop' }] } })
    }
    const event = 'data: ' + JSON.stringify({ choices: [{ delta: { content: responseText }, finish_reason: 'stop' }] })
    return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'text/event-stream' }, body: event + '\n\ndata: [DONE]\n\n' })
  })
  await page.getByRole('combobox', { name: '功能' }).selectOption('companion')
  const companion = page.getByTestId('companion')
  const menu = companion.getByRole('button', { name: '陪伴菜单' })
  const open = async name => {
    await menu.click()
    await companion.getByRole('button', { name, exact: true }).click()
  }
  const config = page.getByRole('dialog', { name: '陪伴配置' })
  await open('配置')
  await config.getByRole('combobox', { name: '动态记忆分析模型' }).selectOption('analysis')
  await config.getByRole('button', { name: '保存配置' }).click()
  await config.getByText('配置已保存。', { exact: true }).waitFor()
  assert.equal(await config.count(), 1, 'saving API settings keeps the dialog open')
  await config.getByRole('button', { name: '关闭', exact: true }).click()
  await open('配置')
  assert.equal(await config.getByRole('combobox', { name: '动态记忆分析模型' }).inputValue(), 'analysis')
  await config.getByRole('textbox', { name: '角色名称' }).fill('角色 A')
  await config.getByRole('textbox', { name: '角色设定' }).fill('友善，直接')
  await config.getByRole('combobox', { name: '动态记忆分析模型' }).selectOption('analysis')
  await config.getByRole('button', { name: '保存配置' }).click()
  await config.getByText('配置已保存。', { exact: true }).waitFor()
  await config.getByRole('button', { name: '关闭', exact: true }).click()
  const memory = page.getByRole('dialog', { name: '记忆库' })
  await open('记忆库')
  await memory.getByRole('button', { name: '策略', exact: true }).click()
  await memory.getByRole('combobox', { name: '整理方式' }).selectOption('ask')
  await memory.getByRole('spinbutton', { name: '整理间隔（消息数）' }).fill('2')
  await memory.getByRole('button', { name: '保存记忆策略' }).click()
  await memory.getByText('记忆策略已保存。').waitFor()
  await memory.getByRole('button', { name: '关闭', exact: true }).click()
  const send = async text => {
    await companion.getByRole('textbox', { name: '陪伴消息' }).fill(text)
    await companion.getByRole('button', { name: '发送', exact: true }).click()
    await companion.getByText(responseText, { exact: true }).last().waitFor()
    await companion.getByRole('button', { name: '发送', exact: true }).waitFor()
  }
  await send(userText)
  assert.equal(requests.length, 1, 'ask mode waits until the user approves organization')
  assert.equal(requests[0].model, 'reply-model')
  assert.equal(requests[0].authorization, 'Bearer test-key')
  await companion.getByRole('button', { name: '整理待处理记忆' }).click()
  await companion.getByText('记忆已整理。').waitFor()
  assert.equal(requests[1].model, 'analysis-model')
  assert.equal(requests[1].authorization, 'Bearer analysis-key')
  await open('记忆库')
  await memory.getByText('用户喜欢茉莉花茶', { exact: true }).waitFor()
  assert.equal(await memory.getByText('编造的记忆').count(), 0)
  const tea = memory.getByRole('listitem').filter({ hasText: '用户喜欢茉莉花茶' })
  await tea.getByText('查看原文与管理').click()
  await tea.getByRole('button', { name: '冷藏', exact: true }).click()
  await memory.getByRole('combobox', { name: '状态' }).selectOption('cold')
  await tea.getByText('查看原文与管理').click()
  await tea.getByRole('button', { name: '置顶', exact: true }).click()
  await memory.getByRole('combobox', { name: '状态' }).selectOption('active')
  await tea.getByText(/已置顶/).waitFor()
  await memory.getByRole('button', { name: '关闭', exact: true }).click()
  await companion.getByRole('button', { name: '新对话', exact: true }).click()
  await companion.getByText(responseText, { exact: true }).waitFor({ state: 'detached' })
  await send('茉莉花茶怎么样？')
  assert.ok(requests.at(-1).messages[0].content.includes('用户喜欢茉莉花茶'))
  assert.equal(requests.at(-1).messages.length, 2, 'memory is recalled without merging the old conversation')
  await companion.getByText('本轮记忆 · 1').click()
  await companion.getByText('用户喜欢茉莉花茶', { exact: true }).waitFor()
  await companion.getByRole('button', { name: '整理待处理记忆' }).click()
  await companion.getByText('记忆已整理。').waitFor()
  await send(changeText)
  await companion.getByRole('button', { name: '整理待处理记忆' }).click()
  await companion.getByText('记忆已整理。').waitFor()
  await page.reload()
  await companion.getByText(responseText, { exact: true }).first().waitFor()
  await open('记忆库')
  await memory.getByText('用户改喝乌龙茶', { exact: true }).waitFor()
  await memory.getByRole('combobox', { name: '状态' }).selectOption('replaced')
  await tea.getByText('查看原文与管理').click()
  await tea.getByRole('button', { name: '删除', exact: true }).click()
  await tea.getByRole('button', { name: '确认删除', exact: true }).click()
  await tea.waitFor({ state: 'detached' })
  await memory.getByRole('button', { name: '时间线 / 事件' }).click()
  await memory.getByText('和小林见面', { exact: true }).waitFor()
  await memory.getByText(/2026-12-07/).waitFor()
  await memory.getByRole('button', { name: '关系状态' }).click()
  const oolong = memory.getByRole('listitem').filter({ hasText: '用户改喝乌龙茶' })
  await oolong.getByText('查看原文与管理').click()
  await oolong.getByRole('button', { name: '锁定', exact: true }).click()
  await oolong.getByText(/已锁定/).waitFor()
  await memory.getByRole('button', { name: '策略', exact: true }).click()
  await memory.getByRole('combobox', { name: '整理方式' }).selectOption('auto')
  await memory.getByRole('button', { name: '保存记忆策略' }).click()
  await memory.getByText('记忆策略已保存。').waitFor()
  await memory.getByRole('button', { name: '关闭', exact: true }).click()
  await send(conflictText)
  await companion.getByText('记忆已整理。').waitFor()
  await send('2026-12-07 到 2026-12-08 有什么安排？')
  assert.ok(requests.filter(request => request.stream).at(-1).messages[0].content.includes('和小林见面'))
  await companion.getByText('记忆已整理。').waitFor()
  await open('记忆库')
  await oolong.waitFor()
  assert.equal(await memory.getByText('用户喝红茶', { exact: true }).count(), 0)
  await memory.getByRole('button', { name: '策略', exact: true }).click()
  await memory.getByRole('combobox', { name: '记忆范围' }).selectOption('false')
  await memory.getByRole('combobox', { name: '整理方式' }).selectOption('manual')
  await memory.getByRole('button', { name: '保存记忆策略' }).click()
  await memory.getByText('记忆策略已保存。').waitFor()
  await memory.getByRole('button', { name: '关闭', exact: true }).click()

  await companion.getByRole('button', { name: '新对话', exact: true }).click()
  await companion.getByText(responseText, { exact: true }).first().waitFor({ state: 'detached' })
  const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=', 'base64')
  await companion.getByTestId('companion-photo-input').setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: photo })
  await companion.getByAltText('photo.png').waitFor()
  await send('')
  assert.ok(!requests.at(-1).messages[0].content.includes('用户改喝乌龙茶'), 'isolated chats do not receive pinned memories from another chat')
  assert.ok(requests.at(-1).messages.at(-1).content[0].image_url.url.startsWith('data:image/png;base64,'))
  await page.reload()
  await companion.getByRole('button', { name: '查看照片', exact: true }).click()
  const viewer = page.getByRole('dialog', { name: '照片', exact: true })
  await viewer.getByAltText('对话照片').waitFor()
  await viewer.getByRole('button', { name: '关闭', exact: true }).click()
  await page.setViewportSize({ width: 1440, height: 900 })
  await openSettings(page, 'security')
  const pendingZip = page.waitForEvent('download', { timeout: 30000 })
  await page.getByRole('button', { name: '导出完整备份 ZIP' }).click()
  const zip = unzipSync(await readFile(await (await pendingZip).path()))
  const { backup: manifest } = JSON.parse(strFromU8(zip['ai-education-reader-backup.json']))
  const companionBackup = manifest.settings.companionWorkspace
  const imageId = companionBackup.characters[0].threads[2].lines.flatMap(line => line.images ?? [])[0]
  assert.deepEqual(Buffer.from(zip[manifest.attachments.find(item => item.id === imageId).entry]), photo)
  await page.keyboard.press('Escape')

  const downloaded = []
  let releaseDownload
  const holdDownload = new Promise(resolve => { releaseDownload = resolve })
  await page.route('https://huggingface.co/**', route => {
    downloaded.push(route.request().url())
    return holdDownload.then(() => route.fulfill({ headers: cors, body: 'x'.repeat(989) }))
  })
  await open('配置')
  const router = config.getByRole('listitem').filter({ hasText: '语言记忆路由' })
  await config.getByRole('button', { name: '一键下载全部模型' }).waitFor()
  assert.equal(await config.getByText('Embedding 向量模型', { exact: false }).isVisible(), false)
  await config.getByText(/^本地文本模型/).click()
  await config.getByText('Embedding 向量模型', { exact: false }).waitFor()
  await router.getByRole('button', { name: '下载', exact: true }).click()
  await config.getByRole('button', { name: '保存配置' }).click()
  await config.getByText('配置已保存。', { exact: true }).waitFor()
  await config.getByRole('button', { name: '停止', exact: true }).waitFor()
  releaseDownload()
  await config.getByText('模型文件 SHA-256 校验失败。', { exact: true }).waitFor()
  assert.match(downloaded[0], /MiniLMv2-L6-mnli-xnli-ONNX/)
  assert.equal(await config.getByText('已校验', { exact: true }).count(), 0)
  await page.evaluate(async url => (await caches.open('transformers-cache')).put(url, new Response('corrupt old file')), downloaded[0])
  await config.getByRole('button', { name: '校验本地模型' }).click()
  await config.getByText('校验完成 · 0 个完整 · 1 个损坏 · 3 个未下齐').waitFor()
  await router.getByRole('button', { name: '修复下载', exact: true }).waitFor()
  await page.reload()
  await open('配置')
  assert.equal(await config.getByRole('textbox', { name: '角色名称' }).inputValue(), '角色 A')
  await config.getByText(/^本地文本模型/).click()
  await router.getByRole('button', { name: '修复下载', exact: true }).waitFor()
  console.log('PASS companion policy, memory lifecycle, reply references, photos, ZIP backup, and model verification')
} finally {
  await browser.close()
}
