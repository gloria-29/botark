import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type Server as HttpServer } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { DispatchAgentTarget, DispatchGrokAgentOption } from '@shared/dispatchMcp'
import { DispatchTaskRegistry } from './dispatchRegistry'

const LOOPBACK_HOST = '127.0.0.1'
const MAX_REQUEST_BODY_BYTES = 256 * 1024
export const DISPATCH_MAX_TASK_CHARS = 32_000
export const DISPATCH_DEFAULT_WAIT_MS = 90_000
export const DISPATCH_MAX_WAIT_MS = 120_000

export interface DispatchServerDeps {
  getTokenHash: () => string | undefined
  getAllowlist: () => DispatchAgentTarget[]
  listAgents: (targets: DispatchAgentTarget[]) => Promise<DispatchGrokAgentOption[]>
  runTask: (target: DispatchAgentTarget, task: string, signal: AbortSignal) => Promise<string>
  shouldConfirmTask?: () => boolean
  confirmTask?: (info: { agentName: string; task: string }) => Promise<boolean>
  registry?: DispatchTaskRegistry
  defaultWaitMs?: number
  maxWaitMs?: number
  onActivity?: () => void
}

export interface RunningDispatchServer {
  readonly localUrl: string
  readonly mcpUrl: string
  readonly port: number
  close(): Promise<void>
}

/** Cryptographically random 256-bit Bearer token (base64url, 43 chars). */
export function generateDispatchToken(): string {
  return randomBytes(32).toString('base64url')
}

export function hashDispatchToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export function verifyDispatchBearer(header: string | string[] | undefined, expectedHashHex: string | undefined): boolean {
  if (!expectedHashHex || typeof header !== 'string') return false
  const match = /^Bearer\s+([A-Za-z0-9_-]+)$/i.exec(header.trim())
  if (!match) return false
  const suppliedHash = Buffer.from(hashDispatchToken(match[1]!), 'hex')
  const expectedHash = Buffer.from(expectedHashHex, 'hex')
  if (suppliedHash.length !== expectedHash.length) return false
  return timingSafeEqual(suppliedHash, expectedHash)
}

export function canonicalDispatchAgentId(accountId: string, agentId: string): string {
  return `${accountId.trim()}:${agentId.trim()}`
}

/**
 * Resolve a caller-supplied `agent_id` strictly against the allowlist.
 * Canonical `${accountId}:${agentId}` ids always match; a bare `agentId` is
 * accepted only when it uniquely identifies a single allowlisted target.
 */
export function resolveAllowedTarget(
  rawAgentId: unknown,
  allowlist: readonly DispatchAgentTarget[]
): DispatchAgentTarget | undefined {
  if (typeof rawAgentId !== 'string') return undefined
  const input = rawAgentId.trim()
  if (!input || input.length > 512) return undefined
  for (const target of allowlist) {
    if (canonicalDispatchAgentId(target.accountId, target.agentId) === input) {
      return { accountId: target.accountId, agentId: target.agentId }
    }
  }
  const matches = allowlist.filter((target) => target.agentId === input)
  if (matches.length === 1) {
    return { accountId: matches[0]!.accountId, agentId: matches[0]!.agentId }
  }
  return undefined
}

function jsonResult(payload: unknown, isError = false): CallToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(payload) }]
  }
}

function writeJson(res: import('node:http').ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(payload.byteLength),
    'Cache-Control': 'no-store',
    ...headers
  })
  res.end(payload)
}

