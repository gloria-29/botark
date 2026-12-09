import { performance } from 'node:perf_hooks'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { MuseNativeGateway } from '@main/muse-native/gateway'
import { JspbStreamBodyParser } from '@main/antigravity/antigravityProtocol'
import { readHarkStream } from '@main/hark/harkClient'

const RESULTS_FILE = process.env.BOTARK_BENCH_RESULTS || resolve('.cache/bench/results.jsonl')

function record(metric: string, valueMs: number, work: number, errors: number, extra?: Record<string, unknown>) {
  mkdirSync(dirname(RESULTS_FILE), { recursive: true })
  appendFileSync(RESULTS_FILE, JSON.stringify({ metric, valueMs, work, errors, ...extra }) + '\n')
}

function splitBytes(text: string, chunkSize: number): Uint8Array[] {
  const bytes = new TextEncoder().encode(text)
  const chunks: Uint8Array[] = []
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)))
  }
  return chunks
}

function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    }
  })
}

it('bench: Muse Noise gateway NDJSON subscription stream (4 MiB in 16 KiB frames)', async () => {
  const lines: string[] = [JSON.stringify({ ok: true, subscribed: true })]
  for (let i = 0; i < 200; i++) {
    lines.push(JSON.stringify({ type: 'event', event: 'delta.text_append', seq: i + 1, payload: { message_id: 'm1', text: `chunk-${i} ` } }))
  }
  // Realistic large snapshots: message_done with full transcript, and a chat.history backfill page.
  lines.push(JSON.stringify({
    type: 'event',
    event: 'delta.message_done',
    seq: 201,
    payload: { message_id: 'm1', status: 'completed', transcript: { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Muse report paragraph.\n'.repeat(50_000) }] }] } }
  }))
  lines.push(JSON.stringify({
    type: 'event',
    event: 'history.snapshot',
    seq: 202,
    payload: { messages: Array.from({ length: 60 }, (_, i) => ({ id: `h_${i}`, role: 'assistant', content: [{ type: 'text', text: `History ${i}: ${'x'.repeat(40_000)}` }] })) }
  }))
  const wire = lines.join('\n') + '\n'
  const chunks = splitBytes(wire, 16 * 1024)

  const gw = new MuseNativeGateway({ fetch: vi.fn() as unknown as typeof fetch })
  vi.spyOn(gw, 'connect').mockResolvedValue(undefined)
  let streamId = 1n
  vi.spyOn(gw as unknown as { send: () => bigint }, 'send').mockImplementation(() => streamId)

  let events = 0
  let errors = 0
  const start = performance.now()
  try {
    await gw.subscribe('chat.subscribe', { capabilities: ['delta_stream'] }, () => { events++ })
    const internal = gw as unknown as {
      streams: Map<bigint, { status?: number }>
      feed: (id: bigint, st: unknown, data: Uint8Array) => void
      finishStream: (id: bigint) => void
    }
    const st = internal.streams.get(streamId)!
    st.status = 200
    for (const chunk of chunks) internal.feed(streamId, st, chunk)
    internal.finishStream(streamId)
  } catch {
    errors++
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(events).toBe(202)
  record('muse_ndjson_4mib_16k_chunks_ms', elapsed, wire.length, errors, { bytes: wire.length, chunks: chunks.length, events })
})

it('bench: Muse Noise gateway reassembles a 12 MiB snapshot line in 16 KiB frames', async () => {
  const wire = JSON.stringify({ ok: true }) + '\n' + JSON.stringify({
    type: 'event',
    event: 'history.snapshot',
    seq: 1,
    payload: { blob: 'Z'.repeat(12 * 1024 * 1024) }
  }) + '\n'
  const chunks = splitBytes(wire, 16 * 1024)

  const gw = new MuseNativeGateway({ fetch: vi.fn() as unknown as typeof fetch })
  vi.spyOn(gw, 'connect').mockResolvedValue(undefined)
  let streamId = 1n
  vi.spyOn(gw as unknown as { send: () => bigint }, 'send').mockImplementation(() => streamId)

  let events = 0
  let errors = 0
  const start = performance.now()
  try {
    await gw.subscribe('chat.subscribe', {}, () => { events++ })
    const internal = gw as unknown as {
      streams: Map<bigint, { status?: number }>
      feed: (id: bigint, st: unknown, data: Uint8Array) => void
      finishStream: (id: bigint) => void
    }
    const st = internal.streams.get(streamId)!
    st.status = 200
    for (const chunk of chunks) internal.feed(streamId, st, chunk)
    internal.finishStream(streamId)
  } catch {
    errors++
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(events).toBe(1)
  record('muse_ndjson_12mib_single_line_ms', elapsed, wire.length, errors, { bytes: wire.length, chunks: chunks.length })
})

it('bench: Antigravity jspb-JSON stream body parser (4 MiB in 16 KiB chunks)', () => {
  const stepA = [1, 'step_1', { text: 'Antigravity agent output with "quotes" and \\escapes\\.\n'.repeat(30_000) }]
  const stepB = [2, 'step_2', { text: 'Second large trajectory payload: '.padEnd(2_200_000, 'y') }]
  const wire = JSON.stringify([[stepA, stepB], [0, '']])
  const chunks: string[] = []
  for (let offset = 0; offset < wire.length; offset += 16 * 1024) {
    chunks.push(wire.slice(offset, offset + 16 * 1024))
  }

  let events = 0
  let errors = 0
  const start = performance.now()
  try {
    const parser = new JspbStreamBodyParser()
    for (const chunk of chunks) events += parser.push(chunk).length
    parser.finish()
  } catch {
    errors++
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(events).toBe(3)
  record('antigravity_jspb_4mib_16k_chunks_ms', elapsed, wire.length, errors, { bytes: wire.length, chunks: chunks.length })
})

it('bench: Hark conversation SSE reader (4 MiB in 16 KiB chunks)', async () => {
  const frames: string[] = []
  for (let i = 0; i < 150; i++) {
    frames.push(`event: message\ndata: ${JSON.stringify({ type: 'delta', seq: i, text: `token-${i} ` })}\n\n`)
  }
  frames.push(`event: message\ndata: ${JSON.stringify({ type: 'snapshot', frames: [{ id: 'f1', content: 'Hark sync payload.\n'.repeat(180_000) }] })}\n\n`)
  const wire = frames.join('')
  const chunks = splitBytes(wire, 16 * 1024)
  const ses = {
    fetch: async () => new Response(streamFromChunks(chunks), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' }
    })
  }

  let received = 0
  let errors = 0
  const start = performance.now()
  try {
    await readHarkStream(ses as never, 'conv_bench', 'm', 'd', new AbortController().signal, (data) => {
      JSON.parse(data)
      received++
    })
  } catch {
    errors++
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(received).toBe(151)
  record('hark_sse_4mib_16k_chunks_ms', elapsed, wire.length, errors, { bytes: wire.length, chunks: chunks.length, frames: received })
})

it('bench: Grok listTranscriptEntries hydration of 60 entries (15 with media, 6 omitted bodies, 2 ms RTT)', async () => {
  vi.resetModules()
  const entries = Array.from({ length: 60 }, (_, i) => ({
    entry_id: `e_${i}`,
    seq: String(i + 1),
    updated_seq: String(i + 1),
    kind: i % 2 === 0 ? 'message' : 'send-message',
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `Entry ${i} content`,
    timestamp_ms: 1_760_000_000_000 + i * 1000,
    ...(i % 10 === 3 ? { body_omitted: true } : {}),
    ...(i % 4 === 1 ? { attachments: [{ path: `grokatt://file_${i}.png`, name: `file_${i}.png` }] } : {})
  }))
  let rpcCalls = 0
  const listTranscriptEntries = vi.fn(async (req: { beforeSeq?: string }) => {
    rpcCalls++
    await delay(2)
    if (req.beforeSeq) {
      const seq = Number(req.beforeSeq) - 1
      const match = entries.find((e) => e.seq === String(seq))!
      return { entries: [{ ...match, body_omitted: false }] }
    }
    return { entries, generation: 1, currentUpdatedSeq: '60' }
  })
  const resolveAttachmentReads = vi.fn(async (req: { paths: string[] }) => {
    rpcCalls++
    await delay(2)
    return {
      reads: req.paths.map((p) => ({ path: p, url: `https://cdn.example.test/${encodeURIComponent(p)}?sig=1`, expiresAtMs: Date.now() + 600_000 }))
    }
  })

  vi.doMock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] }, app: { isReady: () => false } }))
  vi.doMock('../../src/main/grok/grokSandAuth', () => ({
    activeGrokCredentialSignal: () => new AbortController().signal,
    forceRefreshSandAccessToken: async () => undefined,
    getValidGrokCredential: async () => ({ tokens: { accessToken: 'tok' }, machineId: 'mach' }),
    grokCredentialRevision: () => 1,
    grokFetcherForAccount: () => fetch
  }))
  vi.doMock('../../src/main/grok/connectClient', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/main/grok/connectClient')>()
    return {
      ...actual,
      GrokConnectClient: class {
        listTranscriptEntries = listTranscriptEntries
        resolveAttachmentReads = resolveAttachmentReads
        watchTranscripts = async function* (_req: unknown, signal?: AbortSignal) {
          await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }))
        }
      }
    }
  })

  let errors = 0
  let hydratedCount = 0
  let elapsed = 0
  try {
    const { runGrokRpc } = await import('../../src/main/grok/grokRpc')
    const { stopGrokAccountWatch } = await import('../../src/main/grok/grokWatchManager')
    const start = performance.now()
    try {
      const res = await runGrokRpc({ accountId: 'acc', op: 'listTranscriptEntries', agentId: 'agent_1', sessionId: 'sess_1', limit: 60 } as never)
      hydratedCount = (res.data as { hydrated: unknown[] }).hydrated.length
    } finally {
      elapsed = performance.now() - start
      stopGrokAccountWatch('*')
    }
  } catch {
    errors++
  } finally {
    vi.doUnmock('electron')
    vi.doUnmock('../../src/main/grok/grokSandAuth')
    vi.doUnmock('../../src/main/grok/connectClient')
    vi.resetModules()
  }
  expect(errors).toBe(0)
  expect(hydratedCount).toBe(60)
  record('grok_hydrate_60_entries_ms', elapsed, rpcCalls, errors, { entries: 60, rpcCalls })
})
