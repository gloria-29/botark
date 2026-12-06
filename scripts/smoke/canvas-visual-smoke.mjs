import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import WebSocket from 'ws'

const require = createRequire(import.meta.url)
const electronBin = require('electron')
const root = resolve(import.meta.dirname, '../..')
const profile = resolve(root, `.cache/canvas-smoke-${process.pid}`)
const outDir = resolve(root, '.cache/canvas-shots')
mkdirSync(profile, { recursive: true })
mkdirSync(outDir, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, timeoutMs, label) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const value = await fn()
    if (value) return value
    await sleep(120)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const { ELECTRON_RUN_AS_NODE: _runAsNode, ...cleanEnv } = process.env
const child = spawn(electronBin, ['.', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-sandbox'], {
  cwd: root,
  env: cleanEnv,
  stdio: ['ignore', 'pipe', 'pipe']
})
let stderr = ''
child.stderr.on('data', (b) => { stderr += String(b) })

let ws
let msgId = 0
const pending = new Map()
const exceptions = []
const consoleErrors = []

function send(method, params = {}) {
  const id = ++msgId
  return new Promise((resolveSend, rejectSend) => {
    pending.set(id, { resolveSend, rejectSend })
    ws.send(JSON.stringify({ id, method, params }))
  })
}
async function evaluate(expression) {
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
  return res.result?.value
}
async function shot(name) {
  const res = await send('Page.captureScreenshot', { format: 'png' })
  const file = resolve(outDir, `${name}.png`)
  writeFileSync(file, Buffer.from(res.data, 'base64'))
  console.log(`saved ${file}`)
}

