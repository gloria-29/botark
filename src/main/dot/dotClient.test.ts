import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { proxyFetch } from '../proxyTransport'
import { upsertDotCredentials } from './dotAuth'
import {
  closeCelsiusWatcher,
  dotNativeTurnFailure,
  ensureCelsiusWatcher,
  ensureRoomPoller,
  isDotCelsiusLive,
  sendAndWatchDotRoomReply,
  streamDotNativeTurn
} from './dotClient'

const { sockets, hooks, FakeWebSocket } = vi.hoisted(() => {
  class MiniEmitter {
    private readonly listeners = new Map<string, Array<{ fn: (...args: unknown[]) => void; once: boolean }>>()
    on(event: string, fn: (...args: never[]) => void) { this.add(event, fn, false); return this }
    once(event: string, fn: (...args: never[]) => void) { this.add(event, fn, true); return this }
    off(event: string, fn: (...args: never[]) => void) {
      this.listeners.set(event, (this.listeners.get(event) ?? []).filter((l) => l.fn !== fn))
      return this
    }
    emit(event: string, ...args: unknown[]) {
      for (const l of [...(this.listeners.get(event) ?? [])]) {
        if (l.once) this.off(event, l.fn as (...args: never[]) => void)
        l.fn(...args)
      }
    }
    private add(event: string, fn: (...args: never[]) => void, once: boolean) {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), { fn: fn as (...args: unknown[]) => void, once }])
    }
  }

  const sockets: FakeWebSocket[] = []
  const hooks: { onTurnStart?: (ws: FakeWebSocket) => void } = {}

  class FakeWebSocket extends MiniEmitter {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    readyState = 0
    readonly sent: Array<Record<string, unknown>> = []

    constructor(readonly url: URL | string) {
      super()
      sockets.push(this)
      queueMicrotask(() => {
        this.readyState = FakeWebSocket.OPEN
        this.emit('open')
      })
    }

    send(payload: string, cb?: (error?: Error) => void) {
      cb?.()
      const parsed = JSON.parse(payload) as Record<string, unknown>
      this.sent.push(parsed)
      const id = parsed['id']
      const method = parsed['method']
      if (typeof id !== 'number' || id === 999) return
      queueMicrotask(() => {
        if (method === 'initialize') this.emit('message', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: {} })))
        else if (method === 'thread/start') {
          this.emit('message', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: { thread: { id: 'thread-1' } } })))
        } else if (method === 'thread/read') {
          this.emit('message', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: { thread: { id: 'thread-1', status: { type: 'idle' } } } })))
        } else if (method === 'turn/start') {
          this.emit('message', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-1' } } })))
          hooks.onTurnStart?.(this)
        }
      })
    }

    push(frame: unknown) {
      this.emit('message', Buffer.from(JSON.stringify(frame)))
    }

    ping() {}
    close() { this.readyState = 3; this.emit('close') }
    terminate() { this.readyState = 3; this.emit('close') }
  }

  return { sockets, hooks, FakeWebSocket }
})

let dir = ''
vi.mock('electron', () => ({
  app: { getPath: () => dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value, 'utf8'),
    decryptString: (buf: Buffer) => buf.toString('utf8')
  }
}))
vi.mock('../muse/accountProxy', () => ({
  loadAccountProxyUrl: async () => undefined,
  applyProxyToPartition: async () => undefined,
  ProxyConfigUnreadableError: class ProxyConfigUnreadableError extends Error {}
}))
vi.mock('../proxyTransport', () => ({
  proxyFetch: vi.fn(),
  proxyWsAgent: () => undefined
}))
vi.mock('ws', () => ({ default: FakeWebSocket }))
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

const fetchCalls = (needle: string) =>
  vi.mocked(proxyFetch).mock.calls.filter(([, url]) => String(url).includes(needle))

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dot-stream-'))
  vi.mocked(proxyFetch).mockReset()
  sockets.length = 0
  hooks.onTurnStart = undefined
})

