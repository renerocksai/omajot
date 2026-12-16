// Browser end-to-end test against the real hub: two isolated Chromium
// profiles (desktop + phone-sized) sync notes, patches, pasted images and
// HTML, checkboxes and undo; then the hub is stopped and the phone reloads
// offline from the service worker.
//
//   zig build && zig build wasm && npm run build && npm run e2e
//
// Env: CHROMIUM (default /usr/bin/chromium), SHOTS (screenshot dir, default
// ./test/shots), HEADFUL=1 to watch.
import puppeteer from 'puppeteer-core'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const root = new URL('../..', import.meta.url).pathname
const port = 8700 + Math.floor(Math.random() * 200)
const base = `http://127.0.0.1:${port}/`
const shots = process.env.SHOTS || new URL('./shots', import.meta.url).pathname
await mkdir(shots, { recursive: true })
const data = await mkdtemp(join(tmpdir(), 'omajot-e2e-'))

let hub
function startHub() {
  hub = spawn(join(root, 'zig-out/bin/omajot'), ['hub', '--port', String(port), '--data', data, '--no-auth', '--web', join(root, 'web/dist')],
    { stdio: ['ignore', 'pipe', 'pipe'] })
  return new Promise((resolve, reject) => {
    const onData = (d) => { if (String(d).includes('READY')) resolve() }
    hub.stdout.on('data', onData)
    hub.stderr.on('data', onData)
    hub.on('exit', (code) => reject(new Error('hub exited ' + code)))
  })
}
function stopHub() {
  if (!hub || hub.exitCode !== null) return Promise.resolve()
  hub.removeAllListeners('exit')
  const exited = new Promise(r => hub.once('exit', r))
  hub.kill('SIGTERM')
  return exited
}

const t0 = Date.now()
let watchdog = null
const step = (name) => {
  console.log(`• [${((Date.now() - t0) / 1000).toFixed(1)}s] ${name}`)
  clearTimeout(watchdog)
  watchdog = setTimeout(async () => {
    console.error('WATCHDOG: step stalled for 45 s:', name)
    for (const [n, page] of Object.entries(pages)) {
      const info = await Promise.race([page.evaluate(() => ({ view: document.querySelector('.app')?.dataset.view,
        sync: window.omajot?.state.sync, sw: !!navigator.serviceWorker.controller, ready: document.readyState })),
        new Promise(r => setTimeout(() => r('evaluate timed out'), 3000))]).catch(e => String(e))
      console.error('  ', n, JSON.stringify(info))
    }
  }, 45000)
  watchdog.unref()
}
const wait = (page, fn, arg, timeout = 8000) => page.waitForFunction(fn, { timeout, polling: 50 }, arg)
const settled = (page) => wait(page, () => window.omajot?.replica.pendingOps.length === 0 && window.omajot.state.sync?.pending === 0 && window.omajot.state.sync.state === 'online')
const docText = () => window.omajot.editor.view.state.doc.toString()
const editorText = (page) => page.evaluate(docText)
// Views slide in over 300 ms; tap only once they have arrived, as a person would.
const view = async (page, v) => { await wait(page, (x) => document.querySelector('.app').dataset.view === x, v); await new Promise(r => setTimeout(r, 350)) }
const shot = (page, name) => page.screenshot({ path: join(shots, name + '.png') })

