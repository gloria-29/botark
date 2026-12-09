import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildAntigravityAuthLogEntry,
  getAntigravityDiagnosticLogPath,
  logAntigravityAuthDiagnostic,
  summarizeAntigravityCookies
} from './antigravityDiagnostics'
import { ANTIGRAVITY_API_ORIGIN } from './antigravityProtocol'

const { fetchRpc, getCookies, logsDir } = vi.hoisted(() => ({
  fetchRpc: vi.fn<(_url: string, _opts: RequestInit) => Promise<Response>>(),
  getCookies: vi.fn(async (_filter: { url: string }) => [
    { name: 'SAPISID', value: 'SECRET_SAPISID_VALUE' },
    { name: '__Secure-1PAPISID', value: 'SECRET_1PAPISID_VALUE' }
  ]),
  logsDir: { path: '' }
}))

vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'logs' ? logsDir.path : '') },
  session: {
    fromPartition: () => ({
      fetch: fetchRpc,
      getUserAgent: () => 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/147.0.0.0 Safari/537.36',
      cookies: {
        get: async (filter: { url: string }) => (filter.url.includes('.invalid') ? [] : getCookies(filter)),
        set: async () => undefined
      }
    })
  }
}))
vi.mock('../muse/accountProxy', () => ({
  applyProxyToPartition: async () => undefined,
  loadProxyConfig: async () => ({ mode: 'socks5' })
}))
vi.mock('../webContentsViewManager', () => ({ partitionForAccount: (id: string) => id }))

