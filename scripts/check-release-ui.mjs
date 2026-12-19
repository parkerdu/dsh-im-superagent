// Run with Playwright (including Chromium) on NODE_PATH. No DWS process, host profile or model.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'

const { chromium } = createRequire(import.meta.url)('playwright')
const vite = await import(createRequire(import.meta.resolve('vitest')).resolve('vite'))
const entry = resolve('release-fixture.tsx')
const bundle = await vite.build({
  configFile: false, logLevel: 'error',
  plugins: [{ name: 'fixture', resolveId: id => id === entry ? entry : undefined, load: id => id === entry ? `
    import { createRoot } from 'react-dom/client'
    import { PanelProvider } from './src/client/provider.tsx'
    import { ImWorkbench } from './src/client/im/im-workbench.tsx'
    import { zh } from './src/client/locales.ts'
    const t = (key, values) => (zh[key] ?? key).replace(/{(\\w+)}/g, (_, k) => values?.[k] ?? '')
    createRoot(document.getElementById('root')).render(
      <PanelProvider t={t}><ImWorkbench channel="dingtalk" pending={2}/></PanelProvider>)
  ` : undefined }],
  build: { write: false, rolldownOptions: { input: entry } },
})
const client = bundle.output.find(asset => asset.type === 'chunk' && asset.isEntry).code
const root = mkdtempSync(join(tmpdir(), 'release-ui-'))
const errors = []
const receivers = new Map()
const account = { profile: 'synthetic', name: '测试账号', userId: 'me', selfOpenDingTalkId: 'D-me', org: '测试' }
const bridge = {
  account: async () => ({ account, loggedIn: true }), directory: async () => [], recentMessages: async () => [], catchUp: async () => {},
  stream(_account, kind, signal, ready, receive) {
    receivers.set(kind, receive)
    ready()
    return once(signal, 'abort')
  },
  async send() { errors.push('Unexpected delivery'); return { state: 'failed' } },
}
let handler, store, service, browser, loader
const server = createServer((req, res) => {
  if (req.url === '/') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end('<!doctype html><style>body{margin:0}#root{display:flex;height:100vh}</style><link rel="icon" href="data:,"><div id="root" class="dt-page dt-page--chat-workspace"></div><script type="module" src="/ui.js"></script>')
  } else if (req.url === '/ui.js') {
    res.setHeader('Content-Type', 'application/javascript')
    res.end(client)
  } else if (req.url === '/orchestrator/api/state') res.end('{"load":{"running":0}}')
  else void handler(req, res)
})
try {
  loader = await vite.createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  const { Store } = await loader.ssrLoadModule('/src/app/store.ts')
  const { DingTalk } = await loader.ssrLoadModule('/src/dingtalk/service.ts')
  const { registerHttp } = await loader.ssrLoadModule('/src/app/http.ts')
  store = new Store(join(root, 'test.sqlite'))
  const generate = async kind => kind === 'draft' ? { text: '下午三点前给你确认。' } : { entries: [] }
  service = new DingTalk(store.db, work => store.atomic(work), bridge, generate, join(root, 'memory'), Date.now, 1000, e => errors.push(e))
  service.start()
  for (let i = 0; i < 200 && service.status().historyIncomplete !== false; i++) await delay(10)
  assert.equal(service.status().connectionState, 'connected')
  for (const [index, name] of ['林夏', '陈明'].entries()) {
    receivers.get('all-direct')({ type: 'user_im_message_receive_o2o_all', conversation_id: 'cid-' + index,
      conversation_title: name, message_id: 'message-' + index, sender: name, sender_open_dingtalk_id: 'D-' + index,
      timestamp: Date.now() + index, content: '请确认今天的安排。' })
  }
  await service.idle()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  const ctx = new Context()
  ctx.reflect.provide('webServer', { host: '127.0.0.1', port, register(route) { handler = route.handler; return () => {} } })
  registerHttp(ctx, { store, dingtalk: service, ready: Promise.resolve() })
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  page.setDefaultTimeout(5000)
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()) })
  page.on('response', res => { if (res.status() >= 400) errors.push(res.status() + ' ' + res.url()) })
  await page.goto('http://127.0.0.1:' + port)
  const button = name => page.getByRole('button', { name, exact: true })
  const confirm = async () => {
    await page.locator('.dt-modal input').check()
    await button('确认开启').click()
  }
  const settings = async () => { await page.locator('.ding-chat-head [aria-label="工作台设置"]').click(); await button('安全与门禁').click() }
  const header = (pressed, text) => page.locator('.dt-auto-pill[aria-pressed="' + pressed + '"]').filter({ hasText: text }).waitFor()
  const visible = async selector => {
    assert.ok(await page.locator(selector).count() > 0)
    const clipped = await page.locator(selector).evaluateAll(nodes => nodes.filter(el => {
      const r = el.getBoundingClientRect()
      return !r.width || !r.height || r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight ||
        [r.top + 3, r.bottom - 3].some(y => !el.contains(document.elementFromPoint(r.x + r.width / 2, y)))
    }).map(el => el.tagName + ' ' + el.textContent))
    assert.deepEqual(clipped, [])
  }
  const shot = async label => {
    if (process.env.UI_SHOTS) await page.screenshot({ path: join(process.env.UI_SHOTS, label + '.png') })
  }
  await page.locator('.ding-conversation').filter({ hasText: '陈明' }).click()
  await header(false, '跟随全局')
  await button('一键放行').click()
  await confirm()
  await header(true, '已开启')
  await settings()
  await page.locator('[aria-label="白名单"]').getByText('陈明').waitFor()
  await page.getByRole('searchbox', { name: '搜索会话' }).fill('林')
  await button('加入黑名单').click()
  await page.locator('[aria-label="黑名单"]').getByText('林夏').waitFor()
  await page.getByRole('switch', { name: '全局一键放行' }).click()
  await confirm()
  await page.locator('.dt-switch[aria-checked=true]').waitFor()
  await visible('.dt-release-link, .dt-release-search input, .dt-release .dt-switch')
  await shot('lists')
  assert.doesNotMatch(await page.locator('.dt-mac-body').innerText(), /cid-|Steward|409|本机同源/)
  await button('移至黑名单').click()
  await header(false, '已禁止')
  await page.locator('.dt-mac-list-row').filter({ hasText: '陈明' }).getByText('移出并放行').click()
  await header(true, '跟随全局')
  await page.locator('.dt-mac-close').click()
  await button('一键放行').click()
  await header(false, '已禁止')
  await settings()
  await page.locator('[aria-label="黑名单"]').getByText('陈明').waitFor()
  await page.locator('.dt-mac-close').click()
  await button('矫正').click()
  assert.equal(await page.locator('.ding-entry textarea').count(), 1)
  assert.equal(await page.locator('.ding-entry button').count(), 2)
  assert.equal(await page.locator('.ding-entry input, .ding-entry [role=radio], .ding-entry select').count(), 0)
  for (const [width, height] of [[1280, 800], [960, 680]]) {
    await page.setViewportSize({ width, height })
    await delay(250)
    await visible('.ding-entry textarea, .ding-entry button, .dt-auto-pill')
    await shot('correction-' + width)
  }
  const feedback = '先说结论，再给出时间。'
  await page.locator('.ding-entry textarea').fill(feedback)
  await button('提交并重拟').click()
  await page.getByText('已记入长期记忆', { exact: false }).first().waitFor()
  await service.idle()
  assert.equal(service.memories.listEntries()[0].text, feedback)
  assert.equal(service.messages('cid-1', account.profile).drafts.at(-1).revision, 2)
  assert.deepEqual(errors, [])
  console.log('PASS Chromium ' + browser.version() + ' · header/list sync, global override, correction at 1280×800 and 960×680, zero errors or deliveries')
} finally {
  if (errors.length) console.error(errors)
  await browser?.close()
  if (server.listening) await new Promise(resolve => server.close(resolve))
  await service?.stop()
  store?.close()
  await loader?.close()
  rmSync(root, { recursive: true, force: true })
}