afterEach(() => {
  closeCelsiusWatcher('*')
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

function seedAccount(accountId: string, refreshToken?: string) {
  upsertDotCredentials(accountId, {
    accessToken: 'at_fixture',
    refreshToken,
    chatgptAccountId: 'acct_1',
    mode: 'dot'
  })
}

describe('Dot background stream lifecycle', () => {
  it('backs off exponentially on transient Celsius discovery failures and stops on 401', async () => {
    vi.useFakeTimers()
    const accountId = 'dot_ws_backoff'
    seedAccount(accountId)
    const attemptTimes: number[] = []
    let status = 503
    vi.mocked(proxyFetch).mockImplementation(async (_proxy, url) => {
      const target = String(url)
      if (target.includes('/celsius/ws/user')) attemptTimes.push(Date.now())
      if (target.includes('/messaging/rooms/') && target.endsWith('/live')) return new Response(null, { status: 204 })
      return new Response('{}', { status })
    })
    const { patchStoredDotAccount } = await import('./dotAuth')
    patchStoredDotAccount(accountId, { activeDotId: 'd1', roomId: 'r1' })

    void ensureCelsiusWatcher(accountId, 'r1')
    await vi.advanceTimersByTimeAsync(20_000)
    // Each 503 round makes 3 GET attempts inside callDotApi (at +0ms, +400ms, +1200ms).
    expect(attemptTimes.length).toBeGreaterThanOrEqual(9)
    const relative = attemptTimes.map((t) => t - attemptTimes[0]!)
    const gap1 = attemptTimes[3]! - attemptTimes[0]!
    const gap2 = attemptTimes[6]! - attemptTimes[3]!
    expect(gap1, JSON.stringify(relative)).toBeGreaterThanOrEqual(2_800)
    expect(gap2, JSON.stringify(relative)).toBeGreaterThan(gap1 + 1_000)

    status = 401
    await vi.advanceTimersByTimeAsync(30_000)
    const callsBefore = fetchCalls('/celsius/ws/user').length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetchCalls('/celsius/ws/user')).toHaveLength(callsBefore)
  })

  it('stops the room poller on a revoked refresh token without retrying OAuth refresh in a loop', async () => {
    vi.useFakeTimers()
    const accountId = 'dot_poll_401'
    seedAccount(accountId, 'rt_revoked')
    const { patchStoredDotAccount } = await import('./dotAuth')
    patchStoredDotAccount(accountId, { activeDotId: 'd1', roomId: 'r1' })

    vi.mocked(proxyFetch).mockImplementation(async (_proxy, url) => {
      const target = String(url)
      if (target.includes('auth.openai.com/oauth/token')) {
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })
      }
      return new Response(JSON.stringify({ detail: 'Unauthorized' }), { status: 401 })
    })

    ensureRoomPoller(accountId, 'r1')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fetchCalls('auth.openai.com/oauth/token')).toHaveLength(1)
    const pollsBefore = fetchCalls('/messaging/rooms/').length
    expect(pollsBefore).toBe(1)

    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetchCalls('/messaging/rooms/')).toHaveLength(pollsBefore)
    expect(fetchCalls('auth.openai.com/oauth/token')).toHaveLength(1)
  })
})

