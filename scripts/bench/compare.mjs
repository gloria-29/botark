import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { loadavg } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const baselineDir = resolve(process.argv[2] || resolve(root, '.worktrees/baseline'))
const rounds = Math.max(1, Number(process.env.BOTARK_AB_ROUNDS || 5))
const outDir = resolve(root, '.cache/bench')
mkdirSync(outDir, { recursive: true })

function sample(cwd, tag) {
  const resultsFile = resolve(cwd, `.cache/bench/ab-${tag}.jsonl`)
  mkdirSync(dirname(resultsFile), { recursive: true })
  if (existsSync(resultsFile)) rmSync(resultsFile)
  execFileSync(
    process.execPath,
    [resolve(root, 'node_modules/vitest/vitest.mjs'), 'run', '--config', 'scripts/bench/vitest.config.mts'],
    { cwd, env: { ...process.env, NODE_ENV: 'production', BOTARK_BENCH_RESULTS: resultsFile }, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  return readFileSync(resultsFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

const median = (xs) => {
  const sorted = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

const series = new Map()
let errors = 0
for (let round = 0; round < rounds; round++) {
  for (const [side, dir] of [['before', baselineDir], ['after', root]]) {
    for (const row of sample(dir, side)) {
      errors += row.errors
      const key = `${row.metric}:${side}`
      if (!series.has(key)) series.set(key, { values: [], work: row.work })
      series.get(key).values.push(row.valueMs)
    }
  }
  console.log(`completed round ${round + 1}/${rounds}`)
}

const metrics = [...new Set([...series.keys()].map((k) => k.replace(/:(before|after)$/, '')))]
const lines = [
  '# Interleaved A/B benchmark report',
  '',
  `- Before: \`${execFileSync('git', ['-C', baselineDir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()}\``,
  `- After: \`${execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()}\``,
  `- Rounds: ${rounds} alternating A/B pairs (NODE_ENV=production), errors: ${errors}`,
  `- Host load average during run: ${loadavg().map((n) => n.toFixed(2)).join(', ')}`,
  '',
  '| Metric | Before median ms (range) | After median ms (range) | Delta |',
  '| :--- | ---: | ---: | ---: |'
]
for (const metric of metrics) {
  const before = series.get(`${metric}:before`)
  const after = series.get(`${metric}:after`)
  const bMed = median(before.values)
  const aMed = median(after.values)
  const delta = ((aMed - bMed) / bMed) * 100
  const fmt = (s) => `${median(s.values).toFixed(2)} (${Math.min(...s.values).toFixed(2)}..${Math.max(...s.values).toFixed(2)})`
  lines.push(`| \`${metric}\` | ${fmt(before)} | ${fmt(after)} | ${delta >= 0 ? '+' : ''}${delta.toFixed(1)}% |`)
  console.log(`${metric}: ${fmt(before)} -> ${fmt(after)} (${delta.toFixed(1)}%)`)
}
const report = lines.join('\n') + '\n'
writeFileSync(resolve(outDir, 'ab-report.md'), report)
if (errors > 0) process.exit(1)
