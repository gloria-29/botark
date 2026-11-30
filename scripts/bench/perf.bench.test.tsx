import { performance } from 'node:perf_hooks'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { MarkdownText } from '@/components/chat/MarkdownText'
import { GrokConnectClient } from '@main/grok/connectClient'

const RESULTS_FILE = process.env.BOTARK_BENCH_RESULTS || resolve('.cache/bench/results.jsonl')

function record(metric: string, valueMs: number, work: number, errors: number, extra?: Record<string, unknown>) {
  mkdirSync(dirname(RESULTS_FILE), { recursive: true })
  appendFileSync(RESULTS_FILE, JSON.stringify({ metric, valueMs, work, errors, ...extra }) + '\n')
}

function encodeFrame(flags: number, value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value), 'utf8')
  const out = Buffer.alloc(5 + payload.length)
  out[0] = flags
  out.writeUInt32BE(payload.length, 1)
  payload.copy(out, 5)
  return out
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
      '| Platform | Status | Latency |',
      '| :--- | :--- | ---: |',
      `| Grok Bot | online | ${12 + i} ms |`,
      `| Hermes | streaming | ${20 + i} ms |`,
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

it('bench: streams a Markdown report across 80 incremental renders', () => {
  const full = buildMarkdownReport(30)
  const steps = 80
  let errors = 0
  let lastHtml = ''
  const start = performance.now()
  for (let step = 1; step <= steps; step++) {
    const slice = full.slice(0, Math.floor((full.length * step) / steps))
    try {
      lastHtml = renderToStaticMarkup(<MarkdownText text={slice} />)
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(lastHtml).toContain('checkSession29')
  expect(lastHtml).toContain('<table')
  record('markdown_stream_80_steps_ms', elapsed, full.length, errors, { bytes: full.length, steps })
})

it('bench: re-renders an unchanged Markdown transcript 40 times', () => {
  const full = buildMarkdownReport(30)
  let errors = 0
  let lastHtml = ''
  const start = performance.now()
  for (let i = 0; i < 40; i++) {
    try {
      lastHtml = renderToStaticMarkup(<MarkdownText text={full} />)
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(lastHtml).toContain('checkSession29')
  record('markdown_rerender_40x_ms', elapsed, full.length * 40, errors, { bytes: full.length, renders: 40 })
})

it('bench: reassembles a 2 MiB Connect frame from 1 KiB chunks', async () => {
  const payload = Buffer.from(JSON.stringify({ data: 'A'.repeat(2 * 1024 * 1024) }), 'utf8')
  const wire = Buffer.alloc(5 + payload.length)
  wire.writeUInt32BE(payload.length, 1)
  payload.copy(wire, 5)
  const trailer = encodeFrame(0x02, {})
  const full = Buffer.concat([wire, trailer])

  const client = new GrokConnectClient({
    auth: { accessToken: 'bench-token' },
    fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < full.length; offset += 1024) {
          controller.enqueue(full.subarray(offset, Math.min(offset + 1024, full.length)))
        }
        controller.close()
      }
    }), { status: 200 })
  })

  let bytes = 0
  let errors = 0
  const start = performance.now()
  try {
    for await (const frame of client.watchTranscripts({ cursors: [] })) {
      bytes += JSON.stringify(frame).length
    }
  } catch {
    errors++
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(bytes).toBeGreaterThan(2 * 1024 * 1024)
  record('connect_2mib_frame_ms', elapsed, full.length, errors, { wireBytes: full.length })
})

it('bench: decodes 300 Connect frames delivered in 1 KiB TCP chunks', async () => {
  const frames: Buffer[] = []
  for (let i = 0; i < 300; i++) {
    frames.push(encodeFrame(0x00, {
      rows: {
        agentId: 'agent-bench',
        generation: 1,
        entries: [{
          entryId: `entry-${i}`,
          seq: String(i + 1),
          updatedSeq: String(i + 1),
          kind: 'send-message',
          role: 'assistant',
          content: `Reply ${i}: `.padEnd(1800, 'x')
        }]
      }
    }))
  }
  frames.push(encodeFrame(0x02, {}))
  const wire = Buffer.concat(frames)
  const chunks: Uint8Array[] = []
  for (let offset = 0; offset < wire.length; offset += 1024) {
    chunks.push(wire.subarray(offset, Math.min(offset + 1024, wire.length)))
  }

  const client = new GrokConnectClient({
    auth: { accessToken: 'bench-token' },
    fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      }
    }), { status: 200 })
  })

  let count = 0
  let errors = 0
  const start = performance.now()
  try {
    for await (const frame of client.watchTranscripts({ cursors: [{ agent_id: 'agent-bench' }] })) {
      const rows = frame['rows'] as { entries?: unknown[] } | undefined
      if (rows?.entries?.length) count++
    }
  } catch {
    errors++
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(count).toBe(300)
  record('connect_stream_300_frames_ms', elapsed, wire.length, errors, { frames: count, wireBytes: wire.length })
})
