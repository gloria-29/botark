import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import WebSocket from 'ws'

const require = createRequire(import.meta.url)
const electronBin = require('electron')
const root = resolve(import.meta.dirname, '../..')
const profile = resolve(root, `.cache/smoke-profile-${process.pid}`)
mkdirSync(profile, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const value = await fn()
    if (value) return value
    await sleep(100)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const { ELECTRON_RUN_AS_NODE: _runAsNode, ...cleanEnv } = process.env
const child = spawn(electronBin, [
  '.',
  `--user-data-dir=${profile}`,
  '--remote-debugging-port=0',
  '--no-sandbox'
], { cwd: root, env: cleanEnv, stdio: ['ignore', 'pipe', 'pipe'] })

let stderr = ''
child.stderr.on('data', (b) => { stderr += String(b) })

let ws
let msgId = 0
const pending = new Map()
const exceptions = []
const consoleErrors = []
const loadedScripts = new Set()

function send(method, params = {}) {
  const id = ++msgId
  return new Promise((resolveSend, rejectSend) => {
    pending.set(id, { resolveSend, rejectSend })
    ws.send(JSON.stringify({ id, method, params }))
  })
}

async function evaluate(expression) {
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || 'evaluate failed')
  return res.result?.value
}

try {
  const portFile = resolve(profile, 'DevToolsActivePort')
  await waitFor(() => existsSync(portFile) && readFileSync(portFile, 'utf8').trim().split('\n')[0], 20_000, 'DevToolsActivePort')
  const port = readFileSync(portFile, 'utf8').trim().split('\n')[0]
  const target = await waitFor(async () => {
    const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).catch(() => [])
    return list.find((t) => t.type === 'page' && t.url.startsWith('file://'))
  }, 20_000, 'renderer page target')

  ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((ok, fail) => { ws.once('open', ok); ws.once('error', fail) })
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw))
    if (msg.id && pending.has(msg.id)) {
      const { resolveSend, rejectSend } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) rejectSend(new Error(msg.error.message))
      else resolveSend(msg.result)
      return
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      exceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text)
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '))
    } else if (msg.method === 'Network.responseReceived') {
      const url = msg.params.response?.url ?? ''
      if (url.endsWith('.js')) loadedScripts.add(url.split('/').pop())
    }
  })

  await send('Runtime.enable')
  await send('Page.enable')
  await send('Network.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      if (sessionStorage.getItem('smoke-seeded')) return
      sessionStorage.setItem('smoke-seeded', '1')
      localStorage.setItem('BOTHUB_E2E', '1')
      localStorage.setItem('bothub-prefs-v1', JSON.stringify({ state: { locale: 'en', theme: 'light' }, version: 0 }))
      localStorage.setItem('bothub-workspace-v1', JSON.stringify({
        state: {
          groups: [],
          accounts: { 'acc-smoke': { id: 'acc-smoke', platformId: 'hermes', displayName: 'Smoke', handle: 'smoke', status: 'offline' } },
          bots: [{ id: 'bot-smoke', name: 'Smoke Bot', platformId: 'hermes', emoji: '🤖', accountIds: ['acc-smoke'], activeAccountId: 'acc-smoke', groupId: null, pinned: false, unread: 0, createdAt: 1 }],
          messages: { 'bot-smoke': [{ id: 'm1', botId: 'bot-smoke', accountId: 'acc-smoke', role: 'assistant', text: '**Hello** smoke', createdAt: 1 }] },
          selectedBotId: 'bot-smoke',
          infoPanelOpen: false,
          collapsedGroups: {},
          dismissedGrokAgents: [],
          dismissedDsBotAgents: [],
          webSessionByBot: {},
          sidebarCollapsed: false,
          sidebarWidth: 260
        },
        version: 0
      }))
    })()`
  })
  const entryUrl = pathToFileURL(resolve(root, 'out/renderer/index.html')).href + '?e2e=1'
  await send('Page.navigate', { url: entryUrl })

  await waitFor(() => evaluate(`Boolean(document.querySelector('nav') && document.querySelector('main') && document.querySelector('main').textContent.includes('Hello smoke'))`), 20_000, 'seeded chat render')
  await sleep(500)

  const entryLoaded = [...loadedScripts].some((f) => f.startsWith('index-'))
  const infoLoadedBefore = [...loadedScripts].some((f) => f.startsWith('InfoPanel-'))
  const mainText = await evaluate(`document.querySelector('main').textContent`)

  await evaluate(`window.__bothub.store.getState().toggleInfoPanel()`)
  await waitFor(() => [...loadedScripts].some((f) => f.startsWith('InfoPanel-')), 10_000, 'lazy InfoPanel chunk')
  await waitFor(() => evaluate(`Boolean(document.querySelector('aside')?.textContent.includes('Smoke Bot'))`), 10_000, 'InfoPanel content')
  await sleep(300)

  const result = {
    entryLoaded,
    infoLoadedBefore,
    infoLoadedAfter: true,
    mainRendered: mainText.includes('Hello smoke'),
    exceptions,
    consoleErrors,
    scriptsLoaded: loadedScripts.size
  }
  console.log(JSON.stringify(result, null, 2))
  if (!entryLoaded || infoLoadedBefore || !result.mainRendered || exceptions.length || consoleErrors.length) {
    process.exitCode = 1
  }
} catch (error) {
  console.error('Smoke failed:', error.message)
  if (exceptions.length) console.error('Exceptions:', exceptions)
  if (consoleErrors.length) console.error('Console errors:', consoleErrors)
  if (stderr) console.error('Electron stderr tail:', stderr.slice(-1500))
  process.exitCode = 1
} finally {
  try { ws?.close() } catch {}
  child.kill('SIGTERM')
  await Promise.race([new Promise((r) => child.once('exit', r)), sleep(2000)])
  if (child.exitCode === null) child.kill('SIGKILL')
  rmSync(profile, { recursive: true, force: true })
  process.exit(process.exitCode ?? 0)
}
