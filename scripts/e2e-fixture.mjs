// Reusable post-v1 E2E fixtures: single source for IndexedDB seeding + API mock + hydration wait.
export function msg(id, role, content, images = []) {
  return { id, role, content, images, createdAt: Date.now(), updatedAt: Date.now() }
}
/**
 * Seed IndexedDB fixture rows AFTER first load (no race), then reload so the app boots with
 * them. `convs` = array of {id,title,messages}. Settings are seeded from `settings`.
 * Waits for the composer + the first conversation title to be visible (no fixed sleeps).
 */
export async function seedAndBoot(page, { convs = [], settings = {} }) {
  await page.goto(process.env.E2E_BASE || 'http://localhost:5299/ai-education-reader/', { waitUntil: 'networkidle' })
  await page.locator('input[type="file"][accept*="image/"]').waitFor({ state: 'attached', timeout: 25000 })
  const seeded = await page.evaluate(({ convs, settings }) => new Promise((resolve) => {
    const req = indexedDB.open('ai-education-reader')
    req.onsuccess = () => { const db = req.result;
      const s = new Set(['conversations','settings','attachments','annotations','documents','conversationBranches','artifacts'])
      const names = Array.from(db.objectStoreNames)
      const txStores = names.filter(n => s.has(n))
      // Start clean: drop prior-run branch/artifact rows so the E2E is reproducible.
      for (const clear of ['conversationBranches','artifacts']) if (names.includes(clear)) { try { db.transaction(clear, 'readwrite').objectStore(clear).clear() } catch {} }
      const tx = db.transaction(txStores, 'readwrite')
      if (names.includes('conversations')) { const os = tx.objectStore('conversations'); for (const c of convs) os.put(c) }
      if (names.includes('settings')) {
        const os = tx.objectStore('settings')
        // Existing E2E scenarios target their own surface. Seed the current Product Guide
        // marker by default so a newly introduced onboarding modal cannot intercept unrelated
        // fixture interactions; the Product Guide E2E and RED test opt into fresh state directly.
        const seededSettings = { productGuideSeenVersion: '2.1.0', ...settings }
        for (const [k, v] of Object.entries(seededSettings)) os.put({ key: k, value: v })
      }
      tx.oncomplete = () => { try { db.close() } catch {} ; resolve(true) }
      tx.onerror = () => resolve(false)
    }
    req.onerror = () => resolve(false)
  }), { convs, settings })
  if (!seeded) throw new Error('fixture seed failed')
  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForFunction(() => document.readyState === 'complete')
  // hydration signal: composer attached + (if a conversation was seeded) its title visible.
  await page.locator('input[type="file"][accept*="image/"]').waitFor({ state: 'attached', timeout: 20000 })
  if (convs.length) await page.locator('text=' + convs[0].title).first().waitFor({ state: 'visible', timeout: 15000 })
  const guide = page.locator('[data-testid="product-guide"]')
  if (await guide.isVisible().catch(() => false)) {
    await page.locator('[data-testid="product-guide-later"]').click()
    await guide.waitFor({ state: 'hidden', timeout: 10000 })
  }
  return seeded
}
/**
 * Mock the model API to stream `deltas` as SSE. The app's streamTextChat fetch to the
 * chat completions endpoint is intercepted. `deltas` is an array of strings.
 */
