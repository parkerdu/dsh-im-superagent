import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { PINNED_DSH_VERSION, configureModel, upgradeRuntimeHost } from './dsh-im-superagent-model.mjs'

const rootDir = resolve(import.meta.dirname, '..')
const hostScript = join(rootDir, 'scripts', 'dsh-im-superagent-host.mjs')
const profileName = 'im-superagent'
const syntheticProfile = 'corp-live-test:user-live-self'
const requiredPhrase = '如需调整请随时告知'
const requiredRoom = '云端-301'
const correctionText = `以后所有会议确认回复必须末尾附带「${requiredPhrase}」，并且写明会议室「${requiredRoom}」。`

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(error => error ? reject(error) : resolvePort(port))
    })
  })
}

function writeStubDws(cliPath, inboundPath, sendLogPath) {
  const source = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const inbound = ${JSON.stringify(inboundPath)}
const sendLog = ${JSON.stringify(sendLogPath)}
const profile = ${JSON.stringify(syntheticProfile)}
const joined = args.join(' ')
const out = value => process.stdout.write(JSON.stringify(value) + '\\n')
if (joined.includes('+messages-send') || joined.includes('+messages-reply') || joined.includes('+chat-create')) {
  appendFileSync(sendLog, JSON.stringify({ at: Date.now(), args }) + '\\n')
  process.exit(99)
}
if (joined.includes('profile list')) {
  out({ currentProfile: profile, profiles: [{ profile, corpId: 'corp-live-test', userId: 'user-live-self', userName: 'LiveTester', corpName: 'LiveOrg', isCurrent: true }] })
  process.exit(0)
}
if (joined.includes('auth status')) {
  out({ authenticated: true, token_valid: true, corp_id: 'corp-live-test', user_id: 'user-live-self' })
  process.exit(0)
}
if (joined.includes('contact user get-self')) {
  out({ result: [{ orgEmployeeModel: { corpId: 'corp-live-test', userId: 'user-live-self', orgUserName: 'LiveTester', orgName: 'LiveOrg', openDingTalkId: 'D-live-self' } }] })
  process.exit(0)
}
if (joined.includes('message list-mentions')) { out({ result: { conversationMessagesList: [], hasMore: false }, complete: true }); process.exit(0) }
if (joined.includes('+recent-conversations')) { out({ conversations: [], complete: true, failures: [] }); process.exit(0) }
if (joined.includes('+chat-list')) { out({ chats: [], failures: [] }); process.exit(0) }
if (joined.includes('+chat-messages') || joined.includes('message list')) { out({ messages: [], complete: true, failures: [] }); process.exit(0) }
if (joined.includes('event +listen-im')) {
  const kindIndex = args.indexOf('--kind')
  const kind = kindIndex >= 0 ? args[kindIndex + 1] : ''
  process.stderr.write('[event] ready\\n')
  let sent = 0
  const pump = () => {
    if (kind !== 'all-direct' || !existsSync(inbound)) return
    const lines = readFileSync(inbound, 'utf8').split('\\n').filter(Boolean)
    while (sent < lines.length) process.stdout.write(lines[sent++] + '\\n')
  }
  pump()
  const timer = setInterval(pump, 100)
  process.stdin.resume()
  const stop = () => { clearInterval(timer); process.exit(0) }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
} else {
  out({ ok: true })
}
`
  writeFileSync(cliPath, source, { mode: 0o700 })
}

function readUnixLine(socketPath) {
  return new Promise((resolveLine, reject) => {
    const client = createConnection(socketPath)
    let data = ''
    client.setEncoding('utf8')
    client.on('data', chunk => { data += chunk })
    client.on('end', () => resolveLine(data.trim()))
    client.on('error', reject)
  })
}

function walkFiles(dir, base = dir, out = new Map()) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, base, out)
    else if (entry.isFile() && !entry.name.startsWith('.ledger.sqlite')) out.set(relative(base, full), readFileSync(full, 'utf8'))
  }
  return out
}

function diffSnapshots(before, after) {
  const changes = []
  for (const [file, content] of after.entries()) {
    const previous = before.get(file)
    if (previous === content) continue
    const prevLines = previous ? previous.split('\n') : []
    const nextLines = content.split('\n')
    const added = nextLines.filter(line => !prevLines.includes(line))
    changes.push({ file, beforeBytes: previous ? Buffer.byteLength(previous) : 0, afterBytes: Buffer.byteLength(content), added })
  }
  return changes
}

async function authenticateHost(browserSocketPath, origin) {
  const entryUrl = await readUnixLine(browserSocketPath)
  assert.ok(entryUrl.startsWith(origin + '/'), 'unexpected authenticated entry URL')
  const response = await fetch(entryUrl, { redirect: 'manual', signal: AbortSignal.timeout(10_000) })
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean)
  const cookieHeader = cookies.map(entry => entry.split(';')[0]).filter(Boolean).join('; ')
  assert.ok(cookieHeader, 'DSH login exchange did not set a session cookie')
  return cookieHeader
}

async function api(origin, cookie, path, method = 'GET', body) {
  const response = await fetch(`${origin}/orchestrator/api/${path}`, {
    method,
    signal: AbortSignal.timeout(30_000),
    redirect: 'error',
    headers: {
      'x-orchestrator-request': '1',
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await response.text()
  let value
  try { value = JSON.parse(text) } catch { value = text }
  return { status: response.status, value }
}

async function waitForDraft(origin, cookie, conversationId, minRevision, timeoutMs = 90_000) {
  const started = Date.now()
  const deadline = started + timeoutMs
  let sawGenerating = false
  while (Date.now() < deadline) {
    const res = await api(origin, cookie, `dingtalk/conversations/${encodeURIComponent(conversationId)}/messages?profile=${encodeURIComponent(syntheticProfile)}`)
    if (res.status === 200 && Array.isArray(res.value?.drafts)) {
      const draft = res.value.drafts.find(item => item.revision >= minRevision)
      if (draft) {
        if (draft.state === 'generating' || draft.state === 'regenerating') sawGenerating = true
        if (['pending_review', 'stale_pending', 'blocked_for_review', 'generation_failed', 'ask_owner', 'no_reply'].includes(draft.state)) {
          return { draft, elapsedMs: Date.now() - started, sawGenerating }
        }
      }
    }
    await wait(300)
  }
  throw new Error(`Timed out waiting for draft >= rev ${minRevision} in ${conversationId}`)
}

function prepareRuntimeHost(runtimeDir) {
  const reuse = process.env.DSH_LIVE_RUNTIME_HOST
  if (reuse) {
    const manifest = join(reuse, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).version === PINNED_DSH_VERSION) {
      execFileSync('cp', ['-R', reuse, join(runtimeDir, 'runtime-host')])
      return { reused: true, version: PINNED_DSH_VERSION }
    }
  }
  return upgradeRuntimeHost({ runtimeDir, version: PINNED_DSH_VERSION })
}

const scratch = mkdtempSync('/tmp/im-live-core-')
let child
try {
  assert.ok(existsSync(join(rootDir, 'lib', 'index.js')) && existsSync(join(rootDir, 'lib', 'client.js')),
    'Build the plugin first with pnpm build.')
  const localSettings = join(homedir(), '.dsh', 'settings.yaml')
  const localCreds = join(homedir(), '.dsh', '.credentials.yaml')
  assert.ok(existsSync(localSettings), 'Local ~/.dsh/settings.yaml is required to supply a real model configuration.')

  const dataDir = join(scratch, 'data')
  const stateDir = join(dataDir, 'state')
  const memoryDir = join(dataDir, 'memory')
  const runtimeDir = join(dataDir, 'runtime')
  const dshHome = join(runtimeDir, 'dsh-home')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  mkdirSync(memoryDir, { recursive: true, mode: 0o700 })
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 })

  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  console.log(`[1/6] Preparing isolated DSH ${PINNED_DSH_VERSION} host on ${origin}`)
  const hostPrep = prepareRuntimeHost(runtimeDir)
  const dshCli = join(runtimeDir, 'runtime-host', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const dshPkg = JSON.parse(readFileSync(join(runtimeDir, 'runtime-host', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'))
  assert.equal(dshPkg.version, PINNED_DSH_VERSION)
  console.log(`      DSH runtime-host ready: @deepseek-ai/dsh@${dshPkg.version} (reused=${Boolean(hostPrep.reused)})`)

  const bootEnv = { HOME: homedir(), PATH: process.env.PATH ?? '', DSH_HOME: dshHome, DSH_TELEMETRY_DISABLED: '1' }
  execFileSync(process.execPath, [dshCli, '--profile', profileName, '--from-default-profile', 'web', '--dump-config'],
    { env: bootEnv, stdio: 'ignore' })
  execFileSync(process.execPath, [dshCli, 'plugin', '--profile', profileName, 'add', `link:${rootDir}`],
    { env: bootEnv, stdio: 'ignore' })
  if (existsSync(localCreds)) {
    const destCreds = join(dshHome, '.credentials.yaml')
    copyFileSync(localCreds, destCreds)
    chmodSync(destCreds, 0o600)
  }

  const stubDws = join(scratch, 'stub-dws.mjs')
  const inboundFile = join(scratch, 'inbound.ndjson')
  const sendLogFile = join(scratch, 'send-attempts.log')
  writeStubDws(stubDws, inboundFile, sendLogFile)

  const secretDigest = createHash('sha256').update(randomBytes(32).toString('hex')).digest('hex')
  const patchPath = join(dshHome, 'profiles', profileName, 'cordis.patch.yml')
  const hostRequire = createRequire(join(runtimeDir, 'runtime-host', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  const yaml = hostRequire('js-yaml')
  writeFileSync(patchPath, yaml.dump([
    { id: 'webserver', config: { host: '127.0.0.1', port } },
    { id: 'web-runtime', config: { printUrl: false, openBrowser: false } },
    { id: 'dsh-superagent-github', disabled: true },
    { id: 'dsh-superagent-feishu', disabled: true },
    { id: 'dsh-superagent', config: { stateDir, memoryDir, dingtalkEnabled: true, dingtalkModelJobs: true, dingtalkCli: stubDws, dingtalkApprovalDigest: secretDigest } },
  ], { noRefs: true, lineWidth: -1 }), { mode: 0o600 })
  chmodSync(patchPath, 0o600)
  configureModel({ patch: patchPath, settings: localSettings, enable: true, port, dataDir, yaml })

  const hostLog = join(runtimeDir, 'host.log')
  child = spawn(process.execPath, [hostScript, profileName, '--no-open', '--host', '127.0.0.1', '--port', String(port)],
    { cwd: rootDir, env: bootEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  const logLines = []
  const capture = chunk => {
    const text = chunk.toString('utf8')
    logLines.push(text)
    writeFileSync(hostLog, logLines.join(''), { mode: 0o600 })
  }
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)

  const browserSock = join(runtimeDir, `browser-${child.pid}.sock`)
  const readyDeadline = Date.now() + 60_000
  let dingReady = false
  while (Date.now() < readyDeadline) {
    if (child.exitCode !== null) throw new Error(`DSH host exited early (${child.exitCode}):\n${logLines.join('').slice(-1500)}`)
    if (existsSync(browserSock)) {
      try {
        const st = await api(origin, '', 'dingtalk/status')
        if (st.status === 200 && st.value?.connectionState === 'connected' && st.value?.historyIncomplete === false) {
          dingReady = true
          break
        }
      } catch { /* wait for listener */ }
    }
    await wait(300)
  }
  assert.ok(dingReady, `DSH host did not become ready within timeout:\n${logLines.join('').slice(-1500)}`)
  const cookie = await authenticateHost(browserSock, origin)
  const modelsRes = await api(origin, cookie, 'models')
  assert.equal(modelsRes.status, 200, `GET /orchestrator/api/models failed: ${JSON.stringify(modelsRes.value)}`)
  const activeModel = modelsRes.value.default
  console.log(`[2/6] Real DSH ${PINNED_DSH_VERSION} host authenticated. Default model=${activeModel.provider}/${activeModel.model}, routableProviders=${JSON.stringify(modelsRes.value.routableProviders)}`)

  const probeSock = join(runtimeDir, `probe-${child.pid}.sock`)
  const probeResult = await readUnixLine(probeSock)
  assert.equal(probeResult, 'matched', `Model probe failed: ${probeResult}`)
  console.log(`      Live model probe via DSH host socket: ${probeResult}`)

  // Proof 1: Real AI draft generation on synthetic sanitized DM #1
  const conv1 = 'conv-live-meeting-1'
  console.log(`[3/6] Proof 1: Triggering real AI draft for sanitized inbound message (${conv1})`)
  writeFileSync(inboundFile, JSON.stringify({
    type: 'user_im_message_receive_o2o_all',
    conversation_id: conv1,
    conversation_title: '项目评审沟通',
    message_id: 'msg-live-001',
    sender: '林测试',
    sender_open_dingtalk_id: 'D-live-peer-1',
    timestamp: Date.now(),
    content: '你好，明天下午三点的产品评审会我这边已收到日程邀请并会准时参加，麻烦你回复确认一下收到即可。',
  }) + '\n')
  const draft1 = await waitForDraft(origin, cookie, conv1, 1)
  assert.equal(draft1.draft.state, 'pending_review', `Expected pending_review, got ${draft1.draft.state}: ${draft1.draft.text}`)
  assert.ok(draft1.draft.text.trim().length >= 4, `Draft text unexpectedly short: ${JSON.stringify(draft1.draft.text)}`)
  assert.notEqual(draft1.draft.text.trim(), 'Synthetic draft')
  assert.match(draft1.draft.workerSessionId ?? '', /^im-draft-/, `Draft #1 missing real DSH workerSessionId: ${JSON.stringify(draft1.draft)}`)
  assert.ok(existsSync(join(stateDir, 'im-workspaces', 'dingtalk')), 'Expected state/im-workspaces/dingtalk workspace directory')
  console.log(`      PASS Proof 1: draftId=${draft1.draft.id} workerSessionId=${draft1.draft.workerSessionId} rev=${draft1.draft.revision} state=generating->${draft1.draft.state} latency=${draft1.elapsedMs}ms memoryVersion=${draft1.draft.memory?.version ?? 0}`)
  console.log(`      Draft #1 text: ${JSON.stringify(draft1.draft.text)}`)

  // Proof 2A: Real correction -> real disk MEMORY.md persistence
  console.log(`[4/6] Proof 2A: Submitting real correction (action="memory") and verifying disk MEMORY.md write`)
  const memIdleDeadline = Date.now() + 30_000
  while (Date.now() < memIdleDeadline) {
    const jobsRes = await api(origin, cookie, 'memory/jobs')
    if (jobsRes.status === 200 && jobsRes.value.queued === 0 && jobsRes.value.running === 0) break
    await wait(250)
  }
  let entriesBefore = await api(origin, cookie, 'memory/entries')
  assert.equal(entriesBefore.status, 200, `GET memory/entries failed: ${JSON.stringify(entriesBefore.value)}`)
  const filesBefore = walkFiles(memoryDir)
  let corrRes = await api(origin, cookie, `im/dingtalk/drafts/${encodeURIComponent(draft1.draft.id)}/correct`, 'POST', {
    profile: syntheticProfile,
    revision: draft1.draft.revision,
    correctionFeedback: correctionText,
    action: 'memory',
    baseRevision: entriesBefore.value.revision,
  })
  // If a concurrent background observation wrote people.md and triggered first-time legacy migration inside submitCorrection,
  // re-read the migrated account revision once and retry the correction cleanly.
  if (corrRes.status === 409 && corrRes.value?.error === 'stale_revision') {
    entriesBefore = await api(origin, cookie, 'memory/entries')
    assert.equal(entriesBefore.status, 200, `GET memory/entries retry failed: ${JSON.stringify(entriesBefore.value)}`)
    corrRes = await api(origin, cookie, `im/dingtalk/drafts/${encodeURIComponent(draft1.draft.id)}/correct`, 'POST', {
      profile: syntheticProfile,
      revision: draft1.draft.revision,
      correctionFeedback: correctionText,
      action: 'memory',
      baseRevision: entriesBefore.value.revision,
    })
  }
  assert.equal(corrRes.status, 200, `Correction API failed: ${JSON.stringify(corrRes.value)}`)
  assert.equal(corrRes.value.action, 'memory', `Expected action="memory", got ${JSON.stringify(corrRes.value)}`)
  assert.ok(corrRes.value.revision > entriesBefore.value.revision, 'Memory revision did not increment')

  const filesAfter = walkFiles(memoryDir)
  const diffs = diffSnapshots(filesBefore, filesAfter)
  const memoryFileDiff = diffs.find(item => item.file === 'MEMORY.md'
    && item.added.some(line => /^- \d{4}-\d{2}-\d{2}\s+/.test(line) && line.includes(requiredRoom) && line.includes(requiredPhrase)))
  assert.ok(memoryFileDiff, `Expected persisted disk MEMORY.md containing dated line with ${requiredRoom} and ${requiredPhrase}, diffs=${JSON.stringify(diffs)}`)
  const entriesAfter = await api(origin, cookie, 'memory/entries')
  assert.equal(entriesAfter.status, 200)
  assert.ok(entriesAfter.value.items.some(item => item.text.includes(requiredRoom) && item.text.includes(requiredPhrase)),
    `GET memory/entries missing saved entry: ${JSON.stringify(entriesAfter.value)}`)
  console.log(`      PASS Proof 2A: action=${corrRes.value.action} entryId=${corrRes.value.entry?.id} revision=${entriesBefore.value.revision}->${corrRes.value.revision}`)
  console.log(`      Disk memory file: ${memoryFileDiff.file} (${memoryFileDiff.beforeBytes}B -> ${memoryFileDiff.afterBytes}B)`)
  console.log(`      Added lines: ${JSON.stringify(memoryFileDiff.added)}`)

  // Wait for conv1 v2 redraft to settle and verify 1-draft-1-session reuse
  const draft1v2 = await waitForDraft(origin, cookie, conv1, draft1.draft.revision + 1)
  assert.equal(draft1v2.draft.state, 'pending_review', `Expected rev2 pending_review, got ${draft1v2.draft.state}`)
  assert.equal(draft1v2.draft.workerSessionId, draft1.draft.workerSessionId, 'Expected redraft to reuse the same DSH workerSessionId')
  console.log(`      Conv #1 redraft v${draft1v2.draft.revision} (${draft1v2.elapsedMs}ms, same session ${draft1v2.draft.workerSessionId}): ${JSON.stringify(draft1v2.draft.text)}`)

  // Proof 2B: Brand-new conversation (zero correctionFeedback) reads persisted MEMORY.md into real second AI draft
  const conv2 = 'conv-live-meeting-2'
  console.log(`[5/6] Proof 2B: Triggering real second AI draft in NEW conversation (${conv2}, no correctionFeedback)`)
  const preview = await api(origin, cookie, `memory/preview-injection?conversationTitle=${encodeURIComponent('架构同步沟通')}&recentText=${encodeURIComponent('架构评审会议确认')}`)
  assert.equal(preview.status, 200, `GET memory/preview-injection failed: ${JSON.stringify(preview.value)}`)
  assert.ok(preview.value.xml.includes('<memory') && preview.value.xml.includes(requiredRoom) && preview.value.xml.includes(requiredPhrase),
    `Expected persisted MEMORY.md entry in injection XML for ${conv2}: ${preview.value.xml}`)
  writeFileSync(inboundFile, readFileSync(inboundFile, 'utf8') + JSON.stringify({
    type: 'user_im_message_receive_o2o_all',
    conversation_id: conv2,
    conversation_title: '架构同步沟通',
    message_id: 'msg-live-002',
    sender: '陈测试',
    sender_open_dingtalk_id: 'D-live-peer-2',
    timestamp: Date.now() + 1000,
    content: '你好，周四上午十点的架构评审会议我这边已收到通知并准时参加，麻烦回复确认一下收到即可。',
  }) + '\n')
  const draft2 = await waitForDraft(origin, cookie, conv2, 1)
  assert.equal(draft2.draft.state, 'pending_review', `Expected conv2 pending_review, got ${draft2.draft.state}: ${draft2.draft.text}`)
  assert.match(draft2.draft.workerSessionId ?? '', /^im-draft-/, `Draft #2 missing real DSH workerSessionId: ${JSON.stringify(draft2.draft)}`)
  assert.ok(draft2.draft.text.includes(requiredRoom), `Second real draft missing required room "${requiredRoom}": ${draft2.draft.text}`)
  assert.ok(draft2.draft.text.includes(requiredPhrase), `Second real draft missing required phrase "${requiredPhrase}": ${draft2.draft.text}`)
  assert.ok((draft2.draft.memory?.sources ?? []).includes('MEMORY.md'), `Second draft memory.sources missing 'MEMORY.md': ${JSON.stringify(draft2.draft.memory)}`)
  console.log(`      PASS Proof 2B: draftId=${draft2.draft.id} workerSessionId=${draft2.draft.workerSessionId} rev=${draft2.draft.revision} latency=${draft2.elapsedMs}ms memoryVersion=${draft2.draft.memory?.version} sources=${JSON.stringify(draft2.draft.memory?.sources)}`)
  console.log(`      Draft #2 text: ${JSON.stringify(draft2.draft.text)}`)

  // Verify real DSH persisted workspace（「钉钉工作台」）and worker session logs under dshHome
  const dshFiles = walkFiles(dshHome)
  const hasWorkbenchWorkspace = [...dshFiles.values()].some(content => content.includes('钉钉工作台'))
  const hasDraft1Session = [...dshFiles.entries()].some(([file, content]) =>
    (file.includes(draft1.draft.workerSessionId) || content.includes(draft1.draft.workerSessionId)) && content.includes('私聊 · 林测试 ·'))
  const hasDraft2Session = [...dshFiles.entries()].some(([file, content]) =>
    (file.includes(draft2.draft.workerSessionId) || content.includes(draft2.draft.workerSessionId)) && content.includes('私聊 · 陈测试 ·'))
  assert.ok(hasWorkbenchWorkspace, 'Expected 「钉钉工作台」 workspace persisted in DSH storage')
  assert.ok(hasDraft1Session, `Expected persisted DSH Session log for ${draft1.draft.workerSessionId} with title "私聊 · 林测试 · HH:mm"`)
  assert.ok(hasDraft2Session, `Expected persisted DSH Session log for ${draft2.draft.workerSessionId} with title "私聊 · 陈测试 · HH:mm"`)
  console.log(`      PASS Proof 2C: Verified 「钉钉工作台」 workspace and persisted DSH Sessions (${draft1.draft.workerSessionId}, ${draft2.draft.workerSessionId})`)

  // Proof 3: Zero outbound sends + SQLite integrity
  console.log(`[6/6] Verifying 0 outbound sends and SQLite quick_check`)
  assert.equal(existsSync(sendLogFile), false, 'Unexpected outbound send attempt recorded by stub DWS')
  for (const dbPath of [join(stateDir, 'orchestrator.sqlite'), join(stateDir, 'im-archive.sqlite'), join(memoryDir, '.ledger.sqlite')]) {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try { assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok', dbPath) }
    finally { db.close() }
  }
  console.log(`PASS verify:live-core (DSH ${PINNED_DSH_VERSION}, real LLM=${activeModel.provider}/${activeModel.model}, real draft + real correction->disk memory + second real draft verified, 0 outbound sends)`)
} finally {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM')
    const stopDeadline = Date.now() + 10_000
    while (child.exitCode === null && Date.now() < stopDeadline) await wait(200)
    if (child.exitCode === null) child.kill('SIGKILL')
  }
  rmSync(scratch, { recursive: true, force: true })
}