export async function startDispatchMcpServer(deps: DispatchServerDeps): Promise<RunningDispatchServer> {
  const registry = deps.registry ?? new DispatchTaskRegistry()
  const maxWaitMs = deps.maxWaitMs ?? DISPATCH_MAX_WAIT_MS
  const defaultWaitMs = Math.min(maxWaitMs, deps.defaultWaitMs ?? DISPATCH_DEFAULT_WAIT_MS)
  const inFlight = new Map<string, AbortController>()

  const handleToolCall = async (name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
    if (name === 'list_agents') {
      const allowlist = deps.getAllowlist()
      if (allowlist.length === 0) return jsonResult({ agents: [] })
      const agents = await deps.listAgents(allowlist)
      return jsonResult({
        agents: agents.map((agent) => ({
          id: agent.id,
          name: agent.name,
          description: agent.description
        }))
      })
    }

    if (name === 'delegate_task') {
      const target = resolveAllowedTarget(args['agent_id'], deps.getAllowlist())
      if (!target) {
        return jsonResult(
          {
            error: 'agent_not_allowed',
            message: 'This agent_id is not in the BotArk connector allowlist. Call list_agents to see allowed agents.'
          },
          true
        )
      }
      const rawTask = args['task']
      const task = typeof rawTask === 'string' ? rawTask.trim() : ''
      if (!task || task.length > DISPATCH_MAX_TASK_CHARS) {
        return jsonResult(
          {
            error: 'invalid_task',
            message: `task must be a non-empty string up to ${DISPATCH_MAX_TASK_CHARS} characters.`
          },
          true
        )
      }

      if (deps.shouldConfirmTask?.() && deps.confirmTask) {
        let agentName = target.agentId
        try {
          const [matched] = await deps.listAgents([target])
          if (matched?.name) agentName = matched.name
        } catch {
          /* fall back to the id for the approval prompt */
        }
        const approved = await deps.confirmTask({ agentName, task }).catch(() => false)
        if (!approved) {
          return jsonResult(
            { error: 'declined', message: 'The user declined this task on the BotArk desktop.' },
            true
          )
        }
      }

      const record = registry.create(target)
      const taskId = record.taskId
      const controller = new AbortController()
      inFlight.set(taskId, controller)
      const timeout = setTimeout(() => controller.abort(), maxWaitMs)
      timeout.unref?.()

      const execution = deps
        .runTask(target, task, controller.signal)
        .then((result) => {
          registry.complete(taskId, result)
        })
        .catch((error: unknown) => {
          const message = controller.signal.aborted
            ? 'Timed out waiting for the Grok agent reply.'
            : error instanceof Error
              ? error.message
              : String(error)
          registry.fail(taskId, message)
        })
        .finally(() => {
          clearTimeout(timeout)
          inFlight.delete(taskId)
        })

      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        execution,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, defaultWaitMs)
          timer.unref?.()
        })
      ])
      clearTimeout(timer)
      deps.onActivity?.()
      return jsonResult(registry.view(taskId) ?? { task_id: taskId, status: 'running' })
    }

    if (name === 'get_task_result') {
      const rawId = args['task_id']
      if (typeof rawId !== 'string' || !rawId.trim() || rawId.length > 128) {
        return jsonResult({ error: 'invalid_task_id', message: 'task_id must be a non-empty string.' }, true)
      }
      const view = registry.view(rawId.trim())
      if (!view) {
        return jsonResult({ task_id: rawId.trim(), status: 'not_found', error: 'Task not found or expired.' })
      }
      return jsonResult(view)
    }

    return jsonResult({ error: 'unknown_tool', message: `Unknown tool: ${name}` }, true)
  }

  const http: HttpServer = createServer((req, res) => {
    void (async () => {
      if (req.headers.origin) {
        writeJson(res, 403, { error: 'forbidden' })
        return
      }
      if (!verifyDispatchBearer(req.headers.authorization, deps.getTokenHash())) {
        writeJson(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' })
        return
      }
      deps.onActivity?.()

      const pathname = (req.url ?? '/').split('?')[0]?.replace(/\/+$/, '') || '/'
      if (pathname !== '/mcp') {
        writeJson(res, 404, { error: 'not_found' })
        return
      }
      const contentLength = Number(req.headers['content-length'] ?? 0)
      if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BODY_BYTES) {
        writeJson(res, 413, { error: 'payload_too_large' })
        return
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' })
        return
      }

      const server = new Server(
        { name: 'botark-dispatch', version: '1.0.0' },
        { capabilities: { tools: {} } }
      )
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: 'list_agents',
            description:
              'List the BotArk / Grok Bot agents this connector is allowed to delegate tasks to. Returns { agents: [{ id, name, description }] }.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false }
          },
          {
            name: 'delegate_task',
            description:
              'Delegate one self-contained task to an allowlisted BotArk / Grok Bot agent in a fresh, isolated conversation. ' +
              'Pass only the current task text in `task` (never forward chat history or private transcripts). ' +
              'Returns { task_id, status, result } when finished, or { task_id, status: "running" } if still working—poll get_task_result with that task_id.',
            inputSchema: {
              type: 'object',
              properties: {
                agent_id: { type: 'string', description: 'The `id` of an agent returned by list_agents.' },
                task: { type: 'string', description: 'The self-contained task instruction to send to the agent.' }
              },
              required: ['agent_id', 'task'],
              additionalProperties: false
            }
          },
          {
            name: 'get_task_result',
            description:
              'Check the status and result of a task previously started with delegate_task. Returns { task_id, status, result? }.',
            inputSchema: {
              type: 'object',
              properties: {
                task_id: { type: 'string', description: 'The task_id returned by delegate_task.' }
              },
              required: ['task_id'],
              additionalProperties: false
            }
          }
        ]
      }))
      server.setRequestHandler(CallToolRequestSchema, async (call) => {
        try {
          return await handleToolCall(call.params.name, call.params.arguments ?? {})
        } catch (error) {
          return jsonResult(
            { error: 'dispatch_failed', message: error instanceof Error ? error.message : String(error) },
            true
          )
        }
      })

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true
      })
      res.on('close', () => {
        void server.close()
      })
      try {
        await server.connect(transport)
        await transport.handleRequest(req, res)
      } catch {
        if (!res.headersSent) writeJson(res, 500, { error: 'internal_error' })
        else res.end()
      }
    })()
  })

  try {
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject)
      http.listen(0, LOOPBACK_HOST, resolve)
    })
  } catch (error) {
    http.close()
    throw error
  }
  const address = http.address()
  if (!address || typeof address === 'string') {
    http.close()
    throw new Error('Dispatch MCP listener unavailable')
  }
  const localUrl = `http://${LOOPBACK_HOST}:${address.port}`
  return {
    localUrl,
    mcpUrl: `${localUrl}/mcp`,
    port: address.port,
    async close(): Promise<void> {
      for (const controller of inFlight.values()) controller.abort()
      inFlight.clear()
      await new Promise<void>((resolve) => {
        http.closeAllConnections?.()
        http.close(() => resolve())
      })
    }
  }
}
