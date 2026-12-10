import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { Readable } from 'node:stream'
import { app } from 'electron'

const TUNNEL_START_TIMEOUT_MS = 30_000
const QUICK_TUNNEL_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/

export interface CloudflaredTunnelHandle {
  publicUrl: string
  proc: ChildProcessByStdio<null, Readable, Readable>
}

export function cloudflaredBinary(): string | null {
  const name = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const extraUnixDirs = process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']
  const roots = [
    process.resourcesPath ? join(process.resourcesPath, 'bin') : null,
    process.resourcesPath ?? null,
    join(app.getPath('userData'), 'bin'),
    join(process.cwd(), 'resources', 'bin'),
    ...extraUnixDirs,
    ...pathDirs
  ].filter((root): root is string => Boolean(root))

  for (const root of roots) {
    const candidate = join(root, name)
    if (existsSync(candidate)) return candidate
  }
  return null
}

export async function startCloudflaredQuickTunnel(localUrl: string): Promise<CloudflaredTunnelHandle> {
  const binary = cloudflaredBinary()
  if (!binary) throw new Error('未找到 cloudflared，无法发布临时公网门户')
  const proc = spawn(binary, ['tunnel', '--url', localUrl, '--no-autoupdate'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  const found = await new Promise<string | undefined>((resolve) => {
    let settled = false
    const finish = (value: string | undefined): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      proc.stdout?.off('data', onData)
      proc.stderr?.off('data', onData)
      proc.off('exit', onExit)
      proc.off('error', onError)
      resolve(value)
    }
    const timer = setTimeout(() => finish(undefined), TUNNEL_START_TIMEOUT_MS)
    const onData = (chunk: Buffer): void => {
      const match = QUICK_TUNNEL_URL_RE.exec(chunk.toString('utf-8'))
      if (match) finish(match[0])
    }
    const onExit = (): void => finish(undefined)
    const onError = (): void => finish(undefined)
    proc.stdout?.on('data', onData)
    proc.stderr?.on('data', onData)
    proc.on('exit', onExit)
    proc.on('error', onError)
  })
  if (!found) {
    try {
      proc.kill()
    } catch {
      /* ignore */
    }
    throw new Error('cloudflared 隧道启动超时或失败')
  }
  return { publicUrl: found, proc }
}
