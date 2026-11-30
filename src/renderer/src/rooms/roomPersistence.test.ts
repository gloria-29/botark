import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CollabRoom } from './model'
import {
  clearRoomPersistence,
  flushRoomPersistence,
  renameRoom,
  updateRoomConfig,
  useRooms
} from './roomStore'

const KEY = 'botark-collaboration-rooms'

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: vi.fn((key: string) => map.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { map.set(key, String(value)) }),
    removeItem: vi.fn((key: string) => { map.delete(key) }),
    clear: vi.fn(() => map.clear()),
    key: vi.fn((index: number) => [...map.keys()][index] ?? null),
    get length() { return map.size }
  }
}

let storage: ReturnType<typeof memoryStorage>

beforeEach(() => {
  vi.useFakeTimers()
  storage = memoryStorage()
  vi.stubGlobal('localStorage', storage)
  useRooms.setState({ rooms: [], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
  storage.setItem.mockClear()
})

afterEach(() => {
  flushRoomPersistence()
  useRooms.setState({ rooms: [] })
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function seedRoom(): CollabRoom {
  const room: CollabRoom = { id: 'room-persist', title: 'Initial', brief: '', members: [], mode: 'manual', limit: 4, messages: [] }
  useRooms.setState({ rooms: [room] })
  vi.advanceTimersByTime(400)
  storage.setItem.mockClear()
  return room
}

it('coalesces a burst of room updates into one deferred serialization and write', () => {
  const room = seedRoom()
  renameRoom(room.id, 'Step 1')
  renameRoom(room.id, 'Step 2')
  updateRoomConfig(room.id, { title: 'Step 3', limit: 6 })
  updateRoomConfig(room.id, { title: 'Step 4', limit: 8 })
  renameRoom(room.id, 'Final title')

  expect(storage.setItem).not.toHaveBeenCalled()
  vi.advanceTimersByTime(350)
  expect(storage.setItem).toHaveBeenCalledTimes(1)
  const saved = JSON.parse(storage.getItem(KEY) ?? '{}') as { state: { rooms: CollabRoom[] } }
  expect(saved.state.rooms[0]).toMatchObject({ id: room.id, title: 'Final title', limit: 8 })
})

it('flushes pending room state immediately on demand', () => {
  const room = seedRoom()
  renameRoom(room.id, 'Before hide')
  expect(storage.setItem).not.toHaveBeenCalled()
  flushRoomPersistence()
  expect(storage.setItem).toHaveBeenCalledTimes(1)
  expect(storage.getItem(KEY)).toContain('Before hide')
})

it('cancels any queued room write when persistence is cleared', () => {
  const room = seedRoom()
  renameRoom(room.id, 'Should not reappear')
  clearRoomPersistence()
  expect(storage.getItem(KEY)).toBeNull()
  vi.advanceTimersByTime(1000)
  expect(storage.setItem).not.toHaveBeenCalled()
  expect(storage.getItem(KEY)).toBeNull()
})
