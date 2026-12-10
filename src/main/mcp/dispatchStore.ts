import { join } from 'node:path'
import { app } from 'electron'
import type { DispatchAgentTarget } from '@shared/dispatchMcp'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'

const STORE_FILE = 'botark-dispatch-mcp.json'

export interface StoredDispatchMcpConfig {
  /** SHA-256 hex digest of the connector Bearer token. Plaintext tokens are never written to disk. */
  tokenSha256?: string
  tokenCreatedAtMs?: number
  allowedTargets: DispatchAgentTarget[]
  confirmEachTask: boolean
}

function storePath(): string {
  return join(app.getPath('userData'), STORE_FILE)
}

export function sanitizeDispatchTargets(raw: unknown): DispatchAgentTarget[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: DispatchAgentTarget[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const accountId = typeof rec['accountId'] === 'string' ? rec['accountId'].trim() : ''
    const agentId = typeof rec['agentId'] === 'string' ? rec['agentId'].trim() : ''
    if (!accountId || !agentId || accountId.length > 256 || agentId.length > 256) continue
    if (accountId.includes(':') || agentId.includes(':')) continue
    const key = `${accountId}:${agentId}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ accountId, agentId })
  }
  return out
}

function isValidConfig(raw: unknown): boolean {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

export function loadDispatchMcpConfig(): StoredDispatchMcpConfig {
  const raw = readJsonFile<Partial<StoredDispatchMcpConfig>>(storePath(), {}, isValidConfig)
  return {
    ...(typeof raw.tokenSha256 === 'string' && /^[0-9a-f]{64}$/i.test(raw.tokenSha256)
      ? { tokenSha256: raw.tokenSha256.toLowerCase() }
      : {}),
    ...(typeof raw.tokenCreatedAtMs === 'number' && Number.isFinite(raw.tokenCreatedAtMs)
      ? { tokenCreatedAtMs: raw.tokenCreatedAtMs }
      : {}),
    allowedTargets: sanitizeDispatchTargets(raw.allowedTargets),
    confirmEachTask: raw.confirmEachTask === true
  }
}

export function saveDispatchMcpConfig(config: StoredDispatchMcpConfig): void {
  const payload: StoredDispatchMcpConfig = {
    ...(config.tokenSha256 ? { tokenSha256: config.tokenSha256 } : {}),
    ...(config.tokenCreatedAtMs ? { tokenCreatedAtMs: config.tokenCreatedAtMs } : {}),
    allowedTargets: sanitizeDispatchTargets(config.allowedTargets),
    confirmEachTask: config.confirmEachTask === true
  }
  writeJsonAtomic(storePath(), payload, 0o600)
}