const routeHits = { completions: 0 }
const lastRequestBodies = []
export function getRouteHits() { return { ...routeHits } }
export function getLastRequestBody() { return lastRequestBodies[lastRequestBodies.length - 1] || null }
export function lastRequestBodiesSnapshot() { return lastRequestBodies.slice() }
export async function installMockModel(page, deltas, finishReason = 'stop') {
  const events = deltas.map((d) => 'data: ' + JSON.stringify({ choices: [{ delta: { content: d }, finish_reason: null }] }) + '\n\n').join('')
  const done = 'data: [DONE]\n\n'
  const CORS = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': '*',
  }
  const full = events + done
  const nonStreamContent = JSON.stringify({ id: 'mock', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: deltas.join('') }, finish_reason: 'stop' }], usage: { total_tokens: 1 } })
  try { await page.unroute('**/chat/completions') } catch {}
  page.route('**/chat/completions', (route) => {
    routeHits.completions++
    const method = route.request().method()
    if (method === 'OPTIONS') {
      route.fulfill({ status: 204, headers: CORS, body: '' })
      return
    }
    let body = ''
    let req = null
    try { req = route.request().postDataJSON(); lastRequestBodies.push(req) } catch {}
    const streaming = req && (req.stream === true || req.stream === 'true')
    if (streaming) { body = full; route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...CORS }, body }); return }
    // Non-streaming (artifact generation): a plain chat completion JSON.
    route.fulfill({ status: 200, headers: { 'content-type': 'application/json', ...CORS }, body: nonStreamContent })
  })
  // Also answer the API base's CORS preflight for /models (testConnection occasionally runs).
  page.route('**/models', (route) => {
    if (route.request().method() === 'OPTIONS') { route.fulfill({ status: 204, headers: CORS, body: '' }); return }
    route.fulfill({ status: 200, headers: CORS, body: JSON.stringify({ data: [] }) })
  })
}
export function openMessageActions(page, index = 0) {
  return page.locator('button[aria-label="消息操作"]').nth(index).click()
}
/** Seed a branch in the legacy storage format for compatibility tests. */
export async function createBranchFromMessage(page, index = 0) {
  const forkMessageId = await page.getByTestId('message-actions').nth(index).evaluate(button => button.closest('[data-message-id]').dataset.messageId)
  await page.evaluate(async forkMessageId => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('ai-education-reader')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['conversationBranches', 'settings'], 'readwrite')
      const settings = tx.objectStore('settings')
      const store = tx.objectStore('conversationBranches')
      const current = settings.get('lastConversationId')
      current.onsuccess = () => {
        const conversationId = current.result.value
        const list = store.index('by_conversation').getAll(conversationId)
        list.onsuccess = () => {
          const branches = list.result
          const parentBranchId = branches.find(branch => branch.messages.some(message => message.id === forkMessageId))?.id
          const id = crypto.randomUUID()
          store.add({id, conversationId, parentBranchId, forkMessageId, title:'分支 ' + (branches.length + 1), createdAt:Date.now(), updatedAt:Date.now(), messages:[]})
          settings.put({key:'activeBranch:' + conversationId, value:id})
        }
      }
      tx.oncomplete = resolve
      tx.onerror = () => reject(tx.error)
    })
    db.close()
  }, forkMessageId)
  await page.reload({waitUntil:'networkidle'})
}
/* Async/staggered SSE mock for branch stream stop/delete tests.
 * steps: [{ text, delayMs }] — each delta is sent after its delay (from previous). 'finish' is sent
 * after the last delta + finishDelay. Returns a { stop } handle that can force-finalize or leave open.
 * Uses a Node ReadableStream so the browser reads chunks over time (progressive streaming). */
export async function installAsyncMockModel(page, steps) {
  const seq = steps.map(s => s.text).join('')
  const seqJson = JSON.stringify({ id: 'mock', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: seq }, finish_reason: 'stop' }], usage: { total_tokens: 1 } })
  try { await page.unroute('**/chat/completions') } catch {}
  const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': '*' }
  const makeStream = () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        let i = 0
        const push = () => {
          if (i < steps.length) {
            const s = steps[i]
            const delay = i === 0 ? (s.delayMs || 0) : (steps[i - 1].delayMs || 0)
            setTimeout(() => { try { controller.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: s.text }, finish_reason: null }] }) + '\n\n')) ; i++ ; push() } catch {} }, Math.max(0, s.delayMs || 0))
          } else {
            setTimeout(() => { try { controller.enqueue(encoder.encode('data: [DONE]\n\n')); controller.close() } catch {} }, Math.max(0, steps[steps.length - 1].delayMs || 0))
          }
        }
        push()
      },
    })
    return stream
  }
  page.route('**/chat/completions', (route) => {
    const method = route.request().method()
    if (method === 'OPTIONS') { route.fulfill({ status: 204, headers: CORS, body: '' }); return }
    let req = null; try { req = route.request().postDataJSON() } catch {}
    const streaming = req && (req.stream === true || req.stream === 'true')
    if (streaming) { route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...CORS }, body: makeStream() }); return }
    route.fulfill({ status: 200, headers: { 'content-type': 'application/json', ...CORS }, body: seqJson })
  })
}