try {
  const portFile = resolve(profile, 'DevToolsActivePort')
  await waitFor(() => existsSync(portFile) && readFileSync(portFile, 'utf8').trim().split('\n')[0], 20_000, 'DevToolsActivePort')
  const port = readFileSync(portFile, 'utf8').trim().split('\n')[0]
  const target = await waitFor(async () => {
    const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).catch(() => [])
    return list.find((t) => t.type === 'page' && t.url.startsWith('file://'))
  }, 20_000, 'page target')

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
    if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text)
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '))
  })
  await send('Runtime.enable')
  await send('Page.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 860, deviceScaleFactor: 1, mobile: false })

  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      if (sessionStorage.getItem('canvas-smoke-seeded')) return
      sessionStorage.setItem('canvas-smoke-seeded', '1')
      localStorage.setItem('BOTHUB_E2E', '1')
      localStorage.setItem('bothub.onboarding.seen.v2', '1')
      localStorage.setItem('bothub-prefs-v1', JSON.stringify({ state: { locale: 'zh', theme: 'light' }, version: 0 }))
      const now = Date.now()
      const mins = (n) => now - n * 60000
      localStorage.setItem('bothub-workspace-v1', JSON.stringify({
        state: {
          groups: [{ id: 'g-main', name: '常用助理' }],
          accounts: {
            'acc-grok': { id: 'acc-grok', platformId: 'grok', displayName: 'Grok Team', handle: '@grok-team', status: 'online' },
            'acc-muse': { id: 'acc-muse', platformId: 'meta-muse', displayName: 'Muse Pro', handle: '@muse-pro', status: 'online' },
            'acc-dot': { id: 'acc-dot', platformId: 'dot', displayName: 'Dot Mail', handle: '@dot-mail', status: 'error', statusDetail: 'Refresh token expired' }
          },
          bots: [
            { id: 'bot-grok', name: 'Grok-架构师', emoji: '✦', description: '', platformId: 'grok', groupId: 'g-main', accountIds: ['acc-grok'], activeAccountId: 'acc-grok', selectedAgentId: 'agent-grok', memory: [], notes: '', createdAt: mins(300), unread: 0 },
            { id: 'bot-muse', name: 'Muse-论文速读', emoji: '📚', description: '', platformId: 'meta-muse', groupId: 'g-main', accountIds: ['acc-muse'], activeAccountId: 'acc-muse', memory: [], notes: '', createdAt: mins(290), unread: 2 },
            { id: 'bot-dot', name: 'Dot-邮件管家', emoji: '🪐', description: '', platformId: 'dot', groupId: 'g-main', accountIds: ['acc-dot'], activeAccountId: 'acc-dot', memory: [], notes: '', createdAt: mins(280), unread: 0 }
          ],
          messages: {
            'bot-grok': [
              { id: 'g-u1', botId: 'bot-grok', accountId: 'acc-grok', role: 'user', text: '帮我梳理多 Agent 工作空间的架构方案', createdAt: mins(40), delivery: 'sent' },
              { id: 'g-b1', botId: 'bot-grok', accountId: 'acc-grok', role: 'bot', createdAt: mins(35), text: [
                '## 统一工作空间架构方案', '',
                '将分散在各平台的会话、审批与产物收敛到同一个工作台，核心由三层组成：', '',
                '- **领域层**：纯函数选择器聚合待办、运行状态与产物，按 id 保持引用稳定',
                '- **视图层**：总览画布、房间目标条与产物卡片墙，全部按需懒加载',
                '- **协议层**：复用各平台原生审批与流式通道，不引入额外中转服务', '',
                '| 模块 | 职责 | 状态 |',
                '| :--- | :--- | ---: |',
                '| WorkspaceCanvas | 跨平台待办与快速派单 | 已完成 |',
                '| RoomGoalStrip | 房间目标与任务状态机 | 已完成 |', '',
                '### 选择器示例', '',
                '\`\`\`ts',
                'export function summarizeCanvas(input: CanvasInput): CanvasSummary {',
                '  return { needsYou: input.needsYou.length, working: input.working.length }',
                '}',
                '\`\`\`'
              ].join('\\n') }
            ],
            'bot-muse': [
              { id: 'm-u1', botId: 'bot-muse', accountId: 'acc-muse', role: 'user', text: '总结今天的三篇论文', createdAt: mins(20), delivery: 'sent' },
              { id: 'm-b1', botId: 'bot-muse', accountId: 'acc-muse', role: 'bot', text: '已完成第一篇论文的摘要：\\n\\n- **核心贡献**：提出增量块缓存，长文流式解析耗时下降 58%\\n- **适用场景**：多 Agent 群聊与长报告阅读', createdAt: mins(12) }
            ],
            'bot-dot': [
              { id: 'd-u1', botId: 'bot-dot', accountId: 'acc-dot', role: 'user', text: '把本周邮件整理成简报发给团队', createdAt: mins(8), delivery: 'failed', error: 'Refresh token expired' }
            ]
          },
          selectedBotId: 'bot-grok',
          typing: { 'bot-grok': true },
          infoPanelOpen: false,
          collapsedGroups: {},
          dismissedGrokAgents: [],
          dismissedDsBotAgents: [],
          webSessionByBot: {},
          sidebarCollapsed: false,
          sidebarWidth: 250
        },
        version: 0
      }))
      localStorage.setItem('botark-collaboration-rooms', JSON.stringify({
        state: {
          rooms: [
            {
              id: 'room-board', title: 'Board prep', coordinatorId: 'bot-grok', mode: 'auto', limit: 8,
              brief: '准备下午 3 点的董事会材料', createdAt: mins(30),
              members: [
                { botId: 'bot-grok', name: 'Grok-架构师', accountId: 'acc-grok', platform: 'grok', agentId: 'agent-grok', cursor: 2 },
                { botId: 'bot-muse', name: 'Muse-论文速读', accountId: 'acc-muse', platform: 'meta-muse', cursor: 2 },
                { botId: 'bot-dot', name: 'Dot-邮件管家', accountId: 'acc-dot', platform: 'dot', cursor: 0 }
              ],
              messages: [
                { id: 'r1', author: 'User', text: '准备下午 3 点的董事会材料：幻灯片、简报和十月数据', createdAt: mins(28) },
                { id: 'r2', author: 'Grok-架构师', authorBotId: 'bot-grok', text: '@Muse-论文速读 请核对十月收入数据并生成简报', handoffBotIds: ['bot-muse'], createdAt: mins(25) }
              ]
            },
            {
              id: 'room-weekly', title: 'Weekly digest', mode: 'auto', limit: 6, finalId: 'w2',
              brief: '生成本周产品周报', createdAt: mins(120),
              members: [{ botId: 'bot-muse', name: 'Muse-论文速读', accountId: 'acc-muse', platform: 'meta-muse', cursor: 2 }],
              messages: [
                { id: 'w1', author: 'User', text: '生成本周产品周报', createdAt: mins(110) },
                { id: 'w2', author: 'Muse-论文速读', authorBotId: 'bot-muse', final: true, createdAt: mins(95), text: '[FINAL]\\n## 本周产品周报\\n\\n本周完成 **统一工作台** 与 **便携包** 两项发布，流式渲染性能提升 58%，待办审批收敛至单一画布。' }
              ]
            }
          ]
        },
        version: 0
      }))
    })()`
  })

  const entryUrl = pathToFileURL(resolve(root, 'out/renderer/index.html')).href + '?e2e=1'
  await send('Page.navigate', { url: entryUrl })
  await waitFor(() => evaluate(`Boolean(window.__bothub?.store && window.__bothub?.rooms)`), 20_000, 'e2e store bridge')

  await evaluate(`(() => {
    window.__bothub.store.setState((s) => ({
      accounts: { ...s.accounts, 'acc-dot': { ...s.accounts['acc-dot'], status: 'error', pending: false, statusDetail: 'Refresh token expired' } }
    }))
    window.__bothub.rooms.setState({
      speakers: { 'room-board': 'Muse-论文速读' },
      turnProgress: { 'room-board': { turn: 2, limit: 8 } },
      liveReplies: { 'room-board': { id: 'live-1', author: 'Muse-论文速读', authorBotId: 'bot-muse', text: '正在核对十月收入与席位数据…' } }
    })
    window.__bothub.store.getState().openCanvas()
  })()`)
  await waitFor(() => evaluate(`document.body.textContent.includes('快速下达任务') && document.body.textContent.includes('Board prep')`), 10_000, 'canvas overview')
  await sleep(900)
  await shot('canvas-overview-light')

  await evaluate(`document.querySelector('[data-tab="artifacts"]')?.click()`)
  await waitFor(() => evaluate(`document.body.textContent.includes('统一工作空间架构方案') && document.body.textContent.includes('本周产品周报')`), 10_000, 'artifacts gallery')
  await sleep(500)
  await shot('canvas-artifacts-light')

  await evaluate(`(() => {
    window.__bothub.store.getState().selectBot('room-board')
    window.__bothub.store.setState({ infoPanelOpen: true })
  })()`)
  await waitFor(() => evaluate(`Boolean(document.querySelector('[aria-label="任务清单"]')) && document.body.textContent.includes('管理员')`), 10_000, 'room goal strip')
  await sleep(700)
  await shot('room-goal-strip')

  await evaluate(`(() => {
    window.__bothub.prefs.getState().setTheme('dark')
    window.__bothub.store.getState().openCanvas()
    document.querySelector('[data-tab="overview"]')?.click()
  })()`)
  await sleep(800)
  await shot('canvas-overview-dark')

  console.log(JSON.stringify({ exceptions, consoleErrors }, null, 2))
  if (exceptions.length || consoleErrors.length) process.exitCode = 1
} catch (error) {
  console.error('Canvas visual smoke failed:', error.message)
  if (exceptions.length) console.error('Exceptions:', exceptions)
  if (consoleErrors.length) console.error('Console errors:', consoleErrors)
  if (stderr) console.error('Electron stderr:', stderr.slice(-1200))
  process.exitCode = 1
} finally {
  try { ws?.close() } catch {}
  child.kill('SIGTERM')
  await Promise.race([new Promise((r) => child.once('exit', r)), sleep(2000)])
  if (child.exitCode === null) child.kill('SIGKILL')
  rmSync(profile, { recursive: true, force: true })
  process.exit(process.exitCode ?? 0)
}
