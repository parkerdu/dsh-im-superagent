import { useEffect, useState } from 'react'
import type { Conversation } from '../../../im-core/types.ts'
import { usePoll } from '../../api.ts'
import { ImAvatar } from '../../ding-avatar.tsx'
import { Glyph, type GlyphName } from '../../im/glyph.tsx'
import { Skills } from '../../im/skills.tsx'
import { usePanel } from '../../provider.tsx'
import type { Policy } from './policy.ts'

const scope = 'dingtalk:default'

type SectionKey = 'general' | 'safety' | 'skills' | 'memory'
const SECTIONS: readonly { key: SectionKey; label: string; icon: GlyphName }[] = [
  { key: 'general', label: '常规与协作', icon: 'gear' },
  { key: 'safety', label: '安全与门禁', icon: 'shield' },
  { key: 'skills', label: '本地技能', icon: 'spark' },
  { key: 'memory', label: '灵魂与记忆', icon: 'persona' },
]

function MacCheck({ checked, disabled, label, description, onToggle }: {
  checked: boolean; disabled?: boolean; label: string; description?: string; onToggle: () => void
}) {
  return <div className="dt-mac-check-item">
    <button type="button" className={'dt-mac-check-row' + (checked ? ' checked' : '')}
      role="checkbox" aria-checked={checked} aria-label={label} disabled={disabled} onClick={onToggle}>
      <span className="dt-mac-checkbox" aria-hidden="true">{checked && <Glyph name="check" size={11} />}</span>
      <span className="dt-mac-check-label">{label}</span>
    </button>
    {description && <p className="dt-mac-check-desc">{description}</p>}
  </div>
}

function GeneralPane({ policy }: { policy: Policy }) {
  const { settings, mode, busy } = policy
  return <div className="dt-mac-stack">
    <p className="dt-mac-subhead">协作模式</p>
    <div className="dt-mac-mode-group" role="group" aria-label="协作与演练安全模式">
      <button type="button" aria-label="正常协作" className={'dt-mac-mode-card' + (mode === 'normal' ? ' active' : '')}
        disabled={busy || mode === 'normal'} onClick={() => policy.setMode('normal')}>
        <span className="dt-mac-radio" aria-hidden="true" />
        <span><strong>正常协作</strong><small>经审核确认后可发送拟稿或回复</small></span>
      </button>
      <button type="button" aria-label="安全演练（禁外发）" className={'dt-mac-mode-card warn' + (mode === 'drill' ? ' active' : '')}
        disabled={busy || mode === 'drill'} onClick={() => policy.setMode('drill')}>
        <span className="dt-mac-radio" aria-hidden="true" />
        <span><strong>安全演练（禁外发）</strong><small>收回自动放行并锁定全部外发</small></span>
      </button>
    </div>
    {settings && <>
      <hr className="dt-mac-divider" />
      <p className="dt-mac-subhead">自动过滤</p>
      <MacCheck checked={settings.filterEnterpriseBots} disabled={busy} label="自动屏蔽企业/群机器人"
        description="来自企业自建机器人或群机器人的消息仅归档展示，不进入待审拟稿队列。"
        onToggle={() => policy.filter({ filterEnterpriseBots: !settings.filterEnterpriseBots })} />
      <MacCheck checked={settings.filterServiceAccounts} disabled={busy} label="自动屏蔽系统服务号"
        description="工作通知、安全提醒等系统服务号不触发自动拟稿或记忆抽取。"
        onToggle={() => policy.filter({ filterServiceAccounts: !settings.filterServiceAccounts })} />
    </>}
  </div>
}

function SafetyPane({ policy, items }: { policy: Policy; items: Conversation[] }) {
  const { settings, busy } = policy
  const name = (id: string) => items.find(c => c.id === id)?.title ?? id
  const releases = settings?.releases ?? []
  const blocked = settings?.blocked ?? []
  return <div className="dt-mac-stack">
    <div className="dt-mac-row-head">
      <p className="dt-mac-subhead">一键放行白名单（{releases.length}）</p>
      {!!releases.length && <button type="button" className="dt-mac-btn danger" disabled={busy} onClick={policy.stop}>全部急停</button>}
    </div>
    {!releases.length
      ? <p className="dt-mac-hint">暂无自动放行会话。可在会话顶部工具栏按会话单独开启，仅对开启后的新稿生效。</p>
      : <div className="dt-mac-list">
          {releases.map(item => <div className="dt-mac-list-row" key={item.id}>
            <span className="dt-mac-list-name">{name(item.id)}</span>
            <button type="button" className="dt-mac-btn danger" disabled={busy} onClick={() => policy.release(item.id, false)}>收回</button>
          </div>)}
        </div>}
    <hr className="dt-mac-divider" />
    <p className="dt-mac-subhead">已屏蔽会话（{blocked.length}）</p>
    {!blocked.length
      ? <p className="dt-mac-hint">当前没有已屏蔽的会话。</p>
      : <div className="dt-mac-list">
          {blocked.map(item => <div className="dt-mac-list-row" key={item.id}>
            <span className="dt-mac-list-name">{name(item.id)}</span>
            <button type="button" className="dt-mac-btn" disabled={busy} onClick={() => policy.block(item.id, false)}>恢复</button>
          </div>)}
        </div>}
  </div>
}

