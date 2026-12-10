import { describe, expect, it } from 'vitest'
import { DispatchTaskRegistry } from './dispatchRegistry'

describe('DispatchTaskRegistry', () => {
  it('transitions tasks from running to completed or failed and returns views', () => {
    let now = 1_000
    const registry = new DispatchTaskRegistry({ now: () => now, ttlMs: 60_000, maxEntries: 10 })
    const target = { accountId: 'acc-1', agentId: 'agent-1' }

    const done = registry.create(target, 'task-done')
    expect(registry.view(done.taskId)).toEqual({ task_id: 'task-done', status: 'running' })
    now += 5_000
    registry.complete(done.taskId, 'Here is the summary.')
    expect(registry.view(done.taskId)).toEqual({
      task_id: 'task-done',
      status: 'completed',
      result: 'Here is the summary.'
    })
    expect(registry.get(done.taskId)?.updatedAtMs).toBe(6_000)

    const failed = registry.create(target, 'task-failed')
    registry.fail(failed.taskId, 'Timed out')
    expect(registry.view(failed.taskId)).toEqual({
      task_id: 'task-failed',
      status: 'failed',
      error: 'Timed out'
    })
  })

  it('expires entries after the configured TTL', () => {
    let now = 10_000
    const registry = new DispatchTaskRegistry({ now: () => now, ttlMs: 1_000, maxEntries: 10 })
    registry.create({ accountId: 'a', agentId: 'b' }, 'ttl-task')
    expect(registry.view('ttl-task')?.status).toBe('running')

    now += 999
    expect(registry.view('ttl-task')?.status).toBe('running')

    now += 2
    expect(registry.view('ttl-task')).toBeUndefined()
    expect(registry.size).toBe(0)
  })

  it('bounds size by pruning expired entries and evicting terminal entries before running ones', () => {
    let now = 0
    const registry = new DispatchTaskRegistry({ now: () => now, ttlMs: 100_000, maxEntries: 3 })
    const target = { accountId: 'a', agentId: 'b' }

    registry.create(target, 'running-old')
    now += 1
    registry.create(target, 'done-mid')
    registry.complete('done-mid', 'ok')
    now += 1
    registry.create(target, 'running-new')

    now += 1
    registry.create(target, 'overflow')
    expect(registry.size).toBe(3)
    expect(registry.view('done-mid')).toBeUndefined()
    expect(registry.view('running-old')?.status).toBe('running')
    expect(registry.view('running-new')?.status).toBe('running')
    expect(registry.view('overflow')?.status).toBe('running')

    now += 100_000
    registry.create(target, 'after-expiry')
    expect(registry.size).toBe(1)
    expect(registry.view('after-expiry')?.status).toBe('running')
  })
})
