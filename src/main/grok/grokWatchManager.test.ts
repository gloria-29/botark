import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GrokMainEvent } from '@shared/ipc'
import {
  ensureGrokAccountWatch,
  restartGrokAccountWatch,
  stopGrokAccountWatch
} from './grokWatchManager'
import { GrokConnectError, type GrokConnectClient } from './connectClient'

vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, value?: unknown, opts?: { signal?: AbortSignal }) =>
    new Promise((resolve, reject) => {
      if (opts?.signal?.aborted) return reject(opts.signal.reason)
      const onAbort = () => {
        clearTimeout(timer)
        reject(opts?.signal?.reason)
      }
      const timer = setTimeout(() => {
        opts?.signal?.removeEventListener('abort', onAbort)
        resolve(value)
      }, ms)
      opts?.signal?.addEventListener('abort', onAbort, { once: true })
    })
}))

function b64Json(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64')
}

function untilAborted(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) resolve()
    else signal?.addEventListener('abort', () => resolve(), { once: true })
  })
}

const assistant = (id: string, seq: number, text = id, streaming = false) => ({
  entry_id: id, kind: 'send-message', seq: String(seq), content: text, is_streaming: streaming
})

function watchHarness(watermarks: Record<string, string> = {}) {
  const listTranscriptEntries = vi.fn(async ({ sessionId }: { agentId: string; sessionId: string }) => ({
    generation: 3,
    current_updated_seq: watermarks[sessionId] ?? '0',
    entries: []
  }))
  const watchTranscripts = vi.fn(async function* (_req: unknown, signal?: AbortSignal) {
    await untilAborted(signal)
  })
  const client = { listTranscriptEntries, watchTranscripts } as unknown as GrokConnectClient
  return { client, listTranscriptEntries, watchTranscripts }
}

