/**
 * Redacted diagnostics for Antigravity login / session verification failures.
 *
 * Logs only booleans, cookie *names* from a fixed allowlist, numeric Google
 * multi-account indices (`0`, `1`, ...), HTTP/gRPC status codes, and Google's
 * machine-readable `google.rpc.ErrorInfo` reason. Never logs cookie values,
 * Authorization headers, tokens, account IDs, email addresses, or full URLs.
 */

import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app } from 'electron'
import { loadProxyConfig } from '../muse/accountProxy'
import {
  ANTIGRAVITY_API_ORIGIN,
  ANTIGRAVITY_RPC_PREFIX,
  ANTIGRAVITY_SESSION_COOKIE_NAMES,
  ANTIGRAVITY_SIGNING_COOKIE_NAMES
} from './antigravityProtocol'

export type AntigravityAuthStage =
  | 'open-login'
  | 'login-probe'
  | 'login-close'
  | 'import-verify'
  | 'auth-status'
  | 'rpc'
  | 'stream'

export type AntigravityAuthOutcome =
  | 'ok'
  | 'no-cookies'
  | 'unauthorized'
  | 'forbidden'
  | 'empty-profile'
  | 'invalid-input'
  | 'network'
  | 'error'

export interface AntigravityCookiePresence {
  hasSigningCookie: boolean
  signingCookies: string[]
  hasSessionCookie: boolean
}

export interface AntigravityAuthDiagnostic {
  stage: AntigravityAuthStage
  outcome: AntigravityAuthOutcome
  method?: string
  httpStatus?: number
  grpcCode?: number
  errorReason?: string
  authUser?: string
  attemptedAuthUsers?: string[]
  cookiePresence: AntigravityCookiePresence
  cookieSource?: 'api-origin' | 'web-origin' | 'none'
  hasAuthHeader?: boolean
  clockSkewMs?: number
  proxyMode?: string
  firefoxCompat?: boolean
}

export function summarizeAntigravityCookies(
  cookies: ReadonlyArray<{ name: string; value: string }>
): AntigravityCookiePresence {
  const names = new Set(cookies.filter((c) => Boolean(c.name && c.value)).map((c) => c.name))
  const signingCookies = ANTIGRAVITY_SIGNING_COOKIE_NAMES.filter((name) => names.has(name))
  return {
    hasSigningCookie: signingCookies.length > 0,
    signingCookies: [...signingCookies],
    hasSessionCookie: ANTIGRAVITY_SESSION_COOKIE_NAMES.some((name) => names.has(name))
  }
}

function sanitizeMethod(method: string | undefined): string | undefined {
  return method && /^[A-Za-z]{1,64}$/.test(method) ? method : undefined
}

function sanitizeReason(reason: string | undefined): string | undefined {
  return reason && /^[A-Z0-9_]{1,64}$/.test(reason) ? reason : undefined
}

function sanitizeAuthUser(value: string | undefined): string | undefined {
  return value && /^(?:0|[1-9]\d{0,2})$/.test(value) ? value : undefined
}

export function buildAntigravityAuthLogEntry(event: AntigravityAuthDiagnostic): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    stage: event.stage,
    outcome: event.outcome,
    hasSigningCookie: event.cookiePresence.hasSigningCookie,
    signingCookies: event.cookiePresence.signingCookies,
    hasSessionCookie: event.cookiePresence.hasSessionCookie
  }
  const method = sanitizeMethod(event.method)
  if (method) {
    entry.method = method
    entry.endpointHost = new URL(ANTIGRAVITY_API_ORIGIN).hostname
    entry.endpointPath = `${ANTIGRAVITY_RPC_PREFIX}/${method}`
  }
  const authUser = sanitizeAuthUser(event.authUser)
  if (authUser !== undefined) entry.authUser = authUser
  if (event.attemptedAuthUsers?.length) {
    entry.attemptedAuthUsers = event.attemptedAuthUsers
      .map(sanitizeAuthUser)
      .filter((v): v is string => v !== undefined)
  }
  if (typeof event.httpStatus === 'number' && Number.isFinite(event.httpStatus)) entry.httpStatus = event.httpStatus
  if (typeof event.grpcCode === 'number' && Number.isFinite(event.grpcCode)) entry.grpcCode = event.grpcCode
  const reason = sanitizeReason(event.errorReason)
  if (reason) entry.errorReason = reason
  if (event.cookieSource) entry.cookieSource = event.cookieSource
  if (typeof event.hasAuthHeader === 'boolean') entry.hasAuthHeader = event.hasAuthHeader
  if (typeof event.clockSkewMs === 'number' && Number.isFinite(event.clockSkewMs)) {
    entry.clockSkewMs = Math.round(event.clockSkewMs / 1000) * 1000
  }
  if (event.proxyMode && /^(?:direct|http|https|socks5|socks5h|unreadable)$/.test(event.proxyMode)) {
    entry.proxyMode = event.proxyMode
  }
  if (typeof event.firefoxCompat === 'boolean') entry.firefoxCompat = event.firefoxCompat
  return entry
}

const lastLoggedSignatures = new Map<string, { signature: string; at: number }>()
const DEDUPE_WINDOW_MS = 10_000
const DIAGNOSTIC_LOG_FILE = 'antigravity-auth.log'
const MAX_DIAGNOSTIC_LOG_BYTES = 64 * 1024

export function getAntigravityDiagnosticLogPath(): string | undefined {
  try {
    if (typeof app?.getPath !== 'function') return undefined
    const dir = app.getPath('logs')
    return dir ? join(dir, DIAGNOSTIC_LOG_FILE) : undefined
  } catch {
    return undefined
  }
}

function appendDiagnosticLogFile(line: string): void {
  try {
    const filePath = getAntigravityDiagnosticLogPath()
    if (!filePath) return
    mkdirSync(dirname(filePath), { recursive: true })
    try {
      if (statSync(filePath).size > MAX_DIAGNOSTIC_LOG_BYTES) {
        const existing = readFileSync(filePath, 'utf8')
        const lines = existing.split('\n')
        const tail = lines.slice(Math.max(0, lines.length - 100)).join('\n')
        const tmpPath = `${filePath}.${process.pid}.tmp`
        writeFileSync(tmpPath, tail, { encoding: 'utf8', mode: 0o600 })
        renameSync(tmpPath, filePath)
      }
    } catch {
      /* file does not exist yet */
    }
    appendFileSync(filePath, line + '\n', { encoding: 'utf8', mode: 0o600 })
  } catch {
    /* file logging is best-effort and must never affect auth */
  }
}

export function logAntigravityAuthDiagnostic(event: AntigravityAuthDiagnostic): void {
  const entry = buildAntigravityAuthLogEntry(event)
  const signature = JSON.stringify(entry)
  const now = Date.now()
  const previous = lastLoggedSignatures.get(event.stage)
  if (previous && previous.signature === signature && now - previous.at < DEDUPE_WINDOW_MS) return
  lastLoggedSignatures.set(event.stage, { signature, at: now })
  if (event.outcome === 'ok') {
    console.info('[antigravity-auth]', signature)
  } else {
    console.warn('[antigravity-auth]', signature)
  }
  appendDiagnosticLogFile(`${new Date(now).toISOString()} [antigravity-auth] ${signature}`)
}

export async function getAntigravityProxyModeForDiagnostics(accountId: string): Promise<string | undefined> {
  if (typeof loadProxyConfig !== 'function') return undefined
  try {
    return (await loadProxyConfig(accountId)).mode
  } catch {
    return 'unreadable'
  }
}
