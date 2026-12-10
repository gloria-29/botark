import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { DispatchAgentTarget, DispatchGrokAgentOption } from '@shared/dispatchMcp'
import {
  generateDispatchToken,
  hashDispatchToken,
  resolveAllowedTarget,
  startDispatchMcpServer,
  verifyDispatchBearer,
  type RunningDispatchServer
} from './dispatchServer'

const ALL_AGENTS: DispatchGrokAgentOption[] = [
  {
    accountId: 'acc-1',
    agentId: 'agent-research',
    id: 'acc-1:agent-research',
    name: 'Research Bot',
    description: 'Finds and summarizes sources',
    accountLabel: 'researcher@example.com'
  },
  {
    accountId: 'acc-1',
    agentId: 'agent-private',
    id: 'acc-1:agent-private',
    name: 'Private Bot',
    description: 'Not allowlisted',
    accountLabel: 'researcher@example.com'
  },
  {
    accountId: 'acc-2',
    agentId: 'agent-writer',
    id: 'acc-2:agent-writer',
    name: 'Writer Bot',
    description: 'Drafts documents',
    accountLabel: 'writer@example.com'
  }
]

describe('dispatch MCP bearer auth & allowlist helpers', () => {
  it('generates 256-bit tokens and verifies only the exact SHA-256 match', () => {
    const token = generateDispatchToken()
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const hash = hashDispatchToken(token)
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(hash).not.toContain(token)

    expect(verifyDispatchBearer(`Bearer ${token}`, hash)).toBe(true)
    expect(verifyDispatchBearer(`bearer ${token}`, hash)).toBe(true)
    expect(verifyDispatchBearer(undefined, hash)).toBe(false)
    expect(verifyDispatchBearer('', hash)).toBe(false)
    expect(verifyDispatchBearer('Basic abc', hash)).toBe(false)
    expect(verifyDispatchBearer(`Bearer ${generateDispatchToken()}`, hash)).toBe(false)
    expect(verifyDispatchBearer(`Bearer ${token}`, undefined)).toBe(false)
  })

  it('resolves canonical ids and unambiguous bare ids strictly within the allowlist', () => {
    const allowlist: DispatchAgentTarget[] = [{ accountId: 'acc-1', agentId: 'agent-research' }]
    expect(resolveAllowedTarget('acc-1:agent-research', allowlist)).toEqual(allowlist[0])
    expect(resolveAllowedTarget('agent-research', allowlist)).toEqual(allowlist[0])
    expect(resolveAllowedTarget('agent-private', allowlist)).toBeUndefined()
    expect(resolveAllowedTarget('acc-2:agent-research', allowlist)).toBeUndefined()
    expect(resolveAllowedTarget('', allowlist)).toBeUndefined()
    expect(resolveAllowedTarget(42, allowlist)).toBeUndefined()
  })
})

