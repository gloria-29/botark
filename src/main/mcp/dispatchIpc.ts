import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable } from 'node:stream'
import { BrowserWindow, dialog, ipcMain } from 'electron'
import {
  DISPATCH_MCP_CHANNEL,
  type DispatchAgentTarget,
  type DispatchMcpRequest,
  type DispatchMcpStateView
} from '@shared/dispatchMcp'
import { nativeDisplayCopy } from '../nativeDisplayCopy'
import { startCloudflaredQuickTunnel } from './cloudflaredTunnel'
import { listGrokAgentsForAccounts, runDelegatedGrokTask } from './dispatchGrok'
import {
  generateDispatchToken,
  hashDispatchToken,
  startDispatchMcpServer,
  type RunningDispatchServer
} from './dispatchServer'
import { loadDispatchMcpConfig, sanitizeDispatchTargets, saveDispatchMcpConfig, type StoredDispatchMcpConfig } from './dispatchStore'

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000

interface ActiveConnector {
  server: RunningDispatchServer
  tunnel: ChildProcessByStdio<null, Readable, Readable> | null
  mcpUrl: string
  expiresAt: number
  idleTimer: ReturnType<typeof setTimeout> | null
}

let cachedConfig: StoredDispatchMcpConfig | undefined
/** Kept only in main-process memory for the current session so the user can copy it; never logged or written to disk. */
let sessionToken: string | undefined
let active: ActiveConnector | undefined
let pendingStart: Promise<DispatchMcpStateView> | undefined
let currentOwner: (() => BrowserWindow | null) | null = null
let tunnelEnabled = true
let idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS
let registered = false

function config(): StoredDispatchMcpConfig {
  if (!cachedConfig) cachedConfig = loadDispatchMcpConfig()
  return cachedConfig
}

function persist(next: StoredDispatchMcpConfig): void {
  saveDispatchMcpConfig(next)
  cachedConfig = next
}

function ensureSessionToken(): string {
  const cfg = config()
  if (sessionToken && cfg.tokenSha256 && hashDispatchToken(sessionToken) === cfg.tokenSha256) {
    return sessionToken
  }
  const token = generateDispatchToken()
  persist({
    ...cfg,
    tokenSha256: hashDispatchToken(token),
    tokenCreatedAtMs: Date.now()
  })
  sessionToken = token
  return token
}

function touchConnector(): void {
  if (!active) return
  if (active.idleTimer) clearTimeout(active.idleTimer)
  if (idleTimeoutMs > 0) {
    active.expiresAt = Date.now() + idleTimeoutMs
    active.idleTimer = setTimeout(() => {
      void stopDispatchConnector()
    }, idleTimeoutMs)
    active.idleTimer.unref?.()
  }
}

function stateView(opts: { includeToken?: boolean; error?: string } = {}): DispatchMcpStateView {
  const cfg = config()
  return {
    config: {
      allowedTargets: cfg.allowedTargets,
      confirmEachTask: cfg.confirmEachTask,
      hasToken: Boolean(cfg.tokenSha256),
      ...(cfg.tokenCreatedAtMs ? { tokenCreatedAtMs: cfg.tokenCreatedAtMs } : {})
    },
    runtime: {
      running: Boolean(active),
      ...(active ? { mcpUrl: active.mcpUrl, expiresAt: active.expiresAt } : {}),
      ...(opts.error ? { error: opts.error } : {})
    },
    ...(opts.includeToken && sessionToken ? { token: sessionToken } : {})
  }
}

async function confirmPublicTunnel(owner: BrowserWindow, agentCount: number): Promise<boolean> {
  const idleMinutes = Math.max(1, Math.round(idleTimeoutMs / 60_000))
  const choice = await dialog.showMessageBox(owner, {
    type: 'question',
    message: nativeDisplayCopy(
      '为 ChatGPT / Dot 开启 BotArk 跨平台调度连接器？',
      'Enable the BotArk dispatch connector for ChatGPT / Dot?'
    ),
    detail:
      nativeDisplayCopy(
        '开启后将通过临时 HTTPS 隧道（trycloudflare.com）发布一个专用 MCP 连接器，供你在 ChatGPT / Dot 私聊中把任务委派给已授权的 {0} 个 Grok Bot 智能体。\n\n',
        'This publishes a dedicated MCP connector through a temporary HTTPS tunnel (trycloudflare.com) so you can delegate tasks from a ChatGPT / Dot private chat to your {0} allowed Grok Bot agents.\n\n',
        [agentCount]
      ) +
      nativeDisplayCopy(
        '• 仅允许访问你在设置中勾选的智能体，每次任务都在全新独立对话中运行\n• 每个请求都必须携带随机 256 位 Bearer Token（本地仅存哈希）\n• 空闲 {0} 分钟后或点击停止、退出应用时自动关闭',
        '• Only the agents you checked in Settings are reachable; each task runs in a fresh, isolated conversation.\n• Every request requires a random 256-bit Bearer token (only its hash is stored on disk).\n• Closes automatically after {0} minutes of inactivity, when you click Stop, or when BotArk quits.',
        [idleMinutes]
      ),
    buttons: [
      nativeDisplayCopy('取消', 'Cancel'),
      nativeDisplayCopy('开启连接器', 'Enable connector')
    ],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  })
  return choice.response === 1
}

