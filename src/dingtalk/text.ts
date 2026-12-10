const label = /^(?:(?:\[ *(?:AI[ \t]*拟稿|AI[ \t]+draft|Superagent[ \t]+draft) *\]|【 *(?:AI[ \t]*拟稿|AI[ \t]+draft|Superagent[ \t]+draft) *】)(?=[ \t:\n：]|$)|(?:AI[ \t]*拟稿|AI[ \t]+draft|Superagent[ \t]+draft)(?=[ \t]*[:：\n]|[ \t]*$))[ \t]*(?:[:：][ \t]*)?/iu

/** Strip explicit internal headings only at the beginning of a prospective reply. */
export function normalizeOutbound(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n')
  let result = normalized.trimStart()
  const match = label.exec(result)
  if (!match) return normalized
  for (let next: RegExpExecArray | null = match; next; next = label.exec(result)) {
    result = result.slice(next[0].length).trimStart()
  }
  return result
}