describe('dispatch MCP HTTP server', () => {
  let server: RunningDispatchServer | undefined
  const clients: Client[] = []

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => undefined)
    await server?.close()
    server = undefined
  })

  async function connectClient(url: string, token: string): Promise<Client> {
    const client = new Client({ name: 'test-dot', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }
    })
    await client.connect(transport)
    clients.push(client)
    return client
  }

  function parseToolJson(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
    const content = result.content as Array<{ type: string; text: string }>
    return JSON.parse(content[0]!.text) as Record<string, unknown>
  }

  it('rejects missing, malformed, or wrong bearer tokens with 401 and browser origins with 403', async () => {
    const token = generateDispatchToken()
    server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => [],
      listAgents: async () => [],
      runTask: async () => 'ok'
    })
    expect(server.localUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)

    const noAuth = await fetch(server.mcpUrl, { method: 'POST', body: '{}' })
    expect(noAuth.status).toBe(401)

    const wrongAuth = await fetch(server.mcpUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${generateDispatchToken()}` },
      body: '{}'
    })
    expect(wrongAuth.status).toBe(401)

    const browserOrigin = await fetch(server.mcpUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Origin: 'https://evil.example' },
      body: '{}'
    })
    expect(browserOrigin.status).toBe(403)

    const client = await connectClient(server.mcpUrl, token)
    const tools = await client.listTools()
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual(['delegate_task', 'get_task_result', 'list_agents'])
  })

  it('lists only allowlisted agents and rejects delegate_task for non-allowlisted agents', async () => {
    const token = generateDispatchToken()
    let allowlist: DispatchAgentTarget[] = [{ accountId: 'acc-1', agentId: 'agent-research' }]
    const runTask = vi.fn(async () => 'done')

    server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => allowlist,
      listAgents: async (targets) => {
        const keys = new Set(targets.map((t) => `${t.accountId}:${t.agentId}`))
        return ALL_AGENTS.filter((agent) => keys.has(agent.id))
      },
      runTask
    })

    const client = await connectClient(server.mcpUrl, token)
    const listed = parseToolJson(await client.callTool({ name: 'list_agents', arguments: {} }))
    expect(listed).toEqual({
      agents: [{ id: 'acc-1:agent-research', name: 'Research Bot', description: 'Finds and summarizes sources' }]
    })

    const blocked = await client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-private', task: 'Read private notes' }
    })
    expect(blocked.isError).toBe(true)
    expect(parseToolJson(blocked)['error']).toBe('agent_not_allowed')
    expect(runTask).not.toHaveBeenCalled()

    allowlist = [{ accountId: 'acc-2', agentId: 'agent-writer' }]
    const revoked = await client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-research', task: 'Summarize this' }
    })
    expect(revoked.isError).toBe(true)
    expect(runTask).not.toHaveBeenCalled()
  })

  it('sends only the task text to the allowlisted target and returns the completed result', async () => {
    const token = generateDispatchToken()
    const allowlist: DispatchAgentTarget[] = [{ accountId: 'acc-1', agentId: 'agent-research' }]
    const runTask = vi.fn(async (target: DispatchAgentTarget, task: string) => {
      expect(target).toEqual(allowlist[0])
      expect(task).toBe('Summarize https://example.com in 3 bullets')
      return '• Point 1\n• Point 2\n• Point 3'
    })

    server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => allowlist,
      listAgents: async () => ALL_AGENTS.slice(0, 1),
      runTask
    })

    const client = await connectClient(server.mcpUrl, token)
    const res = await client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-research', task: '  Summarize https://example.com in 3 bullets  ' }
    })
    expect(res.isError).toBeFalsy()
    const payload = parseToolJson(res)
    expect(payload['status']).toBe('completed')
    expect(payload['result']).toBe('• Point 1\n• Point 2\n• Point 3')
    expect(typeof payload['task_id']).toBe('string')
    expect(runTask).toHaveBeenCalledTimes(1)
  })

  it('returns running when a task outlives the inline wait, then serves the finished result via get_task_result', async () => {
    const token = generateDispatchToken()
    let finishTask!: (value: string) => void
    const pending = new Promise<string>((resolve) => {
      finishTask = resolve
    })

    server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => [{ accountId: 'acc-1', agentId: 'agent-research' }],
      listAgents: async () => ALL_AGENTS.slice(0, 1),
      runTask: () => pending,
      defaultWaitMs: 40
    })

    const client = await connectClient(server.mcpUrl, token)
    const started = parseToolJson(
      await client.callTool({
        name: 'delegate_task',
        arguments: { agent_id: 'acc-1:agent-research', task: 'Long research task' }
      })
    )
    expect(started['status']).toBe('running')
    const taskId = started['task_id'] as string
    expect(taskId).toBeTruthy()

    expect(parseToolJson(await client.callTool({ name: 'get_task_result', arguments: { task_id: taskId } }))['status']).toBe('running')

    finishTask('Final report')
    await new Promise((resolve) => setTimeout(resolve, 20))

    const finished = parseToolJson(await client.callTool({ name: 'get_task_result', arguments: { task_id: taskId } }))
    expect(finished).toEqual({ task_id: taskId, status: 'completed', result: 'Final report' })
  })

  it('marks tasks failed when the executor rejects or times out', async () => {
    const token = generateDispatchToken()
    server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => [{ accountId: 'acc-1', agentId: 'agent-research' }],
      listAgents: async () => ALL_AGENTS.slice(0, 1),
      runTask: async (_target, _task, signal) => {
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
        throw new Error('aborted')
      },
      defaultWaitMs: 20,
      maxWaitMs: 60
    })

    const client = await connectClient(server.mcpUrl, token)
    const started = parseToolJson(
      await client.callTool({
        name: 'delegate_task',
        arguments: { agent_id: 'acc-1:agent-research', task: 'Will time out' }
      })
    )
    expect(started['status']).toBe('running')
    await new Promise((resolve) => setTimeout(resolve, 80))
    const failed = parseToolJson(
      await client.callTool({ name: 'get_task_result', arguments: { task_id: started['task_id'] as string } })
    )
    expect(failed['status']).toBe('failed')
    expect(String(failed['error'])).toContain('Timed out')
  })

  it('asks for desktop confirmation when enabled and blocks declined tasks', async () => {
    const token = generateDispatchToken()
    let confirmEach = true
    const confirmTask = vi.fn(async () => false)
    const runTask = vi.fn(async () => 'should not run')

    server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => [{ accountId: 'acc-1', agentId: 'agent-research' }],
      listAgents: async () => ALL_AGENTS.slice(0, 1),
      runTask,
      shouldConfirmTask: () => confirmEach,
      confirmTask
    })

    const client = await connectClient(server.mcpUrl, token)
    const declined = await client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-research', task: 'Draft a tweet' }
    })
    expect(declined.isError).toBe(true)
    expect(parseToolJson(declined)['error']).toBe('declined')
    expect(confirmTask).toHaveBeenCalledWith({ agentName: 'Research Bot', task: 'Draft a tweet' })
    expect(runTask).not.toHaveBeenCalled()

    confirmEach = false
    const allowed = await client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-research', task: 'Draft a tweet' }
    })
    expect(confirmTask).toHaveBeenCalledTimes(1)
    expect(parseToolJson(allowed)['status']).toBe('completed')
  })
})
