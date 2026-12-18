import { useEffect, useState } from 'react'
import type { Conversation } from '../../../im-core/types.ts'
import { usePoll } from '../../api.ts'
import { ImAvatar } from '../../ding-avatar.tsx'
import { Glyph, type GlyphName } from '../../im/glyph.tsx'
import { Skills } from '../../im/skills.tsx'
import { useAction, usePanel } from '../../provider.tsx'
import { settingsRoute } from '../../route.ts'
import type { Policy } from './policy.ts'

const scope = 'dingtalk:default'
const persona = {
  'style.md': { label: '总体风格', hint: '控制称呼习惯、回复长度、语气风格与表达边界' },
  'people.md': { label: '称呼规范与联系人', hint: '记录重要联系人的称谓、关系与沟通偏好' },
  'group-prompt.md': { label: '群聊约束', hint: '定义群内 @我 时的回复口径与谨慎策略' },
} as const

type SectionKey = 'general' | 'safety' | 'persona' | 'skills' | 'appearance' | 'about'
const SECTIONS: readonly { key: SectionKey; label: string; icon: GlyphName }[] = [
  { key: 'general', label: '常规与协作', icon: 'gear' },
  { key: 'safety', label: '安全与门禁', icon: 'shield' },
  { key: 'persona', label: '人设与指令', icon: 'persona' },
  { key: 'skills', label: '技能与 SKILL.md', icon: 'spark' },
  { key: 'appearance', label: '外观与布局', icon: 'layout' },
  { key: 'about', label: '连接与关于', icon: 'info' },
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

function PersonaPane() {
  const { im, notify } = usePanel()
  const poll = usePoll(() => im('GET memory/notes', { query: { scope } }), [im])
  const [edit, setEdit] = useState<{ file: string; value: string; revision: number }>()
  const save = useAction(async () => {
    if (!edit) return
    await im('PUT memory/notes/:id', { id: edit.file, body: { scope, baseRevision: edit.revision, content: edit.value } })
    await poll.reload()
    setEdit(undefined)
    notify('已保存到账号记忆')
  })
  return <div className="dt-mac-stack">
    <p className="dt-mac-subhead">账号笔记同步</p>
    <p className="dt-mac-hint">修改后立即与统一记忆中心同步，供拟稿与审稿实时引用。每次可保存单个文件。</p>
    {poll.error && <p className="dt-error" role="alert">读取人设失败</p>}
    {(Object.keys(persona) as (keyof typeof persona)[]).map(file => {
      const data = poll.data
      const meta = persona[file]
      return data && <div className="dt-mac-field" key={file}>
        <label htmlFor={`dt-persona-${file}`}>
          <strong>{meta.label}</strong>
          <span className="dt-mac-file-pill">{file}</span>
        </label>
        <p className="dt-mac-field-hint">{meta.hint}</p>
        <textarea id={`dt-persona-${file}`} className="dt-mac-textarea" rows={4}
          value={edit?.file === file ? edit.value : data.notes[file] ?? ''}
          disabled={save.busy || (!!edit && edit.file !== file)}
          onChange={event => setEdit({ file, value: event.target.value, revision: edit?.revision ?? data.revision })} />
      </div>
    })}
    <div className="dt-mac-btn-row">
      <button type="button" className="dt-mac-btn primary" disabled={!edit || save.busy} onClick={save.run}>保存人设</button>
      {edit && <button type="button" className="dt-mac-btn" disabled={save.busy} onClick={() => setEdit(undefined)}>放弃修改</button>}
    </div>
  </div>
}

function GeneralPane({ policy, items }: { policy: Policy; items: Conversation[] }) {
  const { settings, mode, busy } = policy
  const name = (id: string) => items.find(c => c.id === id)?.title ?? id
  return <div className="dt-mac-stack">
    <p className="dt-mac-subhead">协作模式</p>
    <div className="dt-mac-mode-group" role="group" aria-label="协作与演练安全模式">
      <button type="button" aria-label="正常协作" className={'dt-mac-mode-card' + (mode === 'normal' ? ' active' : '')}
        disabled={busy || mode === 'normal'} onClick={() => policy.setMode('normal')}>
        <span className="dt-mac-radio" aria-hidden="true" />
        <span><strong>正常协作</strong><small>经双门禁审核后可发送拟稿或人工回复</small></span>
      </button>
      <button type="button" aria-label="安全演练（禁外发）" className={'dt-mac-mode-card warn' + (mode === 'drill' ? ' active' : '')}
        disabled={busy || mode === 'drill'} onClick={() => policy.setMode('drill')}>
        <span className="dt-mac-radio" aria-hidden="true" />
        <span><strong>安全演练（禁外发）</strong><small>收回全部自动放行并锁定所有外发动作</small></span>
      </button>
    </div>
    {settings && <>
      <hr className="dt-mac-divider" />
      <p className="dt-mac-subhead">消息过滤设置</p>
      <MacCheck checked={settings.filterEnterpriseBots} disabled={busy} label="自动屏蔽企业/群机器人"
        description="开启后，来自企业自建机器人或群机器人的消息仅归档展示，不进入待审拟稿队列。"
        onToggle={() => policy.filter({ filterEnterpriseBots: !settings.filterEnterpriseBots })} />
      <MacCheck checked={settings.filterServiceAccounts} disabled={busy} label="自动屏蔽系统服务号"
        description="开启后，工作通知、安全提醒等系统服务号不触发自动拟稿或记忆抽取。"
        onToggle={() => policy.filter({ filterServiceAccounts: !settings.filterServiceAccounts })} />
      <hr className="dt-mac-divider" />
      <p className="dt-mac-subhead">白名单一键放行 ({settings.releases.length})</p>
      {!settings.releases.length
        ? <p className="dt-mac-hint">暂无自动放行会话。可在会话顶部工具栏按会话单独开启，仅对开启后的新稿生效。</p>
        : <div className="dt-mac-list">
            {settings.releases.map(item => <div className="dt-mac-list-row" key={item.id}>
              <span>{name(item.id)}</span>
              <button type="button" className="dt-mac-btn danger" disabled={busy} onClick={() => policy.release(item.id, false)}>收回</button>
            </div>)}
          </div>}
      {!!settings.releases.length && <div className="dt-mac-btn-row">
        <button type="button" className="dt-mac-btn danger" onClick={policy.stop}>全部急停</button>
      </div>}
    </>}
  </div>
}

function SafetyPane({ policy, items }: { policy: Policy; items: Conversation[] }) {
  const { settings, busy } = policy
  const name = (id: string) => items.find(c => c.id === id)?.title ?? id
  return <div className="dt-mac-stack">
    <p className="dt-mac-subhead">外发安全门禁</p>
    <div className="dt-mac-guard-list">
      <div className="dt-mac-guard-row"><span className="dt-mac-badge ok">已启用</span><div><strong>同源宿主会话 & 30 秒单次授权</strong><small>所有外发请求须来自本机回环同源面板，且单次 Grant 不可篡改、不可重放。</small></div></div>
      <div className="dt-mac-guard-row"><span className="dt-mac-badge ok">已启用</span><div><strong>409 双门禁与规矩审稿</strong><small>发送前强制校验工作规矩、URL 溯源白名单并拦截内联图片，违规立即拦截待复核。</small></div></div>
      <div className="dt-mac-guard-row"><span className="dt-mac-badge ok">已启用</span><div><strong>安全演练与急停保护</strong><small>演练模式硬禁止一切外发；急停按钮随时一键收回全部自动放行权限。</small></div></div>
    </div>
    <hr className="dt-mac-divider" />
    <p className="dt-mac-subhead">已屏蔽会话 ({settings?.blocked.length ?? 0})</p>
    {!settings?.blocked.length
      ? <p className="dt-mac-hint">当前没有手动或自动屏蔽的会话。</p>
      : <div className="dt-mac-list">
          {settings.blocked.map(item => <div className="dt-mac-list-row" key={item.id}>
            <span>{name(item.id)}</span>
            <button type="button" className="dt-mac-btn" disabled={busy} onClick={() => policy.block(item.id, false)}>恢复</button>
          </div>)}
        </div>}
  </div>
}

function AppearancePane({ collapsed, onToggleCollapsed, onResetLayout, onOpenMemory }: {
  collapsed?: boolean; onToggleCollapsed?: () => void; onResetLayout?: () => void; onOpenMemory: () => void
}) {
  return <div className="dt-mac-stack">
    <p className="dt-mac-subhead">工作台布局</p>
    {onToggleCollapsed && <MacCheck checked={!collapsed} label="显示左侧消息分组栏"
      description="取消勾选后将收起左侧分组导航，为消息列表与聊天窗口留出更宽敞的阅读空间。"
      onToggle={onToggleCollapsed} />}
    <hr className="dt-mac-divider" />
    <p className="dt-mac-subhead">分栏比例与快捷入口</p>
    <p className="dt-mac-hint">拖拽工作台任意分割线可微调各栏宽度或输入框高度，双击分割线即可恢复默认比例。</p>
    <div className="dt-mac-btn-row">
      {onResetLayout && <button type="button" className="dt-mac-btn" onClick={onResetLayout}>恢复默认分栏比例</button>}
      <button type="button" className="dt-mac-btn" onClick={onOpenMemory}>前往统一记忆中心 →</button>
    </div>
  </div>
}

function AboutPane({ policy, onRefreshStatus, onOpenMemory, onOpenDeployment }: {
  policy: Policy; onRefreshStatus?: () => void; onOpenMemory: () => void; onOpenDeployment: () => void
}) {
  const { channel, status, profile } = policy
  const { t } = usePanel()
  return <div className="dt-mac-stack">
    <p className="dt-mac-subhead">DWS 账号与连接状态</p>
    <div className="dt-mac-kv-list">
      <div className="dt-mac-kv"><span>当前账号</span><strong>{channel?.account?.name ?? '未登录'}{channel?.account?.org ? ` · ${channel.account.org}` : ''}</strong></div>
      <div className="dt-mac-kv"><span>Profile 标识</span><code>{profile ?? '暂无账号'}</code></div>
      <div className="dt-mac-kv"><span>实时监听</span><strong>{channel ? t(`ding.connection.${channel.connectionState}`) : '状态未知'}</strong></div>
      <div className="dt-mac-kv"><span>Superagent 大脑</span><strong>{status?.brain.ready ? '已就绪' : '未就绪'}</strong></div>
    </div>
    <hr className="dt-mac-divider" />
    <p className="dt-mac-subhead">管理入口</p>
    <div className="dt-mac-btn-row">
      {onRefreshStatus && <button type="button" className="dt-mac-btn" onClick={onRefreshStatus}>{t('ding.refreshStatus')}</button>}
      <button type="button" className="dt-mac-btn" onClick={onOpenDeployment}>{t('ding.settings')}</button>
      <button type="button" className="dt-mac-btn primary" onClick={onOpenMemory}>前往统一记忆中心 →</button>
    </div>
  </div>
}

export function WorkbenchSettingsDrawer({ close, policy, items, collapsed, onToggleCollapsed, onResetLayout, onRefreshStatus }: {
  close: () => void; policy: Policy; items: Conversation[]
  collapsed?: boolean; onToggleCollapsed?: () => void; onResetLayout?: () => void; onRefreshStatus?: () => void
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
  const openDeployment = () => { close(); navigate(settingsRoute('deployment')) }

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
          {section === 'general' && <GeneralPane policy={policy} items={items} />}
          {section === 'safety' && <SafetyPane policy={policy} items={items} />}
          {section === 'persona' && <PersonaPane key={policy.profile} />}
          {section === 'skills' && <Skills />}
          {section === 'appearance' && <AppearancePane collapsed={collapsed} onToggleCollapsed={onToggleCollapsed}
            onResetLayout={onResetLayout} onOpenMemory={openMemory} />}
          {section === 'about' && <AboutPane policy={policy} onRefreshStatus={onRefreshStatus}
            onOpenMemory={openMemory} onOpenDeployment={openDeployment} />}
        </div>
      </section>
    </div>
  </div>
}