const pages = {}
await startHub()
const browser = await puppeteer.launch({
  executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
  headless: !process.env.HEADFUL,
  args: ['--no-first-run', '--no-default-browser-check'],
})
try {
  const desktop = await (await browser.createBrowserContext()).newPage()
  await desktop.setViewport({ width: 1280, height: 800 })
  const phone = await (await browser.createBrowserContext()).newPage()
  await phone.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
  for (const p of [desktop, phone]) p.on('pageerror', e => console.error('pageerror:', e.message))
  Object.assign(pages, { desktop, phone })

  step('both devices load the app with core.wasm')
  await desktop.goto(base)
  await phone.goto(base)
  await wait(desktop, () => window.omajot?.replica.engine.kind === 'wasm')
  await wait(phone, () => window.omajot?.replica.engine.kind === 'wasm')

  step('on localhost the phone button explains instead of showing a useless QR code; Esc closes it')
  await desktop.click('.p-folders [data-act="phone"]')
  await desktop.waitForSelector('.qr-modal .qr-warning')
  const invite = await desktop.evaluate(() => ({
    svg: !!document.querySelector('.qr-modal svg.qr-code'),
    warning: document.querySelector('.qr-warning').textContent,
    steps: document.querySelectorAll('.qr-steps li').length,
    expected: window.omajot.replica.request('invite', {}).steps.length,
    loopback: window.omajot.replica.request('qr', { text: location.origin + '/' }).loopback,
  }))
  assert.equal(invite.loopback, true, 'the engine flags 127.0.0.1 as loopback')
  assert.equal(invite.svg, false, 'no QR code for an address a phone cannot open')
  assert.ok(invite.warning.includes(await desktop.evaluate(() => location.origin)), 'names the address')
  assert.equal(invite.steps, invite.expected, 'shows every invitation step from the engine')
  await shot(desktop, 'desktop-qr')
  await desktop.keyboard.press('Escape')
  await wait(desktop, () => !document.querySelector('.modal-root.open'))

  step('desktop creates a note and types')
  await desktop.click('.p-list [data-act="new-note"]')
  await desktop.waitForSelector('.cm-content:focus')
  await desktop.keyboard.type('Shopping list\nmilk #groceries\n- [ ] eggs')
  await settled(desktop)
  assert.equal(await editorText(desktop), 'Shopping list\nmilk #groceries\n- [ ] eggs')
  const head = await desktop.evaluate(() => window.omajot.state.sync.head)
  assert.ok(head <= 4, `typing is coalesced into few batches (head ${head})`)

  step('phone sees it in the list and in the #groceries tag')
  await wait(phone, () => document.querySelector('.p-list .ntitle')?.textContent.includes('Shopping list'))
  await shot(phone, 'phone-list')

  step('phone: pulling down the list syncs; the app itself does not move')
  const listBox = await phone.$eval('.notes.scroll', el => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + 40 } })
  const appTop = () => phone.evaluate(() => document.querySelector('.app').getBoundingClientRect().top)
  const topBefore = await appTop()
  const cycles = () => phone.evaluate(() => window.omajot.replica.sync.cycles || 0)
  await phone.evaluate(() => {
    const s = window.omajot.replica.sync
    const kick = s.kick.bind(s)
    s.cycles = 0
    s.kick = () => { s.cycles++; return kick() }
  })
  await phone.touchscreen.touchStart(listBox.x, listBox.y)
  for (let dy = 10; dy <= 120; dy += 10) await phone.touchscreen.touchMove(listBox.x, listBox.y + dy)
  assert.equal(await phone.$eval('.ptr', el => el.textContent), 'Release to sync')
  await phone.touchscreen.touchEnd()
  await wait(phone, () => ['Up to date', 'Syncing…'].includes(document.querySelector('.ptr').textContent))
  assert.ok((await cycles()) >= 1, 'the pull ran a sync')
  assert.equal(await appTop(), topBefore, 'the app did not move')
  await phone.click('.p-list .back')
  await view(phone, 'folders')
  assert.ok(await phone.$eval('.tags', el => el.textContent.includes('#groceries')))
  await new Promise(r => setTimeout(r, 400))
  await shot(phone, 'phone-folders')
  await phone.click('.p-folders [data-act="phone"]')
  await phone.waitForSelector('.qr-modal .qr-steps')
  assert.ok(await phone.$eval('.qr-modal', el => el.getBoundingClientRect().right <= innerWidth), 'fits the phone screen')
  await shot(phone, 'phone-qr')
  await phone.mouse.click(8, 8)
  await wait(phone, () => !document.querySelector('.modal-root.open'))
  await phone.$$eval('.chip', els => els.find(e => e.textContent.includes('#groceries')).click())
  await view(phone, 'list')

  step('phone opens the note; desktop appends; the phone receives the patch')
  await phone.click('.p-list .nrow')
  await view(phone, 'editor')
  await desktop.keyboard.type('\nbread') // Enter continues the checklist
  await wait(phone, () => window.omajot.editor.view.state.doc.toString().includes('bread'))

  step('concurrent edits on both devices converge')
  await phone.evaluate(() => { const v = window.omajot.editor.view; v.focus(); v.dispatch({ selection: { anchor: 0 } }) })
  await phone.keyboard.type('Weekly ')
  await desktop.keyboard.type('\ncoffee')
  await settled(desktop); await settled(phone)
  await wait(phone, () => window.omajot.editor.view.state.doc.toString().includes('coffee'))
  await wait(desktop, () => window.omajot.editor.view.state.doc.toString().startsWith('Weekly '))
  const merged = 'Weekly Shopping list\nmilk #groceries\n- [ ] eggs\n- [ ] bread\n- [ ] coffee'
  assert.equal(await editorText(desktop), merged)
  assert.equal(await editorText(phone), merged)

  step('undo on the phone reverts only the phone\'s own typing')
  await phone.keyboard.down('Control'); await phone.keyboard.press('z'); await phone.keyboard.up('Control')
  const afterUndo = await editorText(phone)
  assert.ok(!afterUndo.startsWith('Weekly'), 'own edit undone: ' + JSON.stringify(afterUndo))
  assert.ok(afterUndo.includes('coffee') && afterUndo.includes('bread'), 'remote edits kept')
  await settled(phone)
  await wait(desktop, () => window.omajot.editor.view.state.doc.toString().startsWith('Shopping'))
  await shot(phone, 'phone-editor')

  step('desktop pastes an image: stored, uploaded, previewed; the phone loads it from the hub')
  const png = await desktop.evaluate(async () => {
    const c = new OffscreenCanvas(64, 40)
    const g = c.getContext('2d')
    g.fillStyle = '#f5b400'; g.fillRect(0, 0, 64, 40); g.fillStyle = '#333'; g.fillRect(8, 8, 20, 20)
    const blob = await c.convertToBlob({ type: 'image/png' })
    const dt = new DataTransfer()
    dt.items.add(new File([blob], 'shot.png', { type: 'image/png' }))
    const v = window.omajot.editor.view
    v.dispatch({ selection: { anchor: v.state.doc.length } })
    v.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    return blob.size
  })
  assert.ok(png > 0)
  await wait(desktop, () => /!\[shot\]\(attachments\/[0-9a-f]{64}\.png\)/.test(window.omajot.editor.view.state.doc.toString()))
  await settled(desktop)
  const name = /attachments\/([0-9a-f]{64}\.png)/.exec(await editorText(desktop))[1]
  assert.equal((await fetch(base + 'api/blobs/' + name)).status, 200)

  step('desktop pastes HTML (Chromium shape) and gets markdown')
  await desktop.evaluate(() => {
    const dt = new DataTransfer()
    dt.setData('text/html', '<p style="color:red">A <b>bold</b> <a href="https://example.com">link</a></p><ul><li><input type="checkbox" checked> done</li></ul>')
    dt.setData('text/plain', 'A bold link')
    const v = window.omajot.editor.view
    v.dispatch({ selection: { anchor: v.state.doc.length } })
    v.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  })
  await wait(desktop, () => window.omajot.editor.view.state.doc.toString().includes('A **bold** [link](https://example.com)\n\n- [x] done'))
  assert.match(await editorText(desktop), /coffee\n\n!\[shot\]\(attachments\/[0-9a-f]{64}\.png\)\nA \*\*bold\*\*/, 'block pastes sit on their own lines')
  await wait(desktop, () => document.querySelector('.cm-content img.cm-image')?.naturalWidth === 64)

  step('split preview renders the image and a clickable checkbox that edits the source')
  await desktop.evaluate(() => { while (document.querySelector('.app').dataset.mode !== 'split') document.querySelector('.p-editor .actions [data-act="mode"]').click() })
  await wait(desktop, () => document.querySelector('.preview img')?.complete && document.querySelector('.preview img').naturalWidth === 64)
  await desktop.click('.preview input.task:not([checked])')
  await wait(desktop, () => window.omajot.editor.view.state.doc.toString().includes('- [x] eggs'))
  await settled(desktop)
  await shot(desktop, 'desktop-split')
  await wait(phone, () => window.omajot.editor.view.state.doc.toString().includes('- [x] eggs'))
  step('tapping a checkbox in the phone editor toggles it and syncs')
  await wait(phone, () => document.querySelectorAll('.cm-content .cm-task').length === 4)
  const tapBox = await phone.evaluate(() => {
    const box = [...document.querySelectorAll('.cm-content .cm-task')].find(b => b.closest('.cm-line').textContent.includes('bread'))
    const r = box.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })
  await phone.touchscreen.tap(tapBox.x, tapBox.y)
  await wait(phone, () => window.omajot.editor.view.state.doc.toString().includes('- [x] bread'))
  await wait(desktop, () => window.omajot.editor.view.state.doc.toString().includes('- [x] bread'))
  await phone.evaluate(() => document.querySelector('.toolbar [data-act="mode"]').click())
  await wait(phone, () => document.querySelector('.preview img')?.naturalWidth === 64)
  await shot(phone, 'phone-preview')

  step('folders: create, move the note, pin')
  await desktop.click('[data-act="new-folder"]')
  await desktop.waitForSelector('.modal-input')
  await desktop.keyboard.type('Household')
  await desktop.keyboard.press('Enter')
  await wait(desktop, () => document.querySelector('.list-title').textContent === 'Household')
  await desktop.click('.frow[data-src*="all"]')
  await wait(desktop, () => document.querySelector('.list-title').textContent === 'All Notes' && !!document.querySelector('.p-list .nrow'))
  await desktop.click('.p-list .nrow')
  await desktop.click('.p-editor [data-act="move"]')
  await desktop.waitForSelector('.modal-buttons button')
  await desktop.$$eval('.modal-buttons button', bs => bs.find(b => b.textContent.includes('Household')).click())
  await desktop.click('.p-editor [data-act="pin"]')
  await settled(desktop)
  await wait(phone, () => [...window.omajot.state.notes.values()].some(n => n.pinned && n.folder && window.omajot.state.folders.some(f => f.id === n.folder && f.name === 'Household')))
  await shot(desktop, 'desktop-three-columns')

  step('the status line opens Sync and storage; the app asked to keep its storage')
  await desktop.click('.status')
  await desktop.waitForSelector('.status-modal')
  await shot(desktop, 'desktop-status')
  const statusText = await desktop.$eval('.status-modal', el => el.textContent)
  if (!/Sync:/.test(statusText) || !/This device:/.test(statusText)) throw new Error('status dialog: ' + statusText)
  const kept = await desktop.evaluate(() => window.omajot.state.storage)
  if (!['persisted', 'best-effort', 'unknown'].includes(kept)) throw new Error('storage state: ' + kept)
  step('  storage: ' + kept)
  await desktop.click('.status-modal [data-cancel]')
  await wait(desktop, () => !document.querySelector('.status-modal'))

  step('phone: a hung upload releases pull-to-refresh and foreground resume preserves the edit')
  await phone.evaluate(() => document.querySelector('.toolbar [data-act="mode"]').click())
  await wait(phone, () => document.querySelector('.app').dataset.mode === 'edit')
  await phone.evaluate(() => {
    const sync = window.omajot.replica.sync
    const fetch = sync.fetch
    window.holdUpload = true
    window.heldUploads = 0
    sync.requestTimeoutMs = 10000
    sync.fetch = (url, init) => {
      if (window.holdUpload && init?.method === 'POST') {
        window.heldUploads++
        return new Promise(() => {}) // model a suspended phone transport, even ignoring abort
      }
      return fetch(url, init)
    }
  })
  await phone.click('.cm-content')
  await phone.keyboard.down('Control')
  await phone.keyboard.press('End')
  await phone.keyboard.up('Control')
  await phone.keyboard.type('\nResume regression item')
  await wait(phone, () => window.heldUploads > 0 && window.omajot.replica.sync.pending > 0)
  await phone.evaluate(() => document.querySelector('.p-editor .back').click())
  await view(phone, 'list')
  await phone.evaluate(() => { window.omajot.replica.sync.requestTimeoutMs = 200 })
  const retryBox = await phone.$eval('.notes.scroll', el => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + 40 } })
  await phone.touchscreen.touchStart(retryBox.x, retryBox.y)
  for (let dy = 10; dy <= 120; dy += 10) await phone.touchscreen.touchMove(retryBox.x, retryBox.y + dy)
  await phone.touchscreen.touchEnd()
  await wait(phone, () => document.querySelector('.ptr').textContent.startsWith('Offline'))
  assert.ok(await phone.evaluate(async () => (await window.omajot.replica.store.listOutbox()).length > 0), 'offline edit stays durable')
  await phone.evaluate(() => {
    window.holdUpload = false
    window.omajot.replica.sync.requestTimeoutMs = 15000
    document.dispatchEvent(new Event('visibilitychange')) // foregrounded while navigator.onLine stayed true
  })
  await settled(phone)
  await wait(desktop, () => window.omajot.editor.view.state.doc.toString().includes('Resume regression item'))
  assert.equal((await editorText(desktop)).split('Resume regression item').length - 1, 1, 'the recovered edit appears exactly once')
  await wait(phone, () => !document.querySelector('.ptr').classList.contains('on'))
  await phone.touchscreen.touchStart(retryBox.x, retryBox.y)
  for (let dy = 10; dy <= 120; dy += 10) await phone.touchscreen.touchMove(retryBox.x, retryBox.y + dy)
  await phone.touchscreen.touchEnd()
  await wait(phone, () => document.querySelector('.ptr').textContent === 'Up to date')
  await shot(phone, 'phone-sync-recovered')

  step('hub goes away: the phone reloads offline from the service worker')
  await phone.evaluate(() => navigator.serviceWorker.ready)
  await phone.reload()
  await wait(phone, () => !!navigator.serviceWorker.controller && window.omajot?.state.notes.size > 0)
  await stopHub()
  step('  hub stopped; reloading the phone')
  await phone.reload({ waitUntil: 'domcontentloaded' })
  step('  reloaded')
  await wait(phone, () => window.omajot?.state.notes.size > 0 && document.querySelector('.p-list .ntitle')?.textContent.includes('Shopping'))
  await wait(phone, () => window.omajot.state.sync?.state === 'offline', null, 15000)
  await phone.click('.p-list [data-act="new-note"]')
  await phone.waitForSelector('.cm-content:focus')
  await phone.keyboard.type('Written offline')
  await wait(phone, () => window.omajot.state.sync.pending > 0)
  await phone.evaluate(() => document.querySelector('.p-editor .back').click())
  await new Promise(r => setTimeout(r, 400))
  await shot(phone, 'phone-offline')

  step('hub is back: the offline note reaches the desktop')
  await startHub()
  await phone.evaluate(() => window.omajot.replica.sync.online())
  await wait(phone, () => window.omajot.state.sync.pending === 0, null, 20000)
  await wait(desktop, () => [...window.omajot.state.notes.values()].some(n => n.title === 'Written offline'), null, 40000)

  step('a second tab waits for the replica lock, can take over, and the first tab steps back')
  const tab2 = await desktop.browserContext().newPage()
  await tab2.setViewport({ width: 1280, height: 800 })
  await tab2.goto(base)
  await wait(tab2, () => document.querySelector('.blocker')?.textContent.includes('open in another tab'))
  assert.equal(await tab2.evaluate(() => !!window.omajot), false, 'no second instance started')
  await tab2.click('.blocker button')
  await wait(tab2, () => window.omajot?.state.notes.size > 0 && !document.querySelector('.blocker'))
  await wait(desktop, () => document.querySelector('.blocker')?.textContent.includes('now open in another'))
  await shot(tab2, 'desktop-second-tab')

  step('a CRLF note keeps its deliberate list gap, code examples and exact task offsets')
  const body = 'List 🎉\r\n```md\r\n- [ ] example\r\n```\r\n- [ ] first\r\n\r\n- [x] second'
  const id = await tab2.evaluate(text => window.omajot.replica.request('create', { folder: null, text }).note, body)
  await tab2.waitForSelector(`.nrow[data-id="${id}"]`)
  await tab2.click(`.nrow[data-id="${id}"]`)
  await wait(tab2, id => window.omajot.editor.note === id, id)
  await tab2.evaluate(() => {
    while (document.querySelector('.app').dataset.mode !== 'split') document.querySelector('.p-editor .actions [data-act="mode"]').click()
  })
  await wait(tab2, () => document.querySelector('.preview')?.textContent.includes('second'))
  assert.equal(await tab2.$$eval('.cm-task', boxes => boxes.length), 2)
  assert.equal(await tab2.$$eval('.preview input.task', boxes => boxes.length), 2)
  await tab2.evaluate(() => window.omajot.editor.focus(true))
  await tab2.keyboard.down('Control'); await tab2.keyboard.press('a'); await tab2.keyboard.up('Control')
  await tab2.keyboard.press('Backspace')
  assert.equal(await editorText(tab2), '')
  await tab2.keyboard.down('Control'); await tab2.keyboard.press('z'); await tab2.keyboard.up('Control')
  assert.equal(await editorText(tab2), body.replaceAll('\r\n', '\n'))
  await wait(tab2, () => document.querySelectorAll('.preview input.task').length === 2)
  await tab2.click('.preview input.task:not([checked])')
  const checked = body.replace('[ ] first', '[x] first')
  const displayed = checked.replaceAll('\r\n', '\n')
  assert.equal(await editorText(tab2), displayed)
  await tab2.evaluate(() => window.omajot.editor.focus(true))
  await tab2.keyboard.press('Enter')
  assert.equal(await editorText(tab2), displayed + '\n- [ ] ')
  await tab2.keyboard.press('Enter')
  assert.equal(await editorText(tab2), displayed + '\n')
  await tab2.keyboard.down('Control'); await tab2.keyboard.press('z'); await tab2.keyboard.up('Control')
  assert.equal(await editorText(tab2), displayed + '\n- [ ] ')
  await tab2.keyboard.type('third')
  await settled(tab2)
  const syncedHead = await tab2.evaluate(() => window.omajot.state.sync.head)
  await wait(phone, head => window.omajot.state.sync.head >= head, syncedHead)
  const saved = await phone.evaluate(note => {
    const { replica } = window.omajot
    const { text } = replica.request('open', { note })
    replica.request('close', { note })
    return text
  }, id)
  assert.equal(saved, checked + '\r\n- [ ] third', 'the other replica received the exact Markdown')

  step('a list pasted into a fresh bullet replaces the marker without adding gaps')
  await tab2.keyboard.press('Enter')
  await tab2.evaluate(() => {
    const dt = new DataTransfer()
    dt.setData('text/html', '<ul><li>four</li><li>five</li></ul>')
    window.omajot.editor.view.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  })
  assert.equal(await editorText(tab2), displayed + '\n- [ ] third\n- four\n- five')
  for (const type of ['text/markdown', 'text/plain']) {
    await tab2.keyboard.press('Enter')
    await tab2.evaluate(type => {
      const dt = new DataTransfer()
      dt.setData(type, '- six\r\n- seven')
      window.omajot.editor.view.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    }, type)
    assert.equal(await editorText(tab2), displayed + '\n- [ ] third\n- four\n- five\n- six\n- seven', type)
    await tab2.keyboard.down('Control'); await tab2.keyboard.press('z'); await tab2.keyboard.up('Control')
    assert.equal(await editorText(tab2), displayed + '\n- [ ] third\n- four\n- five\n- ')
    await tab2.keyboard.down('Control'); await tab2.keyboard.press('z'); await tab2.keyboard.up('Control')
  }

  step('leaving a quoted list removes each empty marker in place')
  await tab2.keyboard.press('Enter')
  await tab2.keyboard.press('Enter')
  await tab2.keyboard.type('> - first')
  const quoted = await editorText(tab2)
  assert.ok(quoted.endsWith('\n> - first'))
  for (const marker of ['> - ', '> ', '']) {
    await tab2.keyboard.press('Enter')
    assert.equal(await editorText(tab2), quoted + '\n' + marker)
  }
  await tab2.keyboard.down('Control'); await tab2.keyboard.press('z'); await tab2.keyboard.up('Control')
  assert.equal(await editorText(tab2), quoted + '\n> ')
  await tab2.keyboard.press('Backspace')
  assert.equal(await editorText(tab2), quoted + '\n')

  step('desktop and phone keep tight rows, one deliberate gap, and a visible empty bullet')
  const rows = '- alpha\n- beta\n\n- gamma\n- delta'
  const note = await tab2.evaluate(text => window.omajot.replica.request('create', { text }).note, rows)
  const selector = '.nrow[data-id="' + note + '"]'
  await tab2.waitForSelector(selector)
  await tab2.locator(selector).click()
  await tab2.evaluate(() => window.omajot.editor.focus(true))
  await tab2.keyboard.press('Enter')
  assert.equal(await editorText(tab2), rows + '\n- ')
  // Clicking the selected row must not discard the editor's undo history.
  await tab2.locator(selector).click()
  await tab2.evaluate(() => window.omajot.editor.focus(true))
  await tab2.keyboard.down('Control'); await tab2.keyboard.press('z'); await tab2.keyboard.up('Control')
  assert.equal(await editorText(tab2), rows)
  await tab2.keyboard.press('Enter')
  await settled(tab2)
  await phone.waitForSelector(selector)
  await phone.locator(selector).click()
  await view(phone, 'editor')
  await wait(phone, expected => window.omajot.editor.text === expected, rows + '\n- ')
  if (await phone.$eval('.app', el => el.dataset.mode === 'edit')) await phone.tap('.toolbar [data-act="mode"]')
  for (const [label, page] of [['desktop', tab2], ['phone', phone]]) {
    await wait(page, () => document.querySelectorAll('.preview li').length === 5)
    const rects = await page.$$eval('.preview li', items => items.map(el => {
      const { top, bottom, height } = el.getBoundingClientRect()
      return { top, bottom, height }
    }))
    for (const [i, rect] of rects.entries()) {
      assert.ok(rect.height > 0 && Math.abs(rect.height - rects[0].height) < 1, label + ' item height ' + i)
      if (i) {
        const gap = rect.top - rects[i - 1].bottom
        assert.ok(i === 2 ? gap > 5 : Math.abs(gap) < 1, label + ' gap ' + i + ': ' + gap)
      }
    }
    await shot(page, label + '-list-spacing')
  }
  await phone.tap('.toolbar [data-act="mode"]')
  await phone.evaluate(() => window.omajot.editor.focus(true))
  await phone.keyboard.press('Enter')
  assert.equal(await editorText(phone), rows + '\n')
  await wait(tab2, expected => window.omajot.editor.text === expected, rows + '\n')

  step('a stale preview cannot toggle a different task after an edit')
  await tab2.evaluate(() => {
    const editor = window.omajot.editor
    editor.edit({ pos: 0, del: editor.text.length, ins: '- [ ] old' })
  })
  await wait(tab2, () => document.querySelector('.preview input.task') && document.querySelector('.preview').textContent.includes('old'))
  const afterClick = await tab2.evaluate(() => {
    const editor = window.omajot.editor
    editor.edit({ pos: 0, del: 0, ins: '- [ ] new\n' })
    document.querySelector('.preview input.task').click()
    return editor.text
  })
  assert.equal(afterClick, '- [ ] new\n- [ ] old')
  await tab2.click('.preview input.task')
  assert.equal(await editorText(tab2), '- [x] new\n- [ ] old')
  await settled(tab2)

  step('an attachment that finishes after switching notes never lands in the new note')
  await tab2.evaluate(() => {
    const file = new File(['slow'], 'slow.txt', { type: 'text/plain' })
    const pending = new Promise(resolve => { window.finishRead = resolve })
    file.arrayBuffer = async () => { await pending; return Blob.prototype.arrayBuffer.call(file) }
    window.pendingPaste = window.omajot.editor.insertFiles([file])
  })
  await tab2.click('.p-list [data-act="new-note"]')
  await tab2.waitForSelector('.cm-content:focus')
  await tab2.keyboard.type('Separate note')
  await tab2.evaluate(async () => { window.finishRead(); await window.pendingPaste })
  assert.equal(await editorText(tab2), 'Separate note')

  step('switching modes and resizing preserve typing, and task clicks have their own undo')
  const modeButton = '.p-editor .actions [data-act="mode"]'
  const shortcut = async key => {
    await tab2.keyboard.down('Control')
    await tab2.keyboard.press(key)
    await tab2.keyboard.up('Control')
  }
  const task = '- [ ] try `code`'
  await tab2.click('.p-list [data-act="new-note"]')
  await tab2.waitForSelector('.cm-content:focus')
  await tab2.keyboard.type(task)
  if (await tab2.$eval('.app', el => el.dataset.mode === 'edit')) await tab2.click(modeButton)
  await tab2.click(modeButton)
  assert.equal(await tab2.$eval('.app', el => el.dataset.mode), 'preview')
  await tab2.click('.preview input.task')
  assert.equal(await editorText(tab2), task.replace('[ ]', '[x]'))
  await shortcut('z')
  assert.equal(await editorText(tab2), task)
  await shortcut('y')
  assert.equal(await editorText(tab2), task.replace('[ ]', '[x]'))
  await shortcut('z')
  await tab2.click(modeButton) // preview → edit
  await tab2.keyboard.press('Enter')
  assert.equal(await editorText(tab2), task + '\n- [ ] ')
  await tab2.click(modeButton) // edit → split
  await tab2.keyboard.type('next')
  await tab2.setViewport({ width: 700, height: 800 })
  await wait(tab2, () => window.omajot.state.mode === 'edit')
  await tab2.keyboard.type(' item')
  await tab2.setViewport({ width: 1280, height: 800 })
  await wait(tab2, () => window.omajot.state.mode === 'split')
  assert.equal(await tab2.evaluate(() => localStorage.getItem('omajot.mode')), 'split')
  const typed = task + '\n- [ ] next item'
  assert.equal(await editorText(tab2), typed)
  await wait(tab2, () => document.querySelector('.preview').textContent.includes('next item'))
  await tab2.click('.preview input.task')
  await shortcut('z')
  assert.equal(await editorText(tab2), typed)

  step('phone preview → edit accepts the very next key at the saved cursor')
  await phone.tap('.toolbar [data-act="new-note"]')
  await phone.waitForSelector('.cm-content:focus')
  await phone.keyboard.type('- phone')
  await phone.tap('.toolbar [data-act="mode"]')
  assert.equal(await phone.$eval('.app', el => el.dataset.mode), 'preview')
  await phone.tap('.toolbar [data-act="mode"]')
  await phone.keyboard.press('Enter')
  assert.equal(await editorText(phone), '- phone\n- ')
  await settled(phone)
  await settled(tab2)

  console.log('E2E PASS; screenshots in', shots)
} catch (e) {
  for (const [name, page] of Object.entries(pages)) {
    await shot(page, 'FAIL-' + name).catch(() => {})
    const info = await page.evaluate(() => ({
      view: document.querySelector('.app')?.dataset.view, current: window.omajot?.state.current,
      sync: window.omajot?.state.sync, text: window.omajot?.editor?.view.state.doc.toString(),
      notes: window.omajot && [...window.omajot.state.notes.values()].map(n => n.title),
    })).catch(err => String(err))
    console.error('FAIL state', name, JSON.stringify(info))
  }
  throw e
} finally {
  await browser.close()
  await stopHub().catch(() => {})
  await rm(data, { recursive: true, force: true })
}
