import type { PersistStorage } from 'zustand/middleware'
import { shallow } from 'zustand/shallow'
import type { ChatMessage } from '@/types'
import { createWorkspaceSerializer, PERSISTED_MESSAGES_PER_BOT } from './delivery'

interface StorageLike {
  readonly length: number
  key: (index: number) => string | null
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

interface WrittenShard {
  /** The exact message array reference whose content was written. */
  source: ChatMessage[]
  /** Number of persisted messages (after capping/compaction), mirrored in the envelope manifest. */
  count: number
}

const EMPTY_MESSAGES: Record<string, ChatMessage[]> = {}

function isQuotaError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'QuotaExceededError' || error.message.includes('QuotaExceededError'))
}

export function workspaceShardKey(name: string, botId: string): string {
  return `${name}:bot:${encodeURIComponent(botId)}`
}

/**
 * Per-bot sharded workspace persistence.
 *
 * The main key (`bothub-workspace-v1`) stores the non-message workspace slices
 * plus a `messageShards` manifest; each bot's capped history lives in its own
 * `${name}:bot:${encodeURIComponent(botId)}` key. Streaming updates rewrite only
 * the active bot's shard instead of copying every bot's transcript into
 * localStorage on each debounced flush.
 *
 * Reads remain fully compatible with the legacy single-key format (inline
 * `state.messages`), migrating to shards on the first write.
 */
