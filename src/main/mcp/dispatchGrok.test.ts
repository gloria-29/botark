import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GrokRpcResponse } from '@shared/ipc'

const mocks = vi.hoisted(() => ({
  runGrokRpc: vi.fn(),
  listGrokAccountIds: vi.fn(),
  loadGrokCredential: vi.fn(),
  extractAccountHandleFromJwt: vi.fn()
}))

vi.mock('../grok/grokRpc', () => ({ runGrokRpc: mocks.runGrokRpc }))
vi.mock('../grok/grokSandAuth', () => ({
  listGrokAccountIds: mocks.listGrokAccountIds,
  loadGrokCredential: mocks.loadGrokCredential,
  extractAccountHandleFromJwt: mocks.extractAccountHandleFromJwt
}))

import { listGrokAgentsForAccounts, runDelegatedGrokTask } from './dispatchGrok'

function ok(data: unknown): GrokRpcResponse {
  return { ok: true, data }
}

describe('dispatchGrok', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('starts a fresh Grok conversation, sends only the task text, and waits for the reply', async () => {
    mocks.runGrokRpc.mockImplementation(async (req: { op: string; method?: string }) => {
      if (req.op === 'listTranscriptEntries') return ok({ currentUpdatedSeq: '42' })
      if (req.op === 'call' && req.method === 'StartFreshGrokBotConversation') return ok({})
      if (req.op === 'sendUserMessage') return ok({ delivery: 1 })
      if (req.op === 'watchUntilReply') {
        return ok({
          text: 'Latest reply',
          messages: [{ text: 'Part one.' }, { text: 'Part two.' }]
        })
      }
      throw new Error(`Unexpected op ${req.op}`)
    })

    const controller = new AbortController()
    const result = await runDelegatedGrokTask(
      { accountId: 'acc-1', agentId: 'agent-1' },
      'Summarize today’s AI news in Chinese',
      controller.signal
    )
    expect(result).toBe('Part one.\n\nPart two.')

    const ops = mocks.runGrokRpc.mock.calls.map(([req]) => req)
    expect(ops[0]).toMatchObject({ op: 'listTranscriptEntries', accountId: 'acc-1', agentId: 'agent-1', watermarkOnly: true })
    expect(ops[1]).toEqual({
      accountId: 'acc-1',
      op: 'call',
      method: 'StartFreshGrokBotConversation',
      params: { agent_id: 'agent-1' }
    })
    expect(ops[2]).toMatchObject({
      op: 'sendUserMessage',
      accountId: 'acc-1',
      agentId: 'agent-1',
      text: 'Summarize today’s AI news in Chinese'
    })
    expect(ops[2].attachments).toBeUndefined()
    expect(ops[3]).toMatchObject({
      op: 'watchUntilReply',
      accountId: 'acc-1',
      agentId: 'agent-1',
      afterMessageId: ops[2].messageId,
      afterUpdatedSeq: '42'
    })
  })

  it('surfaces Grok send refusals and failed turns as errors', async () => {
    mocks.runGrokRpc.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'listTranscriptEntries') return ok({})
      if (req.op === 'call') return ok({})
      if (req.op === 'sendUserMessage') return { ok: false, status: 422, message: 'Message refused' }
      return ok({})
    })
    await expect(
      runDelegatedGrokTask({ accountId: 'a', agentId: 'b' }, 'hi', new AbortController().signal)
    ).rejects.toThrow('Message refused')

    mocks.runGrokRpc.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'watchUntilReply') return ok({ text: '', messages: [], turnFailed: { code: 'TURN_FAILED', summary: 'Agent crashed' } })
      return ok({})
    })
    await expect(
      runDelegatedGrokTask({ accountId: 'a', agentId: 'b' }, 'hi', new AbortController().signal)
    ).rejects.toThrow('Agent crashed')
  })

  it('lists agents per signed-in account without exposing credentials', async () => {
    mocks.listGrokAccountIds.mockReturnValue(['acc-1', 'acc-offline'])
    mocks.loadGrokCredential.mockImplementation(async (accountId: string) =>
      accountId === 'acc-1' ? { tokens: { accessToken: 'secret-jwt' } } : undefined
    )
    mocks.extractAccountHandleFromJwt.mockReturnValue('alice@example.com')
    mocks.runGrokRpc.mockImplementation(async (req: { accountId: string }) => {
      if (req.accountId === 'acc-offline') return { ok: false, status: 401, message: 'Not signed in' }
      return ok({
        agents: [
          { agent_id: 'a1', name: 'Alpha', description: 'Research helper' },
          { id: 'a2', title: 'Beta' }
        ]
      })
    })

    const agents = await listGrokAgentsForAccounts()
    expect(agents).toEqual([
      {
        accountId: 'acc-1',
        agentId: 'a1',
        id: 'acc-1:a1',
        name: 'Alpha',
        description: 'Research helper',
        accountLabel: 'alice@example.com'
      },
      {
        accountId: 'acc-1',
        agentId: 'a2',
        id: 'acc-1:a2',
        name: 'Beta',
        description: '',
        accountLabel: 'alice@example.com'
      }
    ])
    expect(JSON.stringify(agents)).not.toContain('secret-jwt')
  })
})
