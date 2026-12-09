import { performance } from 'node:perf_hooks'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { parseGrokTranscriptEntry } from '@main/grok/grokTranscriptDecoder'
import { GrokEntryRevisions } from '@main/grok/grokTranscriptWatch'

const RESULTS_FILE = process.env.BOTARK_BENCH_RESULTS || resolve('.cache/bench/results.jsonl')

function record(metric: string, valueMs: number, work: number, errors: number, extra?: Record<string, unknown>) {
  mkdirSync(dirname(RESULTS_FILE), { recursive: true })
  appendFileSync(RESULTS_FILE, JSON.stringify({ metric, valueMs, work, errors, ...extra }) + '\n')
}

function buildMarkdownReport(sections: number): string {
  const parts: string[] = []
  for (let i = 0; i < sections; i++) {
    parts.push(
      `## Section ${i}: Architecture & Protocol Review`,
      '',
      `This paragraph reviews **adapter ${i}** with \`inlineCode(${i})\`, a [reference](https://example.com/doc/${i}), and ~~deprecated~~ notes.`,
      '',
      `- [x] Verify envelope framing for session ${i}`,
      `- [ ] Check reconnect backoff and timeout handling`,
      `- Stream chunk ordering & idempotency key ${i}`,
      '',
      '```ts',
      `export function checkSession${i}(id: string): boolean {`,
      `  return id.length > 0 && id.startsWith('sess_')`,
      `}`,
      '```',
      ''
    )
  }
  return parts.join('\n')
}

it('bench: decodes and deduplicates 300 base64 Grok streaming frames of a growing reply', () => {
  const full = buildMarkdownReport(40)
  const frames = 300
  const revisions = new GrokEntryRevisions()
  let accepted = 0
  let errors = 0
  const start = performance.now()
  for (let i = 1; i <= frames; i++) {
    const text = full.slice(0, Math.ceil((full.length * i) / frames))
    const body = Buffer.from(JSON.stringify({
      id: 'entry_stream',
      seq: '42',
      kind: 'send-message',
      role: 'assistant',
      text,
      timestamp_ms: 1_760_000_000_000
    }), 'utf8').toString('base64url')
    const row: Record<string, unknown> = {
      entry_id: 'entry_stream',
      seq: '42',
      updated_seq: String(100 + i),
      is_streaming: i < frames,
      body
    }
    try {
      const parsed = parseGrokTranscriptEntry(row, 'agent_bench', 'sess_bench')
      if (parsed && revisions.accept(parsed)) accepted++
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(accepted).toBe(frames)
  record('grok_stream_300_frames_ms', elapsed, frames, errors, { frames, bytes: full.length })
})

it('bench: resolves account proxy URLs 1,000 times from a 100-account store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'botark-bench-proxy-'))
  const store: Record<string, { enc: string }> = {}
  for (let i = 0; i < 100; i++) {
    const cfg = { mode: 'socks5', host: `proxy-${i}.example.com`, port: 1080 + i, username: `user${i}`, password: `secret-password-${i}` }
    store[`acc_${i}`] = { enc: Buffer.from(`ok:${JSON.stringify(cfg)}`, 'utf8').toString('base64') }
  }
  writeFileSync(join(dir, 'muse-account-proxy.json'), JSON.stringify(store, null, 2))

  vi.doMock('electron', () => ({
    app: { getPath: () => dir },
    safeStorage: {
      isAsyncEncryptionAvailable: async () => true,
      decryptStringAsync: async (buf: Buffer) => ({ result: buf.toString('utf8').slice(3), shouldReEncrypt: false })
    },
    session: { fromPartition: () => ({ setProxy: async () => undefined, closeAllConnections: async () => undefined }) }
  }))
  vi.doMock('../../src/main/webContentsViewManager', () => ({ partitionForAccount: (id: string) => `persist:${id}` }))

  const errors = 0
  let lastUrl = ''
  try {
    const mod = await import('../../src/main/muse/accountProxy')
    const start = performance.now()
    for (let i = 0; i < 1_000; i++) {
      lastUrl = (await mod.loadAccountProxyUrl(`acc_${i % 100}`)) ?? ''
    }
    const elapsed = performance.now() - start
    expect(lastUrl).toContain('proxy-99.example.com')
    record('proxy_url_1000_lookups_ms', elapsed, 1_000, errors, { accounts: 100, lookups: 1_000 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
