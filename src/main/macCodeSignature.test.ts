import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const dir = mkdtempSync(join(tmpdir(), 'botark-codesign-'))
const spawnMock = vi.fn()
const spawnSyncMock = vi.fn((..._args: unknown[]) => { throw new Error('spawnSync blocks the main process') })

vi.mock('node:child_process', () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
  spawnSync: (...args: unknown[]) => spawnSyncMock(...args)
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => dir,
    isPackaged: true
  },
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'keychain'
  },
  session: { fromPartition: () => ({ setProxy: vi.fn(async () => undefined) }) }
}))

vi.mock('./webContentsViewManager', () => ({
  partitionForAccount: (id: string) => `persist:bothub-account-${id}`
}))

const loadVault = async () => {
  vi.resetModules()
  return import('./securityVault')
}

const originalPlatform = process.platform

function fakeCodesignChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter
    stderr: EventEmitter
    kill: ReturnType<typeof vi.fn>
  }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = vi.fn()
  return child
}

beforeEach(() => {
  spawnMock.mockReset()
  spawnSyncMock.mockClear()
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
})

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  vi.useRealTimers()
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('inspectMacCodeSignature', () => {
  it('inspects codesign asynchronously without blocking the event loop and caches the result', async () => {
    const { getSecurityVaultStatus, inspectMacCodeSignature } = await loadVault()
    const child = fakeCodesignChild()
    spawnMock.mockReturnValue(child)

    let settled = false
    const pending = getSecurityVaultStatus().then((status) => {
      settled = true
      return status
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(settled).toBe(false)
    expect(spawnSyncMock).not.toHaveBeenCalled()
    expect(spawnMock).toHaveBeenCalledTimes(1)
    expect(spawnMock.mock.calls[0]?.[0]).toBe('/usr/bin/codesign')

    child.stderr.emit('data', Buffer.from('Executable=/Applications/BotArk.app/Contents/MacOS/BotArk\nAuthority=Developer ID Application: BotArk (TEAMID)\n'))
    child.emit('close', 0)

    const status = await pending
    expect(status.codeSigned).toBe(true)
    expect(status.signingAuthority).toBe('Developer ID Application: BotArk (TEAMID)')
    await expect(inspectMacCodeSignature()).resolves.toEqual({ codeSigned: true, authority: 'Developer ID Application: BotArk (TEAMID)' })
    expect(spawnMock).toHaveBeenCalledTimes(1)
  })

  it('shares one in-flight codesign process across concurrent callers and fails closed on error', async () => {
    const { inspectMacCodeSignature } = await loadVault()
    const child = fakeCodesignChild()
    spawnMock.mockReturnValue(child)

    const first = inspectMacCodeSignature()
    const second = inspectMacCodeSignature()
    expect(spawnMock).toHaveBeenCalledTimes(1)
    child.emit('error', new Error('codesign missing'))
    child.emit('close', 1)

    await expect(first).resolves.toEqual({ codeSigned: false })
    await expect(second).resolves.toEqual({ codeSigned: false })
  })

  it('terminates a stalled codesign process after the deadline and reports unsigned', async () => {
    const { inspectMacCodeSignature } = await loadVault()
    vi.useFakeTimers()
    const child = fakeCodesignChild()
    spawnMock.mockReturnValue(child)

    const pending = inspectMacCodeSignature()
    await vi.advanceTimersByTimeAsync(3_500)
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    child.emit('close', null)
    await expect(pending).resolves.toEqual({ codeSigned: false })
  })
})
