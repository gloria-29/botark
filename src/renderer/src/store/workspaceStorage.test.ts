import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@/types'
import { flushWorkspacePersistence, useBotStore } from './botStore'
import { PERSISTED_MESSAGES_PER_BOT, toPersistedMessages } from './delivery'
import { createShardedWorkspaceStorage, workspaceShardKey } from './workspaceStorage'

const KEY = 'bothub-workspace-v1'

type State = {
  selectedBotId: string
  bots: Array<{ id: string; name: string }>
  messages: Record<string, ChatMessage[]>
}

function makeStorage(maxTotalChars = Infinity, maxKeyChars = Infinity) {
  const map = new Map<string, string>()
  const writes: string[] = []
  let usedChars = 0
  return {
    map,
    writes,
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem(k: string, v: string) {
      const nextUsed = usedChars - (map.get(k)?.length ?? 0) + v.length
      if (v.length > maxKeyChars || nextUsed > maxTotalChars) {
        throw new DOMException('Storage is full', 'QuotaExceededError')
      }
      usedChars = nextUsed
      writes.push(k)
      map.set(k, v)
    },
    removeItem(k: string) {
      usedChars -= map.get(k)?.length ?? 0
      map.delete(k)
    }
  }
}

const msg = (id: string, botId: string, text = `hello ${id}`, patch: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  botId,
  accountId: 'acc',
  role: 'user',
  text,
  createdAt: 1_700_000_000_000,
  ...patch
})

function readState<S>(storage: { getItem: (name: string) => unknown }, key = KEY): { state: S; version?: number } {
  return storage.getItem(key) as { state: S; version?: number }
}

const makeState = (): State => ({
  selectedBotId: 'bot-a',
  bots: [{ id: 'bot-a', name: 'A' }, { id: 'bot/"b"', name: 'B' }],
  messages: {
    'bot-a': Array.from({ length: 5 }, (_, i) => msg(`a${i}`, 'bot-a')),
    'bot/"b"': Array.from({ length: 4 }, (_, i) => msg(`b${i}`, 'bot/"b"', `reply ${i}`))
  }
})