function MemoryPane({ onOpenMemory }: { onOpenMemory: () => void }) {
  const { im } = usePanel()
  const summary = usePoll(async () => {
    const [rules, notes] = await Promise.all([
      im('GET memory/rules', { query: { scope } }),
      im('GET memory/notes', { query: { scope } }),
    ])
    return {
      enabledRules: rules.rules.filter(r => r.enabled).length,
      totalRules: rules.rules.length,
      filledNotes: Object.values(notes.notes).filter(v => v.trim().length > 0).length,
      revision: notes.revision,
    }
  }, [im])
  return <div className="dt-mac-stack">
    <p className="dt-mac-subhead">统一记忆与人设治理</p>
    <p className="dt-mac-hint">
      工作规矩、称呼规范、群聊约束与背景记忆均在顶层「记忆」中心统一维护并支持版本快照回滚，拟稿与外发审稿将实时引用。
    </p>
    {summary.data && <div className="dt-mac-metrics">
      <div className="dt-mac-metric"><span>生效规矩</span><strong>{summary.data.enabledRules} / {summary.data.totalRules}</strong></div>
      <div className="dt-mac-metric"><span>人设笔记</span><strong>{summary.data.filledNotes} 份</strong></div>
      <div className="dt-mac-metric"><span>当前版本</span><strong>v{summary.data.revision}</strong></div>
    </div>}
    <div className="dt-mac-btn-row">
      <button type="button" className="dt-mac-btn" onClick={onOpenMemory}>前往记忆中心 →</button>
    </div>
  </div>
}

export function WorkbenchSettingsDrawer({ close, policy, items }: {
  close: () => void; policy: Policy; items: Conversation[]
}) {
  const [section, setSection] = useState<SectionKey>('general')
  const { navigate } = usePanel()
  const account = policy.channel?.account
  const connected = policy.channel?.connectionState === 'connected' && !policy.error
  const current = SECTIONS.find(item => item.key === section)!

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !document.querySelector('.dt-modal[aria-modal="true"]')) {
        event.preventDefault()
        event.stopPropagation()
        close()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [close])

  const openMemory = () => { close(); navigate({ page: 'memory' }) }

  return <div className="dt-mac-backdrop" onClick={close}>
    <div className="dt-mac-settings" role="dialog" aria-modal="true" aria-label="工作台设置"
      data-testid="ding-settings-drawer" onClick={event => event.stopPropagation()}>
      <aside className="dt-mac-nav">
        <div className="dt-mac-profile">
          <span className="dt-conv-av">
            <ImAvatar name={account?.name ?? ''} avatarUrl={account?.avatarUrl} size="md" />
            <span className={'im-av-dot' + (!connected ? ' warn' : '')} />
          </span>
          <div className="dt-mac-profile-copy">
            <strong>{account?.name ?? '钉钉账号'}</strong>
            <small>{policy.label}</small>
          </div>
        </div>
        <nav className="dt-mac-nav-list im-settings-tabs" aria-label="设置分类">
          {SECTIONS.map(item => <button key={item.key} type="button"
            className={'dt-mac-nav-item' + (section === item.key ? ' active' : '')}
            aria-current={section === item.key ? 'page' : undefined}
            onClick={() => setSection(item.key)}>
            <Glyph name={item.icon} size={17} />
            <span>{item.label}</span>
          </button>)}
        </nav>
      </aside>
      <section className="dt-mac-content">
        <header className="dt-mac-header">
          <h2>{current.label}</h2>
          <button type="button" className="dt-mac-close" aria-label="关闭" title="关闭 (ESC)" onClick={close}>
            <Glyph name="close" size={16} />
          </button>
        </header>
        <div className="dt-mac-body">
          {policy.error && <p className="dt-error" role="alert">工作台状态不可用，发送已锁定。</p>}
          {section === 'general' && <GeneralPane policy={policy} />}
          {section === 'safety' && <SafetyPane policy={policy} items={items} />}
          {section === 'skills' && <Skills />}
          {section === 'memory' && <MemoryPane onOpenMemory={openMemory} />}
        </div>
      </section>
    </div>
  </div>
}
