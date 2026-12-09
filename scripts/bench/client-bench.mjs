import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import WebSocket from 'ws'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import { rendererAlias } from '../../vite.shared.mts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const outDir = resolve(root, '.cache/client-bench')
const rounds = Math.max(1, Number(process.env.BOTARK_CLIENT_BENCH_ROUNDS || 5))
const outJson = process.env.BOTARK_CLIENT_BENCH_OUT || resolve(outDir, 'summary.json')

await build({
  configFile: false,
  root,
  logLevel: 'silent',
  resolve: { alias: rendererAlias },
  plugins: [react()],
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    outDir,
    emptyOutDir: true,
    minify: true,
    target: 'chrome130',
    lib: {
      entry: resolve(root, 'scripts/bench/client-stream.entry.tsx'),
      formats: ['iife'],
      name: 'BotArkClientBench',
      fileName: () => 'bench.js'
    }
  }
})
writeFileSync(resolve(outDir, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"></head><body><script src="./bench.js"></script></body></html>')

const require = createRequire(import.meta.url)
const electronBin = require('electron')
const profile = resolve(outDir, `profile-${process.pid}`)
mkdirSync(profile, { recursive: true })
const { ELECTRON_RUN_AS_NODE: _runAsNode, ...cleanEnv } = process.env
const child = spawn(electronBin, [
  resolve(root, 'scripts/bench/client-main.cjs'),
  `--user-data-dir=${profile}`,
  '--no-sandbox'
], { cwd: root, env: { ...cleanEnv, BOTARK_BENCH_HTML: pathToFileURL(resolve(outDir, 'index.html')).href }, stdio: ['ignore', 'pipe', 'pipe'] })

let stderr = ''
child.stderr.on('data', (chunk) => { stderr += String(chunk) })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, timeoutMs, label) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const value = await fn()
    if (value) return value
    await sleep(100)
  }
  throw new Error(`Timed out waiting for ${label}: ${stderr.slice(-800)}`)
}

let ws
try {
  const portFile = resolve(profile, 'DevToolsActivePort')
  await waitFor(() => {
    try {
      return readFileSync(portFile, 'utf8').trim().split('\n')[0]
    } catch {
      return undefined
    }
  }, 25_000, 'DevToolsActivePort')
  const port = readFileSync(portFile, 'utf8').trim().split('\n')[0]
  const target = await waitFor(async () => {
    const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).catch(() => [])
    return list.find((t) => t.type === 'page' && t.url.startsWith('file://'))
  }, 25_000, 'benchmark page')
  ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((ok, fail) => { ws.once('open', ok); ws.once('error', fail) })
  let nextId = 1
  const pending = new Map()
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw))
    if (msg.method === 'Runtime.exceptionThrown') {
      process.stderr.write(`[page exception] ${JSON.stringify(msg.params.exceptionDetails).slice(0, 1200)}\n`)
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      process.stderr.write(`[page error] ${msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}\n`)
    }
    if (!msg.id || !pending.has(msg.id)) return
    const { resolveSend, rejectSend } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) rejectSend(new Error(msg.error.message))
    else resolveSend(msg.result)
  })
  const send = (method, params = {}) => new Promise((resolveSend, rejectSend) => {
    const id = nextId++
    pending.set(id, { resolveSend, rejectSend })
    ws.send(JSON.stringify({ id, method, params }))
  })
  await send('Runtime.enable')
  await waitFor(async () => {
    const res = await send('Runtime.evaluate', { expression: 'document.title', returnByValue: true })
    return res.result?.value === 'botark-client-bench-ready'
  }, 25_000, 'benchmark bundle')
  const res = await send('Runtime.evaluate', {
    expression: `window.__runClientBench(${rounds})`,
    returnByValue: true,
    awaitPromise: true
  })
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
  const summary = res.result.value
  for (const [metric, s] of Object.entries(summary)) {
    console.log(`${metric}: median ${s.medianMs.toFixed(2)} ms (range ${s.minMs.toFixed(2)}..${s.maxMs.toFixed(2)} ms, n=${s.runs})`)
  }
  mkdirSync(dirname(outJson), { recursive: true })
  writeFileSync(outJson, JSON.stringify(summary, null, 2) + '\n')
} finally {
  ws?.close()
  child.kill('SIGTERM')
  await sleep(200)
  rmSync(profile, { recursive: true, force: true })
}