describe('Dot native App-Server turn failures', () => {
  it('classifies failed, interrupted, and non-retried error notifications', () => {
    expect(dotNativeTurnFailure('turn/completed', {
      turn: { id: 't1', status: 'failed', error: { message: 'Usage limit reached', codexErrorInfo: 'usage_limit_exceeded' } }
    })).toMatchObject({ status: 429, message: 'Usage limit reached' })
    expect(dotNativeTurnFailure('turn/completed', { turn: { id: 't1', status: 'interrupted' } }))
      .toMatchObject({ status: 499 })
    expect(dotNativeTurnFailure('turn/completed', { turn: { id: 't1', status: 'completed' } })).toBeUndefined()
    expect(dotNativeTurnFailure('error', { willRetry: true, error: { message: 'retrying' } })).toBeUndefined()
    expect(dotNativeTurnFailure('error', { willRetry: false, error: { message: 'Model overloaded' } }))
      .toMatchObject({ status: 502, message: 'Model overloaded' })
  })

  it.each([
    ['turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'failed', error: { message: 'Context window exceeded' } } }, 'Context window exceeded'],
    ['error', { threadId: 'thread-1', turnId: 'turn-1', willRetry: false, error: { message: 'Upstream model error' } }, 'Upstream model error']
  ])('surfaces %s failure to the caller without waiting for the 120s timeout', async (method, params, expected) => {
    const accountId = 'dot_native_ws'
    seedAccount(accountId)
    const deltas = vi.fn()
    hooks.onTurnStart = (ws) => ws.push({ jsonrpc: '2.0', method, params })
    await expect(streamDotNativeTurn(accountId, { text: 'hello', onDelta: deltas })).rejects.toMatchObject({
      name: 'DotApiError',
      message: expected
    })
    expect(deltas).not.toHaveBeenCalledWith(expect.objectContaining({ done: true }))
  })
})

describe('WS-aware room reply waiting', () => {
  it('stretches fallback history polling while Celsius WS is live and settles promptly on pushed events', async () => {
    vi.useFakeTimers()
    const accountId = 'dot_adaptive_poll'
    seedAccount(accountId)
    const { patchStoredDotAccount } = await import('./dotAuth')
    patchStoredDotAccount(accountId, { activeDotId: 'd1', roomId: 'r1', threadId: 'thread-1' })

    const historyGets: number[] = []
    vi.mocked(proxyFetch).mockImplementation(async (_proxy, url, init) => {
      const target = String(url)
      if (target.includes('/celsius/ws/user')) return Response.json({ websocket_url: 'wss://ws.chatgpt.com/fixture' })
      if (target.endsWith('/live')) return new Response(null, { status: 204 })
      if (target.includes('/messaging/rooms/r1/messages')) {
        if (init?.method === 'POST') {
          return Response.json({ id: 'm-user', room_id: 'r1', role: 'user', content: { text: 'hello' }, created_at: new Date().toISOString() })
        }
        historyGets.push(Date.now())
        return Response.json({ items: [] })
      }
      return Response.json({})
    })

    void ensureCelsiusWatcher(accountId, 'r1')
    await vi.advanceTimersByTimeAsync(20)
    expect(isDotCelsiusLive(accountId)).toBe(true)
    const celsius = sockets.find((s) => String(s.url).includes('ws.chatgpt.com'))!
    const pushCelsius = (payload: Record<string, unknown>) => celsius.push({ type: 'message', payload })

    const sent = vi.fn()
    const turn = sendAndWatchDotRoomReply(accountId, { dotId: 'd1', roomId: 'r1', text: 'hello', onSent: sent, timeoutMs: 60_000 })
    await vi.advanceTimersByTimeAsync(100)
    expect(sent).toHaveBeenCalledOnce()

    // Keep WS heartbeats reporting busy for 15s: fallback history GETs stretch to 8s (not every 1.8s),
    // and no App-Server WS is opened while realtime activity proves the turn is still running.
    for (let elapsed = 0; elapsed < 15_000; elapsed += 2_000) {
      pushCelsius({ type: 'calpico-is-responding-heartbeat', payload: { room_id: 'r1', typing: true } })
      await vi.advanceTimersByTimeAsync(2_000)
    }
    expect(historyGets.length).toBeLessThanOrEqual(4)
    expect(sockets.filter((s) => String(s.url).includes('codex-cloud-backend'))).toHaveLength(0)

    pushCelsius({
      type: 'calpico-message-add',
      payload: { room_id: 'r1', message: { id: 'm-reply', room_id: 'r1', role: 'assistant', content: { text: 'Hi there!' }, created_at: new Date().toISOString() } }
    })
    pushCelsius({ type: 'calpico-is-responding-heartbeat', payload: { room_id: 'r1', typing: false } })
    await vi.advanceTimersByTimeAsync(1_500)
    await expect(turn).resolves.toMatchObject({ replies: [expect.objectContaining({ id: 'm-reply', text: 'Hi there!' })] })
  })
})
