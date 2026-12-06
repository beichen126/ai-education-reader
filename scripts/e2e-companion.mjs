import assert from 'node:assert/strict'
import { launchBrowser } from './e2e-browser.mjs'
import { seedAndBoot } from './e2e-fixture.mjs'

const browser = await launchBrowser()
try {
  const page = await browser.newPage({ viewport: { width: 360, height: 740 } })
  const auth = { apiBaseUrl: 'https://companion.example/v1', apiKey: 'test-key', model: 'reply-model' }
  await seedAndBoot(page, { settings: {
    ...auth, apiProfiles: [{ id: 'analysis', name: '分析专用', config: { ...auth, model: 'analysis-model', apiKey: 'analysis-key' } }],
  } })
  const userText = '我喜欢喝茉莉花茶'
  const responseText = '今天喝一杯花茶也不错。'
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
  const requests = []
  await page.route('https://companion.example/v1/chat/completions', async route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    const request = route.request().postDataJSON()
    requests.push({ ...request, authorization: route.request().headers().authorization })
    const message = request.messages.at(-1).content
    if (!request.stream) {
      return route.fulfill({ headers: cors, json: { choices: [{ message: { content: JSON.stringify({
        emotion: 'joy', confidence: 0.83, entities: message === userText ? ['茉莉花茶', '不存在'] : [],
        memories: message === userText ? [{ key: 'tea', text: '用户喜欢茉莉花茶', evidence: userText },
          { key: 'fake', text: '编造的记忆', evidence: '我喜欢咖啡' }] : [],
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
  await config.getByRole('textbox', { name: '角色名称' }).fill('角色 A')
  await config.getByRole('textbox', { name: '角色设定' }).fill('友善，直接')
  await config.getByRole('combobox', { name: '动态记忆分析模型' }).selectOption('analysis')
  await config.getByRole('button', { name: '保存配置' }).click()
  const send = async text => {
    await companion.getByRole('textbox', { name: '陪伴消息' }).fill(text)
    await companion.getByRole('button', { name: '发送', exact: true }).click()
    await companion.getByText(responseText, { exact: true }).waitFor()
    await companion.getByRole('button', { name: '发送', exact: true }).waitFor()
  }
  await send(userText)
  assert.equal(requests[0].model, 'analysis-model')
  assert.equal(requests[0].authorization, 'Bearer analysis-key')
  assert.equal(requests[1].model, 'reply-model')
  assert.equal(requests[1].authorization, 'Bearer test-key')
  await companion.getByText('文本情绪推测 · 愉快').waitFor()
  await open('记忆')
  const memory = page.getByRole('dialog', { name: '动态记忆' })
  await memory.getByText('用户喜欢茉莉花茶', { exact: true }).waitFor()
  assert.equal(await memory.getByText('编造的记忆').count(), 0)
  await memory.getByRole('button', { name: '关闭', exact: true }).click()
  await companion.getByRole('button', { name: '新对话', exact: true }).click()
  await companion.getByText(responseText, { exact: true }).waitFor({ state: 'detached' })
  await send('茉莉花茶怎么样？')
  assert.ok(requests.at(-1).messages[0].content.includes('用户喜欢茉莉花茶'))
  assert.equal(requests.at(-1).messages.length, 2, 'memory is recalled without merging the old conversation')
  await page.reload()
  await companion.getByText(responseText, { exact: true }).waitFor()
  await open('记忆')
  await memory.getByRole('button', { name: '忘记', exact: true }).click()
  await memory.getByText('还没有从对话中识别到可保留的记忆。').waitFor()
  await memory.getByRole('button', { name: '关闭', exact: true }).click()

  const downloaded = []
  for (const pattern of ['https://huggingface.co/**', 'https://cdn.jsdelivr.net/**']) {
    await page.route(pattern, route => {
      downloaded.push(route.request().url())
      return route.fulfill({ headers: cors, body: 'mock model file' })
    })
  }
  await open('配置')
  await config.getByRole('button', { name: '一键下载全部模型' }).click()
  await config.getByText('已保存到本机。').waitFor()
  assert.equal(downloaded.filter(url => new URL(url).pathname.endsWith('.onnx')).length, 3)
  await page.reload()
  await open('配置')
  await config.getByText('已下载', { exact: true }).first().waitFor()
  assert.equal(await config.getByText('已下载', { exact: true }).count(), 3)
  console.log('PASS companion routing, saved profile selection, evidence-checked cross-thread dynamic memory, deletion, mood and persistent model download')
} finally {
  await browser.close()
}