describe('createShardedWorkspaceStorage', () => {
  it('round-trips workspace slices and per-bot message shards with exact message content', () => {
    const store = makeStorage()
    const persistence = createShardedWorkspaceStorage<State>({ name: KEY, backing: () => store, debounceMs: 0 })
    const state = makeState()
    state.messages['bot-a']![0] = {
      ...state.messages['bot-a']![0]!,
      attachments: [{ id: 'f', name: 'a.png', mimeType: 'image/png', dataBase64: 'QUJD' } as never]
    }

    persistence.storage.setItem(KEY, { state, version: 0 })

    expect(store.map.has(workspaceShardKey(KEY, 'bot-a'))).toBe(true)
    expect(store.map.has(workspaceShardKey(KEY, 'bot/"b"'))).toBe(true)
    const envelope = JSON.parse(store.getItem(KEY)!) as { state: { messages: unknown }; messageShards: Record<string, number> }
    expect(envelope.state.messages).toEqual({})
    expect(envelope.messageShards).toEqual({ 'bot-a': 5, 'bot/"b"': 4 })

    const restored = readState<State>(persistence.storage)
    expect(restored.state.selectedBotId).toBe('bot-a')
    expect(restored.state.messages).toEqual(toPersistedMessages(state.messages))
  })

  it('caps histories at PERSISTED_MESSAGES_PER_BOT per bot', () => {
    const store = makeStorage()
    const persistence = createShardedWorkspaceStorage<State>({ name: KEY, backing: () => store, debounceMs: 0 })
    const list = Array.from({ length: PERSISTED_MESSAGES_PER_BOT + 25 }, (_, i) => msg(`m${i}`, 'bot-a'))
    persistence.storage.setItem(KEY, { state: { ...makeState(), messages: { 'bot-a': list } }, version: 0 })
    const restored = readState<State>(persistence.storage)
    expect(restored.state.messages['bot-a']).toHaveLength(PERSISTED_MESSAGES_PER_BOT)
    expect(restored.state.messages['bot-a']![0]!.id).toBe('m25')
  })

  it('rewrites only the dirty bot shard and skips the envelope during streaming', () => {
    const store = makeStorage()
    const persistence = createShardedWorkspaceStorage<State>({ name: KEY, backing: () => store, debounceMs: 0 })
    const state = makeState()
    persistence.storage.setItem(KEY, { state, version: 0 })
    store.writes.length = 0

    const live = msg('live', 'bot-a', 'partial')
    const step1: State = { ...state, messages: { ...state.messages, 'bot-a': [...state.messages['bot-a']!, live] } }
    persistence.storage.setItem(KEY, { state: step1, version: 0 })
    // New bubble changed bot-a's count, so the manifest envelope updates once.
    expect(store.writes).toEqual([workspaceShardKey(KEY, 'bot-a'), KEY])

    store.writes.length = 0
    for (const text of ['partial reply', 'partial reply with more', 'partial reply with more tokens']) {
      const nextList = step1.messages['bot-a']!.slice()
      nextList[nextList.length - 1] = { ...live, text }
      persistence.storage.setItem(KEY, { state: { ...step1, messages: { ...step1.messages, 'bot-a': nextList } }, version: 0 })
    }
    expect(store.writes).toEqual([
      workspaceShardKey(KEY, 'bot-a'),
      workspaceShardKey(KEY, 'bot-a'),
      workspaceShardKey(KEY, 'bot-a')
    ])
    expect(readState<State>(persistence.storage).state.messages['bot-a']!.at(-1)!.text).toBe('partial reply with more tokens')
  })

  it('reads legacy single-key snapshots and migrates them to shards on the next write without losing messages', () => {
    const store = makeStorage()
    const state = makeState()
    const legacy = JSON.stringify({ state, version: 0 })
    store.setItem(KEY, legacy)

    const persistence = createShardedWorkspaceStorage<State>({ name: KEY, backing: () => store, debounceMs: 0 })
    expect(readState<State>(persistence.storage).state.messages).toEqual(state.messages)

    // Next write migrates to sharded format.
    const nextState: State = { ...state, selectedBotId: 'bot/"b"' }
    persistence.storage.setItem(KEY, { state: nextState, version: 0 })
    const envelope = JSON.parse(store.getItem(KEY)!) as { messageShards?: Record<string, number> }
    expect(Object.keys(envelope.messageShards ?? {}).sort()).toEqual(['bot-a', 'bot/"b"'])
    expect(readState<State>(persistence.storage).state.messages).toEqual(state.messages)
  })

  it('falls back to inline messages or an empty list when a shard is missing or corrupt', () => {
    const store = makeStorage()
    const state = makeState()
    store.setItem(KEY, JSON.stringify({
      state: { ...state, messages: { fallback: [msg('f1', 'fallback')] } },
      messageShards: { 'bot-a': 5, missing: 2, fallback: 1 },
      version: 0
    }))
    store.setItem(workspaceShardKey(KEY, 'bot-a'), '{corrupt')

    const persistence = createShardedWorkspaceStorage<State>({ name: KEY, backing: () => store, debounceMs: 0 })
    const restored = readState<State>(persistence.storage)
    expect(restored.state.messages['bot-a']).toEqual([])
    expect(restored.state.messages['missing']).toEqual([])
    expect(restored.state.messages['fallback']).toEqual([msg('f1', 'fallback')])
  })

  it('does not rewrite unchanged shards after a cold rehydrate', () => {
    const store = makeStorage()
    const writer = createShardedWorkspaceStorage<State>({ name: KEY, backing: () => store, debounceMs: 0 })
    const state = makeState()
    writer.storage.setItem(KEY, { state, version: 0 })

    const reader = createShardedWorkspaceStorage<State>({ name: KEY, backing: () => store, debounceMs: 0 })
    const restored = readState<State>(reader.storage)
    store.writes.length = 0
    // Only bot-b changes after startup; bot-a's restored array reference is untouched.
    reader.storage.setItem(KEY, {
      state: { ...restored.state, messages: { ...restored.state.messages, 'bot/"b"': [...restored.state.messages['bot/"b"']!, msg('b4', 'bot/"b"')] } },
      version: 0
    })
    expect(store.writes).toEqual([workspaceShardKey(KEY, 'bot/"b"'), KEY])
  })

  it('prunes shards for deleted bots and clears envelope + all shards on removeItem', () => {
    const store = makeStorage()
    const persistence = createShardedWorkspaceStorage<State>({ name: KEY, backing: () => store, debounceMs: 0 })
    const state = makeState()
    persistence.storage.setItem(KEY, { state, version: 0 })
    expect(store.map.size).toBe(3)

    const { 'bot/"b"': _removed, ...remaining } = state.messages
    persistence.storage.setItem(KEY, { state: { ...state, messages: remaining }, version: 0 })
    expect(store.map.has(workspaceShardKey(KEY, 'bot/"b"'))).toBe(false)

    store.setItem(`${KEY}:bot:orphan`, '[]')
    persistence.storage.removeItem(KEY)
    expect(store.map.size).toBe(0)
  })

  it('compacts an oversized bot shard while keeping other bots intact', () => {
    const store = makeStorage(Infinity, 40_000)
    const persistence = createShardedWorkspaceStorage<State>({ name: KEY, backing: () => store, debounceMs: 0 })
    const state = makeState()
    state.messages['bot-a'] = [
      ...Array.from({ length: 160 }, (_, i) => msg(`a${i}`, 'bot-a', 'x'.repeat(200))),
      msg('giant', 'bot-a', '海\n'.repeat(30_000))
    ]
    persistence.storage.setItem(KEY, { state, version: 0 })

    const restored = readState<State>(persistence.storage)
    expect(restored.state.messages['bot/"b"']).toHaveLength(4)
    expect(restored.state.messages['bot-a']!.length).toBeLessThanOrEqual(120)
    expect(restored.state.messages['bot-a']!.at(-1)!.text).toMatch(/^\[Message body omitted/)
  })

  it('compacts across all shards under origin-wide quota pressure and reports errors only if nothing fits', () => {
    const messages = Object.fromEntries(Array.from({ length: 10 }, (_, b) => [
      `bot-${b}`,
      Array.from({ length: 40 }, (_, i) => msg(`m${b}_${i}`, `bot-${b}`, 'y'.repeat(3_000)))
    ]))
    const state: State = { selectedBotId: 'bot-0', bots: [{ id: 'bot-0', name: 'Zero' }], messages }
    const store = makeStorage(60_000)
    const onError = vi.fn()
    const persistence = createShardedWorkspaceStorage<State>({ name: KEY, backing: () => store, debounceMs: 0, onError })
    persistence.storage.setItem(KEY, { state, version: 0 })
    expect(onError).not.toHaveBeenCalled()
    const restored = readState<State>(persistence.storage)
    expect(restored.state.bots).toEqual(state.bots)
    const total = Object.values(restored.state.messages).reduce((n, list) => n + list.length, 0)
    expect(total).toBeGreaterThan(0)
    expect(total).toBeLessThan(400)

    const tiny = makeStorage(10)
    const onTinyError = vi.fn()
    const tinyPersistence = createShardedWorkspaceStorage<State>({ name: KEY, backing: () => tiny, debounceMs: 0, onError: onTinyError })
    expect(() => tinyPersistence.storage.setItem(KEY, { state, version: 0 })).not.toThrow()
    expect(onTinyError).toHaveBeenCalledOnce()
  })

  it('debounces writes until flush and retries when a flush fails', () => {
    vi.useFakeTimers()
    try {
      const store = makeStorage()
      const onError = vi.fn()
      const persistence = createShardedWorkspaceStorage<State>({ name: KEY, backing: () => store, debounceMs: 350, onError })
      const state = makeState()
      persistence.storage.setItem(KEY, { state, version: 0 })
      expect(store.map.size).toBe(0)

      const fail = vi.spyOn(store, 'setItem').mockImplementationOnce(() => { throw new Error('disk error') })
      persistence.flush()
      expect(onError).toHaveBeenCalledOnce()
      fail.mockRestore()

      persistence.storage.setItem(KEY, { state, version: 0 })
      vi.advanceTimersByTime(350)
      expect(store.map.size).toBe(3)
      expect(readState<State>(persistence.storage).state.messages).toEqual(state.messages)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('useBotStore sharded persistence integration', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('rehydrates messages and sanitizes in-flight deliveries from sharded localStorage', async () => {
    const store = makeStorage()
    vi.stubGlobal('localStorage', store)
    const bots = [{ id: 'bot-int', name: 'Integration', emoji: '🤖', description: '', platformId: 'hermes' as const, groupId: 'g', accountIds: ['acc-int'], activeAccountId: 'acc-int', memory: [], notes: '', createdAt: 1, unread: 0 }]
    const accounts = { 'acc-int': { id: 'acc-int', platformId: 'hermes' as const, displayName: 'Acc', handle: 'acc', status: 'online' as const } }
    useBotStore.setState({
      bots,
      accounts,
      selectedBotId: 'bot-int',
      messages: {
        'bot-int': [
          msg('done', 'bot-int', 'Question', { delivery: 'sent' }),
          msg('pending', 'bot-int', 'Draft reply', { role: 'bot', delivery: 'accepted' })
        ]
      }
    })
    flushWorkspacePersistence()
    expect(store.map.has(workspaceShardKey(KEY, 'bot-int'))).toBe(true)

    useBotStore.setState({ messages: {} })
    await useBotStore.persist.rehydrate()
    const restored = useBotStore.getState().messages['bot-int']!
    expect(restored).toHaveLength(2)
    expect(restored[0]!.delivery).toBe('sent')
    expect(restored[1]!.delivery).toBe('no-reply')
  })
})