describe('antigravityDiagnostics', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-09T06:00:00Z'))
    logsDir.path = mkdtempSync(join(tmpdir(), 'botark-ag-logs-'))
    fetchRpc.mockReset()
    getCookies.mockClear()
  })

  afterEach(() => {
    if (logsDir.path) rmSync(logsDir.path, { recursive: true, force: true })
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('writes a bounded, redacted diagnostic log file under Electron logs path', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const logPath = getAntigravityDiagnosticLogPath()!
    expect(logPath).toBe(join(logsDir.path, 'antigravity-auth.log'))
    writeFileSync(logPath, 'old-entry\n'.repeat(8000), 'utf8')

    logAntigravityAuthDiagnostic({
      stage: 'import-verify',
      outcome: 'unauthorized',
      method: 'GetUserProfile',
      httpStatus: 401,
      cookiePresence: summarizeAntigravityCookies([{ name: 'SAPISID', value: 'SECRET_SAPISID_VALUE' }])
    })

    const content = readFileSync(logPath, 'utf8')
    expect(content.length).toBeLessThan(70_000)
    expect(content).toContain('[antigravity-auth] {"stage":"import-verify","outcome":"unauthorized"')
    expect(content).not.toContain('SECRET_')
  })

  it('summarizes only allowlisted cookie names and presence flags, never values', () => {
    expect(summarizeAntigravityCookies([
      { name: 'SAPISID', value: 'SECRET_SAPISID_VALUE' },
      { name: 'NID', value: 'SECRET_NID_VALUE' },
      { name: 'SID', value: 'SECRET_SID_VALUE' }
    ])).toEqual({
      hasSigningCookie: true,
      signingCookies: ['SAPISID'],
      hasSessionCookie: true
    })
  })

  it('builds a redacted structured log entry with endpoint path, status, and cookie presence', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    logAntigravityAuthDiagnostic({
      stage: 'login-probe',
      outcome: 'unauthorized',
      method: 'GetUserProfile',
      httpStatus: 401,
      grpcCode: 16,
      errorReason: 'CREDENTIALS_MISSING',
      authUser: '0',
      cookiePresence: summarizeAntigravityCookies([
        { name: 'SAPISID', value: 'SECRET_SAPISID_VALUE' },
        { name: 'SID', value: 'SECRET_SID_VALUE' }
      ]),
      cookieSource: 'api-origin',
      hasAuthHeader: true,
      clockSkewMs: 12_345,
      proxyMode: 'socks5',
      firefoxCompat: false
    })

    expect(warn).toHaveBeenCalledOnce()
    const [prefix, rawJson] = warn.mock.calls[0]!
    expect(prefix).toBe('[antigravity-auth]')
    const serialized = String(rawJson)
    expect(serialized).not.toContain('SECRET_')
    const parsed = JSON.parse(serialized)
    expect(parsed).toMatchObject({
      stage: 'login-probe',
      outcome: 'unauthorized',
      method: 'GetUserProfile',
      endpointHost: 'aicode.clients6.google.com',
      endpointPath: '/$rpc/google.gca.aicode.v1alpha.JetskiRemoteAgentProxyService/GetUserProfile',
      httpStatus: 401,
      grpcCode: 16,
      errorReason: 'CREDENTIALS_MISSING',
      authUser: '0',
      hasSigningCookie: true,
      signingCookies: ['SAPISID'],
      hasSessionCookie: true,
      hasAuthHeader: true,
      clockSkewMs: 12_000,
      proxyMode: 'socks5'
    })
  })

  it('drops non-allowlisted strings and deduplicates repeated poll failures within 10s', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const event = {
      stage: 'login-probe' as const,
      outcome: 'unauthorized' as const,
      method: 'GetUserProfile?email=alice@example.com',
      errorReason: 'alice@example.com',
      httpStatus: 401,
      cookiePresence: { hasSigningCookie: true, signingCookies: ['SAPISID'], hasSessionCookie: true }
    }
    logAntigravityAuthDiagnostic(event)
    logAntigravityAuthDiagnostic(event)
    expect(warn).toHaveBeenCalledTimes(1)
    const entry = buildAntigravityAuthLogEntry(event)
    expect(entry.method).toBeUndefined()
    expect(entry.errorReason).toBeUndefined()
    expect(JSON.stringify(entry)).not.toContain('alice@example.com')

    vi.advanceTimersByTime(11_000)
    logAntigravityAuthDiagnostic(event)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('logs redacted RPC diagnostics on HTTP 401 without leaking account IDs, cookies, or auth headers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { probeAntigravitySession } = await import('./antigravityClient')
    getCookies.mockImplementation(async (filter) =>
      filter.url === ANTIGRAVITY_API_ORIGIN
        ? [{ name: 'SAPISID', value: 'SECRET_SAPISID_VALUE' }]
        : []
    )
    fetchRpc.mockImplementation(async () => Response.json([
      16,
      'Request is missing required authentication credential.',
      [['type.googleapis.com/google.rpc.ErrorInfo', ['CREDENTIALS_MISSING', 'googleapis.com', []]]]
    ], { status: 401 }))

    const probe = await probeAntigravitySession('user-private-account-id', undefined, 'login-probe')
    expect(probe.signedIn).toBe(false)
    expect(warn).toHaveBeenCalled()
    const output = warn.mock.calls.map((call) => call.map(String).join(' ')).join('\n')
    expect(output).toContain('"stage":"login-probe"')
    expect(output).toContain('"httpStatus":401')
    expect(output).toContain('"errorReason":"CREDENTIALS_MISSING"')
    expect(output).toContain('"hasSigningCookie":true')
    expect(output).toContain('"hasSessionCookie":false')
    expect(output).not.toContain('SECRET_')
    expect(output).not.toContain('user-private-account-id')
    expect(output).not.toContain('SAPISIDHASH ')
  })

  it('compensates for local clock skew using Google response Date headers when signing SAPISIDHASH', async () => {
    const { callAntigravityRpc, getAntigravityServerClockOffsetMs } = await import('./antigravityClient')
    const skewMs = 10 * 60 * 1000
    const serverNow = new Date(Date.now() + skewMs).toUTCString()
    fetchRpc
      .mockResolvedValueOnce(new Response('[]', { status: 200, headers: { Date: serverNow } }))
      .mockResolvedValueOnce(Response.json([]))

    await callAntigravityRpc('clock-skew', 'ListAvailableModels')
    expect(getAntigravityServerClockOffsetMs()).toBe(skewMs)

    await callAntigravityRpc('clock-skew', 'ListAvailableModels')
    const auth = new Headers(fetchRpc.mock.lastCall?.[1].headers).get('Authorization')!
    const ts = Number(/^SAPISIDHASH (\d+)_/.exec(auth)?.[1])
    expect(ts).toBe(Math.floor((Date.now() + skewMs) / 1000))
  })
})