export function createShardedWorkspaceStorage<S extends { messages: Record<string, ChatMessage[]> }>(opts: {
  name: string
  backing: () => StorageLike | undefined
  onError?: (error: unknown) => void
  debounceMs?: number
  maxMessagesPerBot?: number
}) {
  const { name, backing } = opts
  const onError = opts.onError ?? (() => undefined)
  const debounceMs = opts.debounceMs ?? 350
  const serializer = createWorkspaceSerializer(opts.maxMessagesPerBot ?? PERSISTED_MESSAGES_PER_BOT)
  const shardPrefix = `${name}:bot:`

  const writtenShards = new Map<string, WrittenShard>()
  const shardTierByBot = new Map<string, number>()
  let lastState: S | undefined
  let lastEnvelopeJson: string | undefined
  let pendingValue: { state: S; version?: number } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let prunedOrphans = false

  const listShardKeys = (store: StorageLike): string[] => {
    const keys: string[] = []
    if (typeof store.length !== 'number' || typeof store.key !== 'function') return keys
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i)
      if (key && key.startsWith(shardPrefix)) keys.push(key)
    }
    return keys
  }

  const removeAllShards = (store: StorageLike): void => {
    for (const key of listShardKeys(store)) {
      try { store.removeItem(key) } catch { /* best effort */ }
    }
  }

  const writeBotShard = (
    store: StorageLike,
    botId: string,
    list: ChatMessage[],
    minTier = 0
  ): WrittenShard => {
    const key = workspaceShardKey(name, botId)
    if (minTier === 0) {
      const json = serializer.serializeBotMessages(list)
      try {
        store.setItem(key, json)
        shardTierByBot.delete(botId)
        return { source: list, count: Math.min(list.length, opts.maxMessagesPerBot ?? PERSISTED_MESSAGES_PER_BOT) }
      } catch (error) {
        if (!isQuotaError(error)) throw error
      }
    }
    for (let tier = Math.max(1, minTier); tier < serializer.compactionTiers; tier++) {
      const compacted = serializer.serializeCompactedBotMessages(list, tier)
      if (tier < serializer.compactionTiers - 1 && compacted.json.length * 2 > compacted.bytes) continue
      try {
        store.setItem(key, compacted.json)
        shardTierByBot.set(botId, tier)
        return { source: list, count: compacted.count }
      } catch (error) {
        if (!isQuotaError(error)) throw error
      }
    }
    throw new DOMException('Storage is full', 'QuotaExceededError')
  }

  const writeSnapshot = (value: { state: S; version?: number }): void => {
    const store = backing()
    if (!store) return
    const { state } = value
    const entries = Object.entries(state.messages).filter((entry): entry is [string, ChatMessage[]] => Array.isArray(entry[1]))
    const nextShards = new Map<string, WrittenShard>()

    // Phase 1: write dirty bot shards before publishing the manifest envelope.
    let needsGlobalCompaction = false
    for (const [botId, list] of entries) {
      const prev = writtenShards.get(botId)
      if (prev && prev.source === list) {
        nextShards.set(botId, prev)
        continue
      }
      try {
        nextShards.set(botId, writeBotShard(store, botId, list, shardTierByBot.get(botId) ?? 0))
      } catch (error) {
        if (!isQuotaError(error)) throw error
        needsGlobalCompaction = true
        break
      }
    }

    const encodeAndWriteEnvelope = (manifest: Record<string, number>, globalTier = 0): void => {
      const envelopeJson = serializer.serializeEnvelope({
        ...value,
        state: { ...state, messages: EMPTY_MESSAGES },
        messageShards: manifest
      })
      if (envelopeJson === lastEnvelopeJson && globalTier === 0) return
      store.setItem(name, envelopeJson)
      lastEnvelopeJson = envelopeJson
    }

    if (!needsGlobalCompaction) {
      const manifest: Record<string, number> = {}
      for (const [botId, shard] of nextShards) manifest[botId] = shard.count
      try {
        encodeAndWriteEnvelope(manifest)
      } catch (error) {
        if (!isQuotaError(error)) throw error
        needsGlobalCompaction = true
      }
    }

    if (needsGlobalCompaction) {
      // Origin-wide quota pressure: shrink every bot's shard together.
      let committed = false
      for (let tier = 1; tier < serializer.compactionTiers && !committed; tier++) {
        try {
          const manifest: Record<string, number> = {}
          const rewritten = new Map<string, WrittenShard>()
          for (const [botId, list] of entries) {
            if (tier === serializer.compactionTiers - 1) {
              store.removeItem(workspaceShardKey(name, botId))
              continue
            }
            const shard = writeBotShard(store, botId, list, tier)
            rewritten.set(botId, shard)
            manifest[botId] = shard.count
          }
          for (const key of listShardKeys(store)) {
            const botId = decodeURIComponent(key.slice(shardPrefix.length))
            if (!(botId in manifest)) store.removeItem(key)
          }
          encodeAndWriteEnvelope(manifest, tier)
          nextShards.clear()
          for (const [botId, shard] of rewritten) nextShards.set(botId, shard)
          committed = true
        } catch (error) {
          if (!isQuotaError(error)) throw error
        }
      }
      if (!committed) throw new DOMException('Storage is full', 'QuotaExceededError')
    }

    // Phase 2: prune shards for deleted bots (and any orphans on first flush).
    if (!prunedOrphans) {
      for (const key of listShardKeys(store)) {
        const botId = decodeURIComponent(key.slice(shardPrefix.length))
        if (!nextShards.has(botId)) {
          try { store.removeItem(key) } catch { /* best effort */ }
        }
      }
      prunedOrphans = true
    } else {
      for (const botId of writtenShards.keys()) {
        if (!nextShards.has(botId)) {
          try { store.removeItem(workspaceShardKey(name, botId)) } catch { /* best effort */ }
          shardTierByBot.delete(botId)
        }
      }
    }
    writtenShards.clear()
    for (const [botId, shard] of nextShards) writtenShards.set(botId, shard)
  }

  const flush = (): void => {
    clearTimeout(timer)
    timer = undefined
    if (!pendingValue) return
    const value = pendingValue
    pendingValue = undefined
    try {
      writeSnapshot(value)
    } catch (error) {
      lastState = undefined
      lastEnvelopeJson = undefined
      onError(error)
    }
  }

  const getItem = (key: string): { state: S; version?: number } | null => {
    try {
      // Zustand only calls getItem during (re)hydration: discard any queued
      // in-memory write rather than flushing it over the snapshot being loaded.
      clearTimeout(timer)
      timer = undefined
      pendingValue = undefined
      const store = backing()
      const raw = store?.getItem(key)
      if (!raw) return null
      const parsed = JSON.parse(raw) as {
        state?: S
        version?: number
        messageShards?: Record<string, unknown>
      }
      if (!parsed || typeof parsed !== 'object' || !parsed.state || typeof parsed.state !== 'object') return parsed as never
      const inlineMessages = parsed.state.messages && typeof parsed.state.messages === 'object' ? parsed.state.messages : {}
      if (!parsed.messageShards || typeof parsed.messageShards !== 'object') {
        // Legacy single-key snapshot; migrate on the next write.
        lastState = undefined
        lastEnvelopeJson = undefined
        writtenShards.clear()
        prunedOrphans = false
        return parsed as { state: S; version?: number }
      }
      const messages: Record<string, ChatMessage[]> = {}
      const restoredShards = new Map<string, WrittenShard>()
      for (const [botId, list] of Object.entries(inlineMessages)) {
        if (Array.isArray(list)) messages[botId] = list
      }
      for (const botId of Object.keys(parsed.messageShards)) {
        try {
          const shardRaw = store?.getItem(workspaceShardKey(key, botId))
          if (shardRaw) {
            const shard = JSON.parse(shardRaw) as unknown
            if (Array.isArray(shard)) {
              messages[botId] = shard
              restoredShards.set(botId, { source: shard, count: shard.length })
              continue
            }
          }
        } catch {
          /* fall through to inline fallback */
        }
        if (!Array.isArray(messages[botId])) messages[botId] = []
      }
      // Prime dirty tracking so saving after launch only writes changed shards.
      lastState = undefined
      lastEnvelopeJson = raw
      writtenShards.clear()
      for (const [botId, shard] of restoredShards) writtenShards.set(botId, shard)
      prunedOrphans = true
      return { ...parsed, state: { ...parsed.state, messages } }
    } catch (error) {
      onError(error)
      return null
    }
  }

  const removeItem = (key: string): void => {
    clearTimeout(timer)
    timer = undefined
    pendingValue = undefined
    lastState = undefined
    lastEnvelopeJson = undefined
    writtenShards.clear()
    shardTierByBot.clear()
    prunedOrphans = false
    try {
      const store = backing()
      if (!store) return
      store.removeItem(key)
      removeAllShards(store)
    } catch (error) {
      onError(error)
    }
  }

  const storage: PersistStorage<S> = {
    getItem,
    setItem(_key, value) {
      if (lastState && shallow(lastState, value.state)) return
      lastState = value.state
      pendingValue = value
      if (debounceMs <= 0) flush()
      else {
        clearTimeout(timer)
        timer = setTimeout(flush, debounceMs)
      }
    },
    removeItem
  }

  return {
    storage,
    flush,
    clearAll: () => removeItem(name)
  }
}