describe('grokWatchManager', () => {
  const accountId = 'acc_watch_test'

  afterEach(() => {
    stopGrokAccountWatch(accountId)
  })

  it('processes WatchGrokBotTranscripts frames: agent_state, rows multi-bubble, presigned media, approvals, and turn_failed', async () => {
    const emitted: GrokMainEvent[] = []
    let seeded = false

    const fakeClient = {
      resolveAttachmentReads: async ({ paths }: { paths: string[] }) => ({
        reads: paths.map((p) => ({
          path: p,
          url: `https://signed.cursor.sh${p}`,
          expiresAtMs: Date.now() + 60_000,
          contentType: 'image/png'
        }))
      }),
      listTranscriptEntries: async () => {
        if (!seeded) {
          seeded = true
          return { generation: 1, entries: [] }
        }
        return {
          generation: 1,
          entries: [
            {
              seq: '10',
              entry_kind: 'send-message',
              entry_id: 'tbs_backfill',
              body: b64Json({
                kind: 'send-message',
                id: 'tbs_backfill',
                message: { type: 'text', content: '补洞恢复的历史消息' }
              })
            }
          ]
        }
      },
      watchTranscripts: async function* (
        _req: unknown,
        signal?: AbortSignal
      ): AsyncGenerator<Record<string, unknown>, void, void> {
        yield {
          agent_state: {
            agent_id: 'agent-1',
            is_running: true,
            is_composing_message: true,
            has_running_subagents: true
          }
        }
        yield {
          rows: {
            agent_id: 'agent-1',
            entries: [
              {
                seq: '1',
                entry_kind: 'send-message',
                entry_id: 'tbs1',
                body: b64Json({
                  kind: 'send-message',
                  id: 'tbs1',
                  message: { type: 'text', content: '第一条确认气泡' }
                })
              },
              {
                seq: '2',
                entry_kind: 'send-message',
                entry_id: 'tbs2',
                body: b64Json({
                  kind: 'send-message',
                  id: 'tbs2',
                  message: {
                    type: 'attachment',
                    path: '/box/chart.png',
                    name: 'chart.png',
                    mimeType: 'image/png'
                  }
                })
              },
              {
                seq: '3',
                entry_kind: 'send-message',
                entry_id: 'tbs3',
                body: b64Json({
                  kind: 'send-message',
                  id: 'tbs3',
                  message: {
                    type: 'auto-review-approval',
                    approval: {
                      requestId: 'ar_1',
                      surface: 'github',
                      title: 'Create PR on repo',
                      status: 'pending'
                    }
                  }
                })
              }
            ]
          }
        }
        yield {
          turn_failed: {
            agent_id: 'agent-1',
            code: 'RATE_LIMITED',
            summary: '429 quota exceeded'
          }
        }
        await new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve()
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      }
    } as unknown as GrokConnectClient

    const handle = ensureGrokAccountWatch({
      accountId,
      agentIds: ['agent-1'],
      createClient: async () => fakeClient,
      emit: (e) => emitted.push(e)
    })

    await new Promise((r) => setTimeout(r, 80))

    // 1. Live activity emitted
    expect(emitted.some((e) => e.type === 'activity' && e.busy === true)).toBe(true)

    // 2. Multi-bubble stream replies emitted with presigned attachment URL
    const streamEvents = emitted.filter(
      (e): e is Extract<GrokMainEvent, { type: 'stream' }> => e.type === 'stream'
    )
    expect(streamEvents.some((s) => s.messageId.includes('tbs1') && s.text === '第一条确认气泡')).toBe(
      true
    )
    const imgMsg = streamEvents.find((s) => s.messageId.includes('tbs2'))
    expect(imgMsg?.media?.[0]?.path).toBe('https://signed.cursor.sh/box/chart.png')

    // 3. Approval tracked and removable
    expect(handle.listApprovals('agent-1')).toHaveLength(1)
    expect(handle.listApprovals('agent-1')[0]!.requestId).toBe('ar_1')
    handle.removeApproval(handle.listApprovals('agent-1')[0]!.id)
    expect(handle.listApprovals('agent-1')).toHaveLength(0)

    // 4. Turn failure surfaced
    expect(emitted.some((e) => e.type === 'turn_failed' && e.code === 'RATE_LIMITED')).toBe(true)
  })

  it('backfills missed assistant messages on cursor_too_old, hydrates body_omitted entries, emits message_deleted, and fans out to multiple conversations', async () => {
    const emitted: GrokMainEvent[] = []
    let watchAttempt = 0
    let listCallCount = 0

    const fakeClient = {
      resolveAttachmentReads: async () => ({ reads: [] }),
      listTranscriptEntries: async (args: { beforeSeq?: string; limit?: number }) => {
        listCallCount++
        // 1st call: initial watermark seed (seq 5)
        if (listCallCount === 1) {
          return {
            generation: 1,
            entries: [
              {
                seq: '5',
                updated_seq: '5',
                entry_kind: 'send-message',
                entry_id: 'tbs_seed_5',
                body: b64Json({
                  kind: 'send-message',
                  id: 'tbs_seed_5',
                  message: { type: 'text', content: 'initial seed' }
                })
              }
            ]
          }
        }
        // Targeted hydration call for body_omitted entry (seq 20 -> beforeSeq '21')
        if (args.beforeSeq === '21') {
          return {
            generation: 1,
            entries: [
              {
                seq: '20',
                updated_seq: '20',
                entry_kind: 'send-message',
                entry_id: 'tbs_omitted_20',
                body: b64Json({
                  kind: 'send-message',
                  id: 'tbs_omitted_20',
                  message: { type: 'text', content: '完整水合后的大体积报告正文' }
                })
              }
            ]
          }
        }
        // Backfill call after cursor_too_old (contains seq 5 old + seq 12 missed gap)
        return {
          generation: 1,
          entries: [
            {
              seq: '5',
              updated_seq: '5',
              entry_kind: 'send-message',
              entry_id: 'tbs_seed_5',
              body: b64Json({
                kind: 'send-message',
                id: 'tbs_seed_5',
                message: { type: 'text', content: 'initial seed' }
              })
            },
            {
              seq: '12',
              updated_seq: '12',
              entry_kind: 'send-message',
              entry_id: 'tbs_gap_12',
              body: b64Json({
                kind: 'send-message',
                id: 'tbs_gap_12',
                message: { type: 'text', content: '断线期间错过的补洞回复' }
              })
            }
          ]
        }
      },
      watchTranscripts: async function* (
        _req: unknown,
        signal?: AbortSignal
      ): AsyncGenerator<Record<string, unknown>, void, void> {
        watchAttempt++
        if (watchAttempt === 1) {
          yield {
            cursor_too_old: {
              agent_id: 'agent-1'
            }
          }
          await new Promise<void>((resolve) => {
            if (signal?.aborted) return resolve()
            signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          return
        }
        // 2nd stream connection after cursor_too_old reconnect:
        // Deliver a body_omitted entry + a delete entry
        yield {
          rows: {
            agent_id: 'agent-1',
            entries: [
              {
                seq: '20',
                updated_seq: '20',
                entry_kind: 'send-message',
                entry_id: 'tbs_omitted_20',
                body_omitted: true
              }
            ],
            deletes: [
              {
                seq: '12',
                updated_seq: '21',
                entry_id: 'tbs_retracted_99'
              }
            ]
          }
        }
        await new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve()
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      }
    } as unknown as GrokConnectClient

    ensureGrokAccountWatch({
      accountId,
      agentIds: ['agent-1'],
      conversationMap: { 'agent-1': ['bot_main', 'bot_pinned'] },
      createClient: async () => fakeClient,
      emit: (e) => emitted.push(e)
    })

    await new Promise((r) => setTimeout(r, 120))

    const streamEvents = emitted.filter(
      (e): e is Extract<GrokMainEvent, { type: 'stream' }> => e.type === 'stream'
    )

    // 1. Seed entry (seq 5) was NOT re-emitted, while missed gap entry (seq 12) WAS backfilled to both bots!
    expect(streamEvents.some((s) => s.messageId === 'grok_tbs_seed_5')).toBe(false)
    const gapEvents = streamEvents.filter((s) => s.messageId === 'grok_tbs_gap_12')
    expect(gapEvents.map((g) => g.conversationId).sort()).toEqual(['bot_main', 'bot_pinned'])
    expect(gapEvents[0]!.text).toBe('断线期间错过的补洞回复')

    // 2. body_omitted entry (seq 20) was hydrated via listTranscriptEntries before emitting!
    const omittedEvents = streamEvents.filter((s) => s.messageId === 'grok_tbs_omitted_20')
    expect(omittedEvents).toHaveLength(2)
    expect(omittedEvents[0]!.text).toBe('完整水合后的大体积报告正文')

    // 3. rows.deletes emitted message_deleted event
    const delEvent = emitted.find(
      (e): e is Extract<GrokMainEvent, { type: 'message_deleted' }> => e.type === 'message_deleted'
    )
    expect(delEvent).toBeDefined()
    expect(delEvent!.messageIds).toEqual(['grok_tbs_retracted_99'])
  })

  it('publishes completed zero-seq replay, applies a newer revision after reconnect, and deduplicates replayed rows', async () => {
    const emitted = vi.fn<(event: GrokMainEvent) => void>()
    let attempts = 0
    const watchTranscripts = vi.fn(async function* (_req: unknown, signal?: AbortSignal) {
      const rows = ++attempts === 1
        ? [assistant('reply', 1, 'partial', true), assistant('complete', 2)]
        : [assistant('reply', 1, 'partial', true), assistant('complete', 2),
          { ...assistant('reply', 1, 'final'), updated_seq: '3' }]
      yield { rows: { agent_id: 'agent', entries: rows, replay: true } }
      await untilAborted(signal)
    })
    const watch = ensureGrokAccountWatch({ accountId, agentIds: ['agent'], emit: emitted,
      createClient: async () => ({ watchTranscripts, listTranscriptEntries: async () => ({ entries: [] }) }) as unknown as GrokConnectClient })
    await vi.waitFor(() => expect(emitted).toHaveBeenCalledTimes(2))
    watch.rebindNetwork()
    await vi.waitFor(() => expect(emitted).toHaveBeenCalledTimes(3))
    expect(emitted.mock.calls.map(([event]) => event.type === 'stream' && [event.messageId, event.text, event.done])).toEqual([
      ['grok_reply', 'partial', false], ['grok_complete', 'complete', true], ['grok_reply', 'final', true]
    ])
  })

  it('paginates an expired cursor back to its prior watermark and emits the full gap in order', async () => {
    const emitted = vi.fn<(event: GrokMainEvent) => void>()
    const listTranscriptEntries = vi.fn(async ({ beforeSeq, limit }: { beforeSeq?: string; limit?: number }) => ({
      generation: 1,
      entries: limit === 20 ? [assistant('baseline', 5)] : beforeSeq === '9'
        ? [assistant('gap-6', 6), assistant('baseline', 5)]
        : [assistant('latest', 10), assistant('gap-9', 9)]
    }))
    let attempt = 0
    const watchTranscripts = vi.fn(async function* (_req: unknown, signal?: AbortSignal) {
      if (++attempt === 1) yield { cursor_too_old: { agent_id: 'agent', session_id: 'session' } }
      await untilAborted(signal)
    })
    ensureGrokAccountWatch({ accountId, targets: [{ agentId: 'agent', sessionId: 'session' }], emit: emitted,
      createClient: async () => ({ watchTranscripts, listTranscriptEntries }) as unknown as GrokConnectClient })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(2))
    expect(listTranscriptEntries.mock.calls.map(([req]) => req.beforeSeq)).toEqual([undefined, undefined, '9'])
    expect(emitted.mock.calls.map(([event]) => event.type === 'stream' && event.messageId)).toEqual([
      'grok_gap-6', 'grok_gap-9', 'grok_latest'
    ])
    expect(watchTranscripts.mock.calls[1]?.[0]).toMatchObject({ cursors: [{ session_id: 'session', after_updated_seq: '10' }] })
  })

  it('keeps each session cursor and presigned attachment URL separate for the same agent', async () => {
    const listTranscriptEntries = vi.fn(async ({ sessionId }: { sessionId: string }) => ({
      entries: [assistant('initial', sessionId === 'first' ? 11 : 22)]
    }))
    const resolveAttachmentReads = vi.fn(async ({ sessionId }: { sessionId: string }) => ({ reads: [
      { path: '/box/shared.png', url: `https://fixture.example/${sessionId}`, expiresAtMs: Date.now() + 90_000 }
    ] }))
    const watchTranscripts = vi.fn(async function* (_req: unknown, signal?: AbortSignal) { await untilAborted(signal) })
    const client = { listTranscriptEntries, resolveAttachmentReads, watchTranscripts } as unknown as GrokConnectClient
    const watch = ensureGrokAccountWatch({ accountId, emit: vi.fn(), createClient: async () => client,
      targets: [{ agentId: 'agent', sessionId: 'first' }, { agentId: 'agent', sessionId: 'second' }] })
    const media = [{ path: '/box/shared.png', kind: 'image' as const }]
    expect((await watch.resolveMediaUrls(client, 'agent', 'first', media))?.[0]?.path).toBe('https://fixture.example/first')
    expect((await watch.resolveMediaUrls(client, 'agent', 'second', media))?.[0]?.path).toBe('https://fixture.example/second')
    await watch.resolveMediaUrls(client, 'agent', 'first', media)
    expect(resolveAttachmentReads).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledOnce())
    expect(watchTranscripts.mock.calls[0]?.[0]).toMatchObject({ cursors: [
      { session_id: 'first', after_updated_seq: '11' }, { session_id: 'second', after_updated_seq: '22' }
    ] })
  })

  it('backs off after clean EOF and wakes early when the connection is rebound', async () => {
    const watchTranscripts = vi.fn(async function* () { yield { ping: {} } })
    const watch = ensureGrokAccountWatch({ accountId, emit: vi.fn(),
      createClient: async () => ({ watchTranscripts }) as unknown as GrokConnectClient })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledOnce())
    await new Promise((resolve) => setTimeout(resolve, 45))
    expect(watchTranscripts).toHaveBeenCalledOnce()
    watch.rebindNetwork()
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(2), { timeout: 300 })
  })

  it('prunes removed session cursors on updateTargets while preserving active cursor watermarks', async () => {
    const listTranscriptEntries = vi.fn(async ({ sessionId }: { sessionId: string }) => ({
      generation: 3,
      current_updated_seq: sessionId === 'keep' ? '7' : '0',
      entries: []
    }))
    const watchTranscripts = vi.fn(async function* (_req: unknown, signal?: AbortSignal) {
      await untilAborted(signal)
    })
    const client = { listTranscriptEntries, watchTranscripts } as unknown as GrokConnectClient
    const watch = ensureGrokAccountWatch({
      accountId,
      emit: vi.fn(),
      createClient: async () => client,
      targets: [
        { agentId: 'agent', sessionId: 'old' },
        { agentId: 'agent', sessionId: 'keep' }
      ]
    })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(1))
    expect(watch.watchesSession('agent', 'old')).toBe(true)

    watch.updateTargets([], undefined, [
      { agentId: 'agent', sessionId: 'keep' },
      { agentId: 'agent', sessionId: 'next' }
    ])

    expect(watch.watchesSession('agent', 'old')).toBe(false)
    expect(watch.watchesSession('agent', 'keep')).toBe(true)
    expect(watch.watchesSession('agent', 'next')).toBe(true)
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(2))
    expect(watchTranscripts.mock.calls[1]?.[0]).toEqual({
      cursors: [
        { agent_id: 'agent', generation: 3, after_updated_seq: '7', session_id: 'keep' },
        { agent_id: 'agent', generation: 3, after_updated_seq: '0', session_id: 'next' }
      ]
    })
    expect(listTranscriptEntries.mock.calls.map(([req]) => req.sessionId)).toEqual(['old', 'keep', 'next'])
  })

  it('preserves roster agent and conversation cursors when sendMessage binds a session target', async () => {
    const { client, watchTranscripts, listTranscriptEntries } = watchHarness({ s1: '5' })
    const opts = { accountId, emit: vi.fn(), createClient: async () => client }
    ensureGrokAccountWatch({ ...opts, agentIds: ['a', 'b'], conversationMap: { a: 'conv-a' } })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(1))

    ensureGrokAccountWatch({
      ...opts,
      targets: [{ agentId: 'a', sessionId: 's1', conversationId: 'conv-a' }]
    })

    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(2))
    expect(watchTranscripts.mock.calls[1]?.[0]).toEqual({
      cursors: [
        { agent_id: 'a', generation: 3, after_updated_seq: '0', session_id: '' },
        { agent_id: 'b', generation: 3, after_updated_seq: '0', session_id: '' },
        { agent_id: 'a', generation: 3, after_updated_seq: '5', session_id: 's1' }
      ]
    })
    expect(listTranscriptEntries.mock.calls.map(([req]) => `${req.agentId}:${req.sessionId}`)).toEqual([
      'a:',
      'b:',
      'a:s1'
    ])
  })

  it('keeps conversation-bound cursors when listAgents prunes a removed agent cursor', async () => {
    const { client, watchTranscripts, listTranscriptEntries } = watchHarness({ s1: '5' })
    const opts = { accountId, emit: vi.fn(), createClient: async () => client }
    const watch = ensureGrokAccountWatch({
      ...opts,
      agentIds: ['a', 'b'],
      conversationMap: { a: 'conv-a' }
    })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(1))

    ensureGrokAccountWatch({
      ...opts,
      targets: [{ agentId: 'a', sessionId: 's1', conversationId: 'conv-a' }]
    })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(2))

    ensureGrokAccountWatch({ ...opts, agentIds: ['a'] })

    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(3))
    expect(watch.watchesSession('b', '')).toBe(false)
    expect(watch.watchesSession('a', '')).toBe(true)
    expect(watch.watchesSession('a', 's1')).toBe(true)
    expect(watchTranscripts.mock.calls[2]?.[0]).toEqual({
      cursors: [
        { agent_id: 'a', generation: 3, after_updated_seq: '0', session_id: '' },
        { agent_id: 'a', generation: 3, after_updated_seq: '5', session_id: 's1' }
      ]
    })
    expect(listTranscriptEntries.mock.calls.map(([req]) => `${req.agentId}:${req.sessionId}`)).toEqual([
      'a:',
      'b:',
      'a:s1'
    ])
  })

  it('prunes a removed conversation session cursor on full sync while keeping surviving watermarks', async () => {
    const { client, watchTranscripts, listTranscriptEntries } = watchHarness({ s1: '7', s2: '9' })
    const opts = { accountId, emit: vi.fn(), createClient: async () => client }
    const watch = ensureGrokAccountWatch({
      ...opts,
      agentIds: ['a'],
      conversationMap: { a: ['conv-1', 'conv-2'] }
    })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(1))

    ensureGrokAccountWatch({
      ...opts,
      targets: [
        { agentId: 'a', sessionId: 's1', conversationId: 'conv-1' },
        { agentId: 'a', sessionId: 's2', conversationId: 'conv-2' }
      ]
    })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(2))
    expect(watch.watchesSession('a', '')).toBe(true)

    watch.updateTargets(['a'], { a: 'conv-1' })

    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(3))
    expect(watch.watchesSession('a', 's2')).toBe(false)
    expect(watch.watchesSession('a', 's1')).toBe(true)
    expect(watch.watchesSession('a', '')).toBe(true)
    expect(watchTranscripts.mock.calls[2]?.[0]).toEqual({
      cursors: [
        { agent_id: 'a', generation: 3, after_updated_seq: '0', session_id: '' },
        { agent_id: 'a', generation: 3, after_updated_seq: '7', session_id: 's1' }
      ]
    })
    expect(listTranscriptEntries.mock.calls.map(([req]) => `${req.agentId}:${req.sessionId}`)).toEqual([
      'a:',
      'a:s1',
      'a:s2'
    ])
  })

  it('keeps only the latest standalone session pin per agent across incremental updates', async () => {
    const { client, watchTranscripts } = watchHarness({ s1: '4', s2: '8' })
    const opts = { accountId, emit: vi.fn(), createClient: async () => client }
    const watch = ensureGrokAccountWatch({ ...opts, agentIds: ['a'] })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(1))

    ensureGrokAccountWatch({ ...opts, targets: [{ agentId: 'a', sessionId: 's1' }] })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(2))
    expect(watch.watchesSession('a', 's1')).toBe(true)

    ensureGrokAccountWatch({ ...opts, agentIds: ['a'] })
    expect(watch.watchesSession('a', 's1')).toBe(true)
    expect(watchTranscripts).toHaveBeenCalledTimes(2)

    ensureGrokAccountWatch({ ...opts, targets: [{ agentId: 'a', sessionId: 's2' }] })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(3))
    expect(watch.watchesSession('a', 's1')).toBe(false)
    expect(watch.watchesSession('a', 's2')).toBe(true)

    ensureGrokAccountWatch({ ...opts, agentIds: ['a'] })
    expect(watch.watchesSession('a', 's1')).toBe(false)
    expect(watchTranscripts).toHaveBeenCalledTimes(3)
    expect(watchTranscripts.mock.calls[2]?.[0]).toEqual({
      cursors: [
        { agent_id: 'a', generation: 3, after_updated_seq: '0', session_id: '' },
        { agent_id: 'a', generation: 3, after_updated_seq: '8', session_id: 's2' }
      ]
    })
  })

  it('supersedes a standalone pin only when a conversation target matches or moves forward', async () => {
    const { client, watchTranscripts } = watchHarness({ s1: '2', s3: '9' })
    const opts = { accountId, emit: vi.fn(), createClient: async () => client }
    const watch = ensureGrokAccountWatch({
      ...opts,
      agentIds: ['a'],
      targets: [{ agentId: 'a', sessionId: 's2' }]
    })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(1))

    ensureGrokAccountWatch({
      ...opts,
      targets: [{ agentId: 'a', sessionId: 's1', conversationId: 'conv-old' }]
    })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(2))

    ensureGrokAccountWatch({ ...opts, agentIds: ['a'] })
    expect(watch.watchesSession('a', 's2')).toBe(true)
    expect(watch.watchesSession('a', 's1')).toBe(true)
    expect(watchTranscripts).toHaveBeenCalledTimes(2)

    ensureGrokAccountWatch({
      ...opts,
      targets: [{ agentId: 'a', sessionId: 's2', conversationId: 'conv-current' }]
    })
    watch.updateTargets(['a'], { a: 'conv-old' })
    expect(watch.watchesSession('a', 's2')).toBe(false)
    expect(watch.watchesSession('a', 's1')).toBe(true)

    ensureGrokAccountWatch({
      ...opts,
      targets: [{ agentId: 'a', sessionId: 's3', conversationId: 'conv-current' }]
    })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(3))
    expect(watch.watchesSession('a', 's3')).toBe(true)

    watch.updateTargets(['a'], { a: 'conv-old' })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(4))
    expect(watch.watchesSession('a', 's3')).toBe(false)
    expect(watchTranscripts.mock.calls[3]?.[0]).toEqual({
      cursors: [
        { agent_id: 'a', generation: 3, after_updated_seq: '0', session_id: '' },
        { agent_id: 'a', generation: 3, after_updated_seq: '2', session_id: 's1' }
      ]
    })
  })

  it('does not carry standalone session pins across restart or stop', async () => {
    const { client, watchTranscripts } = watchHarness()
    const opts = { accountId, emit: vi.fn(), createClient: async () => client }
    ensureGrokAccountWatch({ ...opts, agentIds: ['a'], targets: [{ agentId: 'a', sessionId: 's1' }] })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(1))

    restartGrokAccountWatch(accountId)
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(2))
    expect(watchTranscripts.mock.calls[1]?.[0]).toEqual({ cursors: [] })

    ensureGrokAccountWatch({ ...opts, agentIds: ['a'] })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(3))
    expect(watchTranscripts.mock.calls[2]?.[0]).toEqual({
      cursors: [{ agent_id: 'a', generation: 3, after_updated_seq: '0', session_id: '' }]
    })

    stopGrokAccountWatch(accountId)
    ensureGrokAccountWatch({ ...opts, agentIds: ['a'] })
    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(4))
    expect(watchTranscripts.mock.calls[3]?.[0]).toEqual({
      cursors: [{ agent_id: 'a', generation: 3, after_updated_seq: '0', session_id: '' }]
    })
  })

  it('refreshes a rejected watch token once on 401 and reconnects with the new credential', async () => {
    let token = 'expired-token'
    const watchTranscripts = vi.fn(async function* (_req: unknown, signal?: AbortSignal) {
      if (token === 'expired-token') throw new GrokConnectError(401, '{"code":"unauthenticated"}', 'unauthenticated')
      yield { ping: {} }
      await untilAborted(signal)
    })
    const refreshAuth = vi.fn(async (rejected?: string) => {
      expect(rejected).toBe('expired-token')
      token = 'fresh-token'
      return { tokens: { accessToken: token } }
    })
    const createClient = vi.fn(async () => ({
      accessToken: token,
      listTranscriptEntries: async () => ({ generation: 1, entries: [] }),
      watchTranscripts
    }) as unknown as GrokConnectClient)

    ensureGrokAccountWatch({ accountId, agentIds: ['a'], emit: vi.fn(), createClient, refreshAuth })

    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(2))
    expect(refreshAuth).toHaveBeenCalledOnce()
    expect(createClient).toHaveBeenCalledTimes(2)
  })

  it('drops only the denied agent cursor on access_denied and keeps watching remaining agents', async () => {
    const watchTranscripts = vi.fn(async function* (req: { cursors: Array<{ agent_id: string }> }, signal?: AbortSignal) {
      if (req.cursors.some((c) => c.agent_id === 'revoked')) {
        yield { access_denied: { agent_id: 'revoked', reason: 'team access removed' } }
      } else {
        yield { ping: {} }
      }
      await untilAborted(signal)
    })
    const client = {
      listTranscriptEntries: async () => ({ generation: 1, entries: [] }),
      watchTranscripts
    } as unknown as GrokConnectClient
    const watch = ensureGrokAccountWatch({
      accountId, agentIds: ['revoked', 'healthy'], emit: vi.fn(), createClient: async () => client
    })

    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(2))
    expect(watch.watchesSession('revoked', '')).toBe(false)
    expect(watch.watchesSession('healthy', '')).toBe(true)
    expect(watchTranscripts.mock.calls[1]?.[0]).toEqual({
      cursors: [{ agent_id: 'healthy', generation: 1, after_updated_seq: '0', session_id: '' }]
    })
  })

  it('keeps cursor_too_old recovery monotonic without a page watermark and backs off on repeated expiry', async () => {
    vi.useFakeTimers()
    try {
      let listCalls = 0
      const listTranscriptEntries = vi.fn(async () => (++listCalls === 1
        ? { generation: 1, entries: [assistant('seed', 50)] }
        : { generation: 1, entries: [] }))
      const watchTranscripts = vi.fn(async function* (_req: unknown, signal?: AbortSignal) {
        yield { cursor_too_old: { agent_id: 'a', session_id: 's' } }
        await untilAborted(signal)
      })
      ensureGrokAccountWatch({
        accountId,
        targets: [{ agentId: 'a', sessionId: 's' }],
        emit: vi.fn(),
        createClient: async () => ({ listTranscriptEntries, watchTranscripts }) as unknown as GrokConnectClient
      })
      await vi.advanceTimersByTimeAsync(20)
      expect(watchTranscripts).toHaveBeenCalledTimes(2)
      expect(listTranscriptEntries).toHaveBeenCalledTimes(2)
      expect(watchTranscripts.mock.calls[1]?.[0]).toEqual({
        cursors: [{ agent_id: 'a', generation: 1, after_updated_seq: '50', session_id: 's' }]
      })

      await vi.advanceTimersByTimeAsync(500)
      expect(watchTranscripts).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(800)
      expect(watchTranscripts).toHaveBeenCalledTimes(3)
      expect(watchTranscripts.mock.calls[2]?.[0]).toEqual({
        cursors: [{ agent_id: 'a', generation: 1, after_updated_seq: '50', session_id: 's' }]
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('backfills from the local cursor while subscribing from the server cursor_too_old hint', async () => {
    const emitted: GrokMainEvent[] = []
    let listCalls = 0
    const listTranscriptEntries = vi.fn(async () => (++listCalls === 1
      ? { generation: 1, current_updated_seq: '50', entries: [] }
      : {
          generation: 1,
          current_updated_seq: '120',
          entries: [
            { ...assistant('gap-80', 80, 'recovered from transcript'), updated_seq: '80' },
            { ...assistant('gap-50', 50, 'baseline'), updated_seq: '50' }
          ]
        }))
    let attempt = 0
    const watchTranscripts = vi.fn(async function* (_req: unknown, signal?: AbortSignal) {
      if (++attempt === 1) {
        yield { cursor_too_old: { agent_id: 'a', oldest_available_updated_seq: '120' } }
      }
      await untilAborted(signal)
    })
    const watch = ensureGrokAccountWatch({
      accountId,
      agentIds: ['a'],
      emit: (e) => emitted.push(e),
      createClient: async () => ({ listTranscriptEntries, watchTranscripts }) as unknown as GrokConnectClient
    })

    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(2))
    expect(emitted.filter((e) => e.type === 'stream').map((e) => e.type === 'stream' && e.messageId)).toEqual(['grok_gap-80'])
    expect(watchTranscripts.mock.calls[1]?.[0]).toEqual({
      cursors: [{ agent_id: 'a', generation: 1, after_updated_seq: '120', session_id: '' }]
    })
    expect(watch.getWatermark('a', '')).toBe('120')
  })

  it('emits message_deleted on cleared generation reset and exposes seeded session watermarks', async () => {
    const emitted: GrokMainEvent[] = []
    const watchTranscripts = vi.fn(async function* (req: { cursors: Array<{ generation: number }> }, signal?: AbortSignal) {
      if (req.cursors[0]?.generation === 1) {
        yield {
          rows: {
            agent_id: 'a',
            generation: 1,
            entries: [assistant('old-turn', 4, 'before clear')]
          }
        }
        yield { cleared: { agent_id: 'a', new_generation: 2 } }
      }
      yield {
        rows: {
          agent_id: 'a',
          generation: 2,
          entries: [assistant('new-turn', 1, 'after clear')]
        }
      }
      await untilAborted(signal)
    })
    const listTranscriptEntries = vi.fn(async () => ({
      generation: 1,
      current_updated_seq: '4',
      entries: []
    }))

    const watch = ensureGrokAccountWatch({
      accountId,
      agentIds: ['a'],
      emit: (e) => emitted.push(e),
      createClient: async () => ({ listTranscriptEntries, watchTranscripts }) as unknown as GrokConnectClient
    })

    await vi.waitFor(() => expect(emitted.some((e) => e.type === 'stream' && e.messageId === 'grok_new-turn')).toBe(true))
    const deleted = emitted.filter((e): e is Extract<GrokMainEvent, { type: 'message_deleted' }> => e.type === 'message_deleted')
    expect(deleted).toHaveLength(1)
    expect(deleted[0]!.messageIds).toEqual(['grok_old-turn', 'old-turn'])
    expect(watch.getWatermark('a', '')).toBe('1')
    expect(watch.getWatermark('a', 'unseeded-session')).toBeUndefined()
  })

  it('seeds a watched session from an already-fetched page without a duplicate ListGrokBotTranscriptEntries RPC', async () => {
    const listTranscriptEntries = vi.fn(async () => ({ generation: 1, current_updated_seq: '99', entries: [] }))
    const watchTranscripts = vi.fn(async function* (req: { cursors: Array<{ after_updated_seq: string; generation: number }> }, signal?: AbortSignal) {
      cursorsSeen.push(req.cursors)
      await untilAborted(signal)
    })
    const cursorsSeen: Array<Array<{ after_updated_seq: string; generation: number }>> = []
    const watch = ensureGrokAccountWatch({
      accountId,
      targets: [{ agentId: 'a', sessionId: 's1' }],
      emit: vi.fn(),
      createClient: async () => ({ listTranscriptEntries, watchTranscripts }) as unknown as GrokConnectClient
    })
    watch.seedSessionPage('a', 's1', { generation: 3, currentUpdatedSeq: '120' }, [
      { entryId: 'e1', seq: '10', updatedSeq: '118', role: 'assistant', kind: 'send-message', text: 'seeded', createdAtMs: 1, hasTimestamp: true, isStreaming: false }
    ])

    await vi.waitFor(() => expect(cursorsSeen.length).toBeGreaterThan(0))
    expect(listTranscriptEntries).not.toHaveBeenCalled()
    expect(watch.getWatermark('a', 's1')).toBe('120')
    expect(cursorsSeen[0]).toEqual([expect.objectContaining({ after_updated_seq: '120', generation: 3 })])
  })

  it('subscribes newly created roster agents and prunes deleted ones without a full roster refetch', async () => {
    const watchTranscripts = vi.fn(async function* (req: { cursors: Array<{ agent_id: string }> }, signal?: AbortSignal) {
      if (req.cursors.length === 1) {
        yield { roster_changed: { kind: 'CREATED', agent_id: 'b', agent: { id: 'b', name: 'New Bot' } } }
      } else if (req.cursors.some((c) => c.agent_id === 'b') && req.cursors.some((c) => c.agent_id === 'a')) {
        yield { roster_changed: { kind: 'DELETED', agent_id: 'a' } }
      }
      await untilAborted(signal)
    })
    const client = {
      listTranscriptEntries: async () => ({ generation: 1, entries: [] }),
      watchTranscripts
    } as unknown as GrokConnectClient
    const watch = ensureGrokAccountWatch({ accountId, agentIds: ['a'], emit: vi.fn(), createClient: async () => client })

    await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledTimes(3))
    expect(watch.watchesSession('a', '')).toBe(false)
    expect(watch.watchesSession('b', '')).toBe(true)
    expect(watchTranscripts.mock.calls[2]?.[0].cursors.map((c: { agent_id: string }) => c.agent_id)).toEqual(['b'])
  })
})

describe('presigned read cache and frame tap', () => {
  const accountId = 'acc_presign_tap'

  afterEach(() => stopGrokAccountWatch(accountId))

  it('reuses cached presigned read URLs across calls and re-resolves when forceRefresh is set', async () => {
    let version = 0
    const resolveAttachmentReads = vi.fn(async () => {
      version++
      return {
        reads: [{
          path: '/box/report.pdf',
          url: `https://signed.cursor.sh/v${version}/report.pdf`,
          expiresAtMs: Date.now() + 15 * 60_000,
          contentType: 'application/pdf'
        }]
      }
    })
    const client = {
      resolveAttachmentReads,
      listTranscriptEntries: async () => ({ generation: 1, entries: [] }),
      watchTranscripts: async function* (_req: unknown, signal?: AbortSignal) { await untilAborted(signal) }
    } as unknown as GrokConnectClient
    const watch = ensureGrokAccountWatch({ accountId, agentIds: ['a'], emit: vi.fn(), createClient: async () => client })

    const first = await watch.resolveReadUrl(client, 'a', '', '/box/report.pdf')
    const second = await watch.resolveReadUrl(client, 'a', '', '/box/report.pdf')
    expect(first?.url).toBe('https://signed.cursor.sh/v1/report.pdf')
    expect(second?.url).toBe(first?.url)
    expect(resolveAttachmentReads).toHaveBeenCalledOnce()

    const refreshed = await watch.resolveReadUrl(client, 'a', '', '/box/report.pdf', { forceRefresh: true })
    expect(refreshed?.url).toBe('https://signed.cursor.sh/v2/report.pdf')
    expect(resolveAttachmentReads).toHaveBeenCalledTimes(2)
  })

  it('taps only frames matching the subscribed session and rejects unwatched sessions', async () => {
    const watchTranscripts = vi.fn(async function* (_req: unknown, signal?: AbortSignal) {
      yield { rows: { agent_id: 'a', session_id: 's1', entries: [assistant('one', 1)] } }
      yield { rows: { agent_id: 'a', session_id: 's2', entries: [assistant('two', 2)] } }
      yield { turn_failed: { agent_id: 'a', session_id: 's1', code: 'LIMIT', summary: 'quota' } }
      await untilAborted(signal)
    })
    const client = {
      listTranscriptEntries: async () => ({ generation: 1, entries: [] }),
      watchTranscripts
    } as unknown as GrokConnectClient
    const watch = ensureGrokAccountWatch({
      accountId,
      targets: [{ agentId: 'a', sessionId: 's1' }],
      emit: vi.fn(),
      createClient: async () => client
    })
    expect(watch.subscribeFrames?.('a', 'unwatched', vi.fn())).toBeUndefined()

    const seen: Record<string, unknown>[] = []
    const states: boolean[] = []
    const unsubscribe = watch.subscribeFrames?.('a', 's1', (frame) => seen.push(frame), (connected) => states.push(connected))
    await vi.waitFor(() => expect(seen).toHaveLength(2))
    expect((seen[0]!['rows'] as Record<string, unknown>)['session_id']).toBe('s1')
    expect((seen[1]!['turn_failed'] as Record<string, unknown>)['code']).toBe('LIMIT')
    expect(states).toEqual([false, true])
    unsubscribe?.()
  })
})
