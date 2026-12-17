import { usePoll } from '../api.ts'
import { DingTalkPage } from '../dingtalk.tsx'
import { usePanel } from '../provider.tsx'
import { HOME, settingsRoute } from '../route.ts'
import { channels, type Channel } from './im-registry.ts'
import { Glyph } from './glyph.tsx'

function Feishu() {
  const { navigate, call } = usePanel()
  const { data, error } = usePoll(() => call('GET settings'), [call])
  const bot = data?.sources.find(item => item.id === 'feishu')
  return <div className="im-planned"><section className="im-planned-card">
    <h3>飞书 · 个人 IM 工作台（规划中）</h3>
    <div className="im-kv-grid">
      <div className="im-kv"><small>个人 IM</small>尚未接入</div>
      <div className="im-kv"><small>Feishu Bot · 工单来源</small>
        {error ? '无法获取配置' : !data ? '读取中…' : !bot?.installed ? '未安装' : !bot.value.enabled ? '已关闭'
          : bot.problem ? '配置待检查' : '已启用'}</div>
    </div>
    <div className="dt-draft-actions">
      <button className="dt-btn primary" onClick={() => navigate(HOME, true)}>切回钉钉</button>
      <button className="dt-btn" onClick={() => navigate({ page: 'source' })}>查看来源</button>
      <button className="dt-btn" onClick={() => navigate(settingsRoute('source', { source: 'feishu' }))}>配置飞书机器人</button>
    </div>
  </section></div>
}

export function ImWorkbench({ channel, pending }: { channel: Channel; pending: number }) {
  const { navigate } = usePanel()
  return <div className="im-app"><div className="im-stage">
    <aside data-testid="im-rail" className="im-rail" aria-label="IM 源头切换">
      <span className="im-rail-label">IM 源</span>
      {channels.map(item => <button key={item.id} data-channel={item.id} aria-label={item.name} title={item.name}
        className={'im-rail-btn' + (item.id === channel ? ' active' : '')} aria-pressed={item.id === channel}
        onClick={() => navigate({ page: 'im', query: { channel: item.id } }, true)}>
        <Glyph name={item.icon} size={item.state === 'active' ? 20 : 18} />
        {item.state === 'planned' ? <span className="im-rail-tag">规划</span>
          : pending > 0 && <span className="im-rail-badge tnum">{pending}</span>}
      </button>)}
    </aside>
    <DingTalkPage active={channel === 'dingtalk'} pending={pending} />
    {channel === 'feishu' && <Feishu />}
  </div></div>
}
