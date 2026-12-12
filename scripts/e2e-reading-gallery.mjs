import assert from 'node:assert/strict'
import { launchBrowser } from './e2e-browser.mjs'
import { msg, seedAndBoot } from './e2e-fixture.mjs'

const browser = await launchBrowser()
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const now = Date.now()
  await seedAndBoot(page, {
    convs: [{
      id: 'reading-conversation', projectId: 'reading-project', title: '阅读测试', createdAt: now, updatedAt: now,
      messages: [msg('reading-message', 'user', '阅读附件', ['chat-image'])],
    }],
    settings: {
      lastConversationId: 'reading-conversation',
      'reader-projects': [{ id: 'reading-project', name: '阅读项目', createdAt: now, attachmentIds: ['project-image'] }],
      projectNavigation: { view: 'project', projectId: 'reading-project' },
    },
  })
  await page.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open('ai-education-reader')
    open.onerror = reject
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('attachments', 'readwrite')
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onabort = () => { db.close(); reject(tx.error) }
      const canvas = document.createElement('canvas')
      canvas.width = 30
      canvas.height = 40
      const store = tx.objectStore('attachments')
      const uri = canvas.toDataURL()
      const blob = new Blob([Uint8Array.from(atob(uri.split(',')[1]), char => char.charCodeAt(0))], { type: 'image/png' })
      for (const [id, text] of [['project-image', '这是项目图片的文字'], ['chat-image', '这是会话图片的文字']]) {
        store.put({ id, blob, meta: { id, mimeType: blob.type, size: blob.size, name: id, createdAt: 1, updatedAt: 1, ocr: { text, finishReason: 'stop', recognizedAt: 1 } } })
      }
    }
  }))
  await page.reload({ waitUntil: 'networkidle' })
  await page.setViewportSize({ width: 320, height: 640 })
  const feature = page.getByRole('combobox', { name: '功能' })
  await feature.selectOption('reading')
  const gallery = page.getByTestId('reading-gallery')
  const image = gallery.getByTestId('viewer-image')
  await image.waitFor()
  await gallery.getByText('1 / 2', { exact: true }).waitFor()
  const toolbarSizes = await gallery.evaluate(root => {
    const top = root.querySelector('select').getBoundingClientRect().bottom
    const stage = root.querySelector('[data-testid="viewer-stage"]').getBoundingClientRect()
    return { fit: root.scrollWidth <= root.clientWidth, stageHeight: stage.height, stageBelowToolbar: stage.top >= top }
  })
  assert.ok(toolbarSizes.fit && toolbarSizes.stageHeight > 320 && toolbarSizes.stageBelowToolbar)
  await gallery.getByTestId('media-invert').click()
  assert.equal(await gallery.getByTestId('media-invert').getAttribute('aria-pressed'), 'true')
  await gallery.getByTestId('media-rotate').click()
  assert.match(await image.getAttribute('style'), /rotate\(90deg\)/)
  const ocr = gallery.getByRole('button', { name: 'OCR', exact: true })
  await ocr.click()
  const ocrPage = gallery.getByTestId('reading-ocr-page')
  await ocrPage.getByText('这是项目图片的文字', { exact: true }).waitFor()
  assert.equal(await page.getByRole('dialog').count(), 0)
  assert.equal(await image.isVisible(), false)
  const textArea = await ocrPage.getByRole('region', { name: 'OCR 结果' }).boundingBox()
  assert.ok(textArea.height > 430, 'OCR uses the reading surface instead of a small text box')
  await ocrPage.getByRole('button', { name: '返回图片', exact: true }).click()
  await gallery.getByTestId('viewer-next').click()
  await gallery.getByText('2 / 2', { exact: true }).waitFor()
  assert.match(await image.getAttribute('style'), /rotate\(90deg\)/)
  await page.reload({ waitUntil: 'networkidle' })
  assert.equal(await feature.inputValue(), 'reading')
  await gallery.getByText('2 / 2', { exact: true }).waitFor()
  await ocr.click()
  await ocrPage.getByText('这是会话图片的文字', { exact: true }).waitFor()
  await ocrPage.getByRole('button', { name: '全文加入草稿', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('[data-testid="feature-picker"]').value === 'chat')
  await feature.selectOption('reading')
  await gallery.getByRole('button', { name: '管理', exact: true }).click()
  await gallery.getByTestId('gallery-thumbnail').first().waitFor()
  assert.equal(await gallery.getByTestId('gallery-thumbnail').count(), 2)
  await gallery.getByRole('button', { name: '返回阅读', exact: true }).click()
  await gallery.getByText('2 / 2', { exact: true }).waitFor()
  await gallery.getByRole('button', { name: '管理', exact: true }).click()
  await gallery.getByRole('button', { name: '退出阅读', exact: true }).click()
  await page.reload({ waitUntil: 'networkidle' })
  assert.equal(await feature.inputValue(), 'chat')
  await feature.selectOption('reading')
  await gallery.getByText('2 / 2', { exact: true }).waitFor()
  await gallery.getByRole('button', { name: '管理', exact: true }).click()
  await gallery.getByTestId('gallery-thumbnail').last().click()
  await gallery.getByText('2 / 2', { exact: true }).waitFor()
  await page.getByTestId('mobile-menu-toggle').click()
  await page.getByTestId('sidebar-projects').click()
  if (await page.getByTestId('mobile-menu-toggle').getAttribute('aria-expanded') === 'true') await page.keyboard.press('Escape')
  await ocr.click()
  await ocrPage.getByText('这是会话图片的文字', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await ocr.waitFor()
  assert.equal(await gallery.getByTestId('viewer-next').count(), 0)
  const blank = await browser.newPage({ viewport: { width: 320, height: 640 } })
  await seedAndBoot(blank, {})
  await blank.getByTestId('feature-picker').selectOption('reading')
  const emptyGallery = blank.getByTestId('reading-gallery')
  await emptyGallery.getByRole('button', { name: '打开资料库' }).click()
  await blank.getByTestId('library-close').click()
  await emptyGallery.getByText('当前会话还没有图片').waitFor()
  console.log('PASS reading opens project images first, supports toolbar/OCR at 320px, manages images, and uses chat-only images outside project mode')
} finally {
  await browser.close()
}
