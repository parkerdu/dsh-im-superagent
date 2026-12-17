import { useId, useRef, useState } from 'react'
import { setDingTalkPanelProof } from '../api.ts'
import { Button, Input, Modal } from '../controls.tsx'
import { usePanel } from '../provider.tsx'

export function UnlockPanel({ close }: { close: () => void }) {
  const { t, call, notify } = usePanel()
  const [unlocking, setBusy] = useState(false)
  const busy = useRef(false)
  const [error, setError] = useState(false)
  const [secret, setSecret] = useState('')
  const inputId = useId()
  const formId = useId()
  const cancel = () => { if (!busy.current) close() }
  const unlock = async () => {
    if (busy.current) return
    busy.current = true
    setBusy(true)
    setError(false)
    try {
      const { proof } = await call('POST dingtalk/panel/unlock', { body: { secret: secret.trim() } })
      setDingTalkPanelProof(proof)
      close()
      notify(t('ding.approvalReady'))
    } catch { setError(true) }
    finally { busy.current = false; setBusy(false) }
  }
  return <Modal open className="ding-modal" title={t('ding.unlock')} closeLabel={t('close')} initialFocusId={inputId} onClose={cancel} footer={<>
    <Button onClick={cancel} disabled={unlocking}>{t('cancel')}</Button>
    <Button form={formId} type="submit" variant="primary" disabled={unlocking || !secret.trim()}>{t('ding.unlock')}</Button>
  </>}>
    <form id={formId} className="ding-entry" onSubmit={event => { event.preventDefault(); void unlock() }}>
      <label htmlFor={inputId}>{t('ding.approvalSecret')}</label>
      <Input id={inputId} type="password" autoFocus autoComplete="off" value={secret} maxLength={128}
        onChange={event => setSecret(event.target.value)} />
      {error && <p className="dt-error" role="alert">{t('ding.error.approvalSecret')}</p>}
    </form>
  </Modal>
}
