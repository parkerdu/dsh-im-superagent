import { useEffect, useRef, useState } from 'react'

const sizes = {
  groups: [110, 148, 240], list: [210, 272, 420], right: [280, 340, 480], composer: [116, 156, 300],
} as const
type Pane = keyof typeof sizes
export function usePanes() {
  const [values, set] = useState({ groups: 148, list: 272, right: 340, composer: 156 })
  const resize = (pane: Pane, size: number) => {
    const [min, , max] = sizes[pane]
    set(current => ({ ...current, [pane]: Math.min(max, Math.max(min, Math.round(size))) }))
  }
  const handle = (pane: Pane) => <Divider pane={pane} value={values[pane]} resize={resize} />
  return { ...values, resize, handle }
}
export type Panes = ReturnType<typeof usePanes>

function Divider({ pane, value, resize }: { pane: Pane; value: number; resize: Panes['resize'] }) {
  const [min, initial, max] = sizes[pane]
  const vertical = pane !== 'composer'
  const sign = pane === 'right' || !vertical ? -1 : 1
  const stop = useRef<() => void>()
  useEffect(() => () => stop.current?.(), [])
  const reset = () => resize(pane, initial)
  return <div className={vertical ? 'im-resizer-v' : 'im-resizer-h'} role="separator" tabIndex={0}
    aria-orientation={vertical ? 'vertical' : 'horizontal'} aria-valuemin={min} aria-valuemax={max} aria-valuenow={value}
    aria-label={{ groups: '分组栏宽度', list: '会话列表宽度', right: '侧栏宽度', composer: '输入区高度' }[pane]}
    data-resizer={pane} title="拖拽调整大小，双击恢复默认" onDoubleClick={reset}
    onKeyDown={event => {
      const delta: Record<string, number> = vertical ? { ArrowLeft: -8, ArrowRight: 8 } : { ArrowUp: -8, ArrowDown: 8 }
      const step = delta[event.key]
      if (event.key === 'Home') reset()
      else if (step) resize(pane, value + sign * step)
      else return
      event.preventDefault()
    }}
    onMouseDown={event => {
      if (event.button !== 0) return
      event.preventDefault()
      stop.current?.()
      const handle = event.currentTarget
      const axis = vertical ? 'clientX' : 'clientY'
      const start = event[axis]
      const move = (e: MouseEvent) => resize(pane, value + sign * (e[axis] - start))
      const end = () => {
        handle.classList.remove('dragging')
        document.removeEventListener('mousemove', move)
        document.removeEventListener('mouseup', end)
        window.removeEventListener('blur', end)
        stop.current = undefined
      }
      handle.classList.add('dragging')
      document.addEventListener('mousemove', move)
      document.addEventListener('mouseup', end)
      window.addEventListener('blur', end)
      stop.current = end
    }} />
}
