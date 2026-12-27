import { historySchema } from '../channels/dingtalk/history.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import { isIP } from 'node:net'
import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'
import type { Machine } from '../deployment.ts'

const WORK_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search', 'web_fetch',
  'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'wait_agent', 'interrupt_agent']

/** Web providers register inherited tools per model route, visible only to the exact Agent. */
export function inheritedWorkTools(agent: Agent): string[] {
  const parent = scopeParentOf(agent)
  return WORK_TOOLS.filter(name => agent.ctx.tools.get(name, parent) ||
    ((name.startsWith('web_') || !parent) && agent.ctx.tools.get(name, agent)))
}

// The native HTTP provider follows only same-origin redirects. URL normalizes numeric IP spellings.
export function isPublicWebUrl(input: unknown): boolean {
  const url = typeof input === 'string' && URL.parse(input)
  if (!url || url.protocol !== 'https:' || url.username || url.password) return false
  const host = url.hostname.toLowerCase().replace(/\.+$/, '').replace(/^\[|\]$/g, '')
  if (isIP(host) === 6) return !/^(?:::|f[cd]|fe[89ab]|ff)/.test(host)
  if (isIP(host) === 4) {
    const [a, b] = host.split('.').map(Number) as [number, number]
    return !([0, 10, 127].includes(a) || a >= 224 || (a === 100 && b >= 64 && b <= 127)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254))
  }
  const blocked = ['localhost', 'local', 'internal', 'dingtalk.com', 'feishu.cn', 'larksuite.com', 'larkoffice.com', 'weixin.qq.com']
  return host.includes('.') && !blocked.some(domain => host === domain || host.endsWith('.' + domain))
}

const imTarget = /\b(?:dws|lark-cli|localhost|dingtalk\.com|feishu\.cn|larksuite\.com|larkoffice\.com|weixin\.qq\.com)\b|\b127\.|\[::1\]|\/orchestrator\/api\//i
const sensitive = /\b(?:SOUL\.md|MEMORY\.md|im-archive\.sqlite|orchestrator\.sqlite|approval-secret|ledger\.sqlite|credentials\.yaml|cordis\.patch\.yml)\b|\.dws\b|\.dsh\b|\bDSH_HOME\b/i

// Strip only the trusted prefix. The remaining filename still passes all sensitive-name checks.
function attachmentPath(path: string, home: string) {
  const root = resolve(home, 'attachments')
  if (!isAbsolute(path) || path.split(/[\\/]/).includes('..')) return
  const file = resolve(path)
  if (!file.startsWith(root + sep)) return
  const suffix = file.slice(root.length + 1)
  try {
    if (lstatSync(root).isDirectory() && lstatSync(file).isFile() &&
      realpathSync(file) === join(realpathSync(root), suffix)) return suffix
  } catch { /* Missing or inaccessible attachment. */ }
}

/** Native workspace-write confines writes. Reject direct IM, host data and privilege requests at tool dispatch. */
export function draftToolDenial(name: string, input: unknown, machine: Machine, directory: string): string | undefined {
  if (name === 'dws_read') return historySchema.safeParse(input).success ? undefined : 'Read-only history queries only'
  if (name === 'im_memory') return (input as { action?: string })?.action === 'update_soul' ? 'Owner only' : undefined
  if (!WORK_TOOLS.includes(name)) return 'Not a worker tool'
  const args = (input ?? {}) as { command?: string; workdir?: string; file_path?: string; path?: string; url?: string; sandbox_permissions?: string }
  if (args.sandbox_permissions && args.sandbox_permissions !== 'workspace-write') return 'Sandbox escalation denied'
  if (name === 'bash' || name === 'pwsh') {
    if (typeof args.command !== 'string') return 'Shell command required'
    const cwd = resolve(directory, args.workdir ?? '.')
    if (cwd !== directory && !cwd.startsWith(directory + sep)) return 'Use the draft workspace'
    for (const [url] of args.command.matchAll(/https?:\/\/[^\s'"\x60|;]+/gi)) {
      if (!isPublicWebUrl(url)) return 'Public HTTPS pages only'
    }
  }
  if (name === 'web_fetch' && !isPublicWebUrl(args.url)) return 'Public HTTPS pages only'
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const checked = { ...args }
  if (name === 'read_image') {
    for (const key of ['file_path', 'path'] as const) {
      const path = args[key]
      if (typeof path === 'string' && resolve(directory, path).startsWith(resolve(home) + sep)) {
        const attachment = attachmentPath(path, home)
        if (!attachment) return 'Host data is protected'
        checked[key] = attachment
      }
    }
  }
  if (typeof checked.command === 'string') {
    checked.command = checked.command.replace(/['"\\]/g, '').replaceAll(directory, (match, offset: number, source: string) => {
      const before = source[offset - 1], after = source[offset + match.length]
      return (!before || /[\s=|;&(]/.test(before)) && (!after || /[/\s|;&)]/.test(after)) ? '.' : match
    })
  }
  const text = JSON.stringify(checked, (_key, value) => value === directory ? '.' : value)
    .replaceAll('\\\\', '/').replaceAll(directory + '/', './')
  const { memoryDir, cli } = machine.dingtalk ?? {}
  if (sensitive.test(text) || text.includes(home + sep) || (memoryDir && text.includes(memoryDir)) ||
    text.includes(machine.stateDir) || /(?:^|[\s"'/])\.\.(?:\/|[\s"'])/.test(text)) return 'Host data is protected'
  if (imTarget.test(text) || (cli && text.includes(basename(cli)))) return 'Direct IM access denied'
}