async function confirmTaskDispatch(info: { agentName: string; task: string }): Promise<boolean> {
  const owner = currentOwner?.()
  if (!owner || owner.isDestroyed()) return false
  const preview = info.task.length > 1200 ? `${info.task.slice(0, 1200)}…` : info.task
  const choice = await dialog.showMessageBox(owner, {
    type: 'question',
    message: nativeDisplayCopy(
      'Dot / ChatGPT 请求委派任务给 {0}',
      'Dot / ChatGPT wants to delegate a task to {0}',
      [info.agentName]
    ),
    detail:
      nativeDisplayCopy(
        '以下内容将作为唯一消息发送到该智能体的一个全新对话：\n\n{0}\n\n允许发送本次任务？',
        'The following text will be sent as the only message in a fresh conversation with this agent:\n\n{0}\n\nSend this task?',
        [preview]
      ),
    buttons: [
      nativeDisplayCopy('拒绝', 'Decline'),
      nativeDisplayCopy('允许一次', 'Allow once')
    ],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  })
  return choice.response === 1
}

async function listAllowedAgents(targets: readonly DispatchAgentTarget[]) {
  if (targets.length === 0) return []
  const allowedKeys = new Set(targets.map((t) => `${t.accountId}:${t.agentId}`))
  const accountIds = [...new Set(targets.map((t) => t.accountId))]
  const agents = await listGrokAgentsForAccounts(accountIds)
  return agents.filter((agent) => allowedKeys.has(`${agent.accountId}:${agent.agentId}`))
}

async function startConnectorInternal(owner: BrowserWindow): Promise<DispatchMcpStateView> {
  const cfg = config()
  if (cfg.allowedTargets.length === 0) {
    return stateView({
      error: nativeDisplayCopy(
        '请先在下方勾选至少一个允许委派的 Grok Bot 智能体。',
        'Select at least one Grok Bot agent below before enabling the connector.'
      )
    })
  }
  if (active) {
    touchConnector()
    ensureSessionToken()
    return stateView({ includeToken: true })
  }

  if (tunnelEnabled) {
    const approved = await confirmPublicTunnel(owner, cfg.allowedTargets.length)
    if (!approved) {
      return stateView({
        error: nativeDisplayCopy('已取消开启跨平台调度连接器。', 'Connector setup was canceled.')
      })
    }
  }

  ensureSessionToken()
  const server = await startDispatchMcpServer({
    getTokenHash: () => config().tokenSha256,
    getAllowlist: () => config().allowedTargets,
    listAgents: listAllowedAgents,
    runTask: runDelegatedGrokTask,
    shouldConfirmTask: () => config().confirmEachTask,
    confirmTask: confirmTaskDispatch,
    onActivity: touchConnector
  })

  let tunnel: ChildProcessByStdio<null, Readable, Readable> | null = null
  let mcpUrl = server.mcpUrl
  if (tunnelEnabled) {
    try {
      const handle = await startCloudflaredQuickTunnel(server.localUrl)
      tunnel = handle.proc
      mcpUrl = `${handle.publicUrl}/mcp`
    } catch (error) {
      await server.close()
      return stateView({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  const connector: ActiveConnector = {
    server,
    tunnel,
    mcpUrl,
    expiresAt: Date.now() + idleTimeoutMs,
    idleTimer: null
  }
  active = connector
  tunnel?.once('exit', () => {
    if (active === connector) void stopDispatchConnector()
  })
  touchConnector()
  return stateView({ includeToken: true })
}

export async function stopDispatchConnector(): Promise<void> {
  const connector = active
  active = undefined
  if (!connector) return
  if (connector.idleTimer) clearTimeout(connector.idleTimer)
  try {
    connector.tunnel?.kill()
  } catch {
    /* ignore */
  }
  await connector.server.close()
}

export function registerDispatchMcpIpc(owner: () => BrowserWindow | null): void {
  currentOwner = owner
  if (registered) return
  registered = true

  ipcMain.handle(DISPATCH_MCP_CHANNEL, async (event, request: DispatchMcpRequest): Promise<DispatchMcpStateView> => {
    const win = owner()
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error('Desktop window required')
    }
    switch (request.op) {
      case 'getState':
        return stateView()
      case 'listAgents': {
        const agents = await listGrokAgentsForAccounts()
        return { ...stateView(), agents }
      }
      case 'setAllowlist': {
        const targets = sanitizeDispatchTargets(request.targets)
        persist({ ...config(), allowedTargets: targets })
        return stateView()
      }
      case 'setConfirmEachTask': {
        persist({ ...config(), confirmEachTask: Boolean(request.enabled) })
        return stateView()
      }
      case 'revealToken': {
        const cfg = config()
        const matches = sessionToken && cfg.tokenSha256 && hashDispatchToken(sessionToken) === cfg.tokenSha256
        return stateView({ includeToken: Boolean(matches) })
      }
      case 'rotateToken': {
        const token = generateDispatchToken()
        persist({ ...config(), tokenSha256: hashDispatchToken(token), tokenCreatedAtMs: Date.now() })
        sessionToken = token
        return stateView({ includeToken: true })
      }
      case 'start': {
        if (pendingStart) return pendingStart
        const run = startConnectorInternal(win).finally(() => {
          if (pendingStart === run) pendingStart = undefined
        })
        pendingStart = run
        return run
      }
      case 'stop': {
        await stopDispatchConnector()
        return stateView()
      }
      default:
        throw new Error('Unknown dispatch connector operation')
    }
  })
}

/** Test hooks */
export function setDispatchTunnelEnabled(enabled: boolean): void {
  tunnelEnabled = enabled
}

export function setDispatchIdleTimeoutMs(ms: number): void {
  idleTimeoutMs = ms
}

export function resetDispatchMcpForTests(): void {
  cachedConfig = undefined
  sessionToken = undefined
}
