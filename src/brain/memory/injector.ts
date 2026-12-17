import type { Workspace } from './snapshots.ts'
export function redactPaths(text: string) {
  const paths = /https?:\/\/[^\s<>"']+|(?:file:\/\/|\b[A-Za-z]:[\\/]|~\/|\/(?:Users|home|private|tmp|var|opt|etc|root|Volumes|Applications|Library|mnt|usr|srv|data|workspace)\/|(?<![\w/:])\/(?=[^/\s]+\/))(?:(?![ \t]https?:\/\/)[^\r\n<>"'`，。；！？\]\)])*/gi
  return text.replace(paths, value => /^https?:/i.test(value) ? value : '[path]')
}
export const escapeXml = (text: string) => redactPaths(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
export function inject(layers: readonly Workspace[], skills: string, kind?: 'group' | 'dm') {
  const rules = layers.flatMap(layer => layer.rules.filter(rule => rule.enabled &&
    (!kind || rule.category === (kind === 'group' ? 'group' : 'dm-reply'))))
  const join = (values: (string | undefined)[]) => redactPaths(values.filter(Boolean).join('\n'))
  const activeRules = join(rules.map(rule => rule.text))
  const groupPrompt = kind === 'dm' ? '' : join(layers.map(layer => layer.notes['group-prompt.md']))
  const index = join(layers.map(layer => layer.notes['MEMORY.md']))
  const notes = join(layers.flatMap(layer => Object.entries(layer.notes)
    .filter(([name]) => !['MEMORY.md','group-prompt.md'].includes(name)).map(([, text]) => text)))
  const xml = [['active-rules',activeRules],['group-prompt',groupPrompt],['memory-index',index],['scoped-notes',notes]]
    .map(([tag, text]) => '<' + tag + '>' + escapeXml(text!) + '</' + tag + '>').concat(skills).join('\n')
  return { activeRules, groupPrompt, index, notes, availableSkills: skills, xml, approxTokens: Math.ceil(xml.length / 2.6) }
}
