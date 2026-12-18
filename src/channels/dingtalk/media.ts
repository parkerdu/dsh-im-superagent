import { spawn } from 'node:child_process'
import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectBitmap, maxMediaBytes, type MediaImage, type MediaTarget } from '../../im-core/media-proxy.ts'

/** Safely downloads one DingTalk chat media resource via DWS into an isolated 0700 temp directory. */
export async function downloadDwsMedia(cli: string, target: MediaTarget, signal: AbortSignal): Promise<MediaImage | undefined> {
  if (signal.aborted) return
  const dir = mkdtempSync(join(tmpdir(), 'dsh-im-media-'))
  try {
    chmodSync(dir, 0o700)
    const args = [
      '--profile', target.profile, 'chat', 'message', 'download-media',
      '--type', 'mediaId', '--resource-id', target.resourceId,
      '--message-id', target.messageId, '--open-conversation-id', target.conversation,
      '--output', './media.bin', '-f', 'json',
    ]
    const exit = await new Promise<number | null>(resolve => {
      const child = spawn(cli, args, { cwd: dir, stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true })
      let force: ReturnType<typeof setTimeout> | undefined
      const stop = () => {
        child.kill('SIGTERM')
        force = setTimeout(() => child.kill('SIGKILL'), 1500)
        force.unref()
      }
      child.on('error', () => { clearTimeout(force); signal.removeEventListener('abort', stop); resolve(null) })
      child.once('close', code => { clearTimeout(force); signal.removeEventListener('abort', stop); resolve(code) })
      signal.addEventListener('abort', stop, { once: true })
    })
    if (exit !== 0 || signal.aborted) return
    const candidates = ['media.bin', ...readdirSync(dir).filter(name => name !== 'media.bin')]
    for (const name of candidates) {
      if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') continue
      const full = join(dir, name)
      let info
      try { info = lstatSync(full) } catch { continue }
      if (!info.isFile() || info.isSymbolicLink() || info.size < 12 || info.size > maxMediaBytes) continue
      const body = readFileSync(full)
      const type = detectBitmap(body)
      if (type) return { type, body }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
