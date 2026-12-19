import { spawn } from 'node:child_process'
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, mkdtempSync, openSync, readSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectBitmap, maxMediaBytes, validMediaTarget, type MediaImage, type MediaTarget } from '../../im-core/media-proxy.ts'

/** Safely downloads one DingTalk chat media resource via DWS into an isolated 0700 temp directory. */
export async function downloadDwsMedia(cli: string, target: MediaTarget, signal: AbortSignal): Promise<MediaImage | undefined> {
  if (signal.aborted || !validMediaTarget(target)) return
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
    // Never follow CLI-provided paths, symlinks or sibling files. Check the
    // opened descriptor, cap the read, and discard the temporary URL on stdout.
    const fd = openSync(join(dir, 'media.bin'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = fstatSync(fd)
      if (!info.isFile() || info.nlink !== 1 || info.size < 12 || info.size > maxMediaBytes) return
      fchmodSync(fd, 0o600)
      const body = Buffer.alloc(info.size)
      if (readSync(fd, body) !== info.size || fstatSync(fd).size !== info.size) return
      const type = detectBitmap(body)
      if (type) return { type, body }
    } finally { closeSync(fd) }
  } catch {
    return
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
