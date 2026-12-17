import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { SkillError } from '../brain/skills-registry.ts'

export type LocalPicker = (kind: 'file' | 'directory') => Promise<string | null>
export const pickLocal: LocalPicker = async kind => {
  if (process.platform !== 'darwin') throw new SkillError('picker_unavailable')
  const choose = kind === 'directory' ? 'choose folder with prompt "选择包含 SKILL.md 的目录"'
    : 'choose file with prompt "选择 SKILL.md"'
  const script = 'try\nreturn POSIX path of (' + choose + ')\non error number -128\nreturn ""\nend try'
  try {
    const { stdout } = await promisify(execFile)('/usr/bin/osascript', ['-e', script], { timeout: 120000, maxBuffer: 16384 })
    return stdout.replace(/\n$/, '') || null
  } catch { throw new SkillError('picker_unavailable') }
}
