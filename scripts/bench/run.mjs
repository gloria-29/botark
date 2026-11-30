import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const runs = Math.max(1, Number(process.env.BOTARK_BENCH_RUNS || 5))
const resultsFile = resolve(root, '.cache/bench/results.jsonl')
const summaryFile = resolve(root, '.cache/bench/summary.json')
mkdirSync(dirname(resultsFile), { recursive: true })

const samples = new Map()
let totalErrors = 0
let totalWork = 0

for (let run = 0; run < runs; run++) {
  if (existsSync(resultsFile)) rmSync(resultsFile)
  try {
    execFileSync(
      process.execPath,
      [resolve(root, 'node_modules/vitest/vitest.mjs'), 'run', '--config', 'scripts/bench/vitest.config.mts'],
      {
        cwd: root,
        env: { ...process.env, NODE_ENV: 'production', BOTARK_BENCH_RESULTS: resultsFile },
        stdio: ['ignore', 'pipe', 'pipe']
      }
    )
  } catch (error) {
    process.stderr.write(error.stdout?.toString() ?? '')
    process.stderr.write(error.stderr?.toString() ?? '')
    process.exit(1)
  }
  const lines = readFileSync(resultsFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  for (const row of lines) {
    totalErrors += row.errors
    if (!samples.has(row.metric)) samples.set(row.metric, { values: [], work: row.work })
    samples.get(row.metric).values.push(row.valueMs)
  }
}

const median = (xs) => {
  const sorted = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

const summary = {}
for (const [metric, { values, work }] of samples) {
  const med = median(values)
  summary[metric] = {
    medianMs: Number(med.toFixed(3)),
    minMs: Number(Math.min(...values).toFixed(3)),
    maxMs: Number(Math.max(...values).toFixed(3)),
    runs: values.length,
    work
  }
  totalWork += work
  console.log(`${metric}: median ${med.toFixed(2)} ms (range ${Math.min(...values).toFixed(2)}..${Math.max(...values).toFixed(2)} ms, n=${values.length})`)
}
writeFileSync(summaryFile, JSON.stringify({ errors: totalErrors, summary }, null, 2) + '\n')

const primary = summary.markdown_stream_80_steps_ms?.medianMs ?? 0
console.log(JSON.stringify({ value: primary, errors: totalErrors, work: totalWork }))
if (totalErrors > 0) process.exit(1)
