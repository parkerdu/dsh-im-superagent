import type { RuleInput } from './rules-store.ts'
export interface CorrectionRequest {
  scope: string; draftId: string; feedback: string; baseRevision?: number
  category?: RuleInput['category']; privateNames?: string[]
}
export type CorrectionRoute = 'case_only' | 'rule' | 'knowledge'
export function classify(feedback: string): CorrectionRoute {
  if (/以后|必须|每次|不要说|统一|一律|规矩|先查|今后|禁止|always|never|every time/i.test(feedback)) return 'rule'
  if (/排查|阈值|日志|经验|灰度|限流|流程|知识|背景|troubleshoot/i.test(feedback)) return 'knowledge'
  return 'case_only'
}

export function abstract(req: CorrectionRequest) {
  let text = req.feedback
  for (const name of req.privateNames ?? []) if (name) text = text.replaceAll(name, '对方')
  return text.replace(/https?:\/\/\S+|[\w.+-]+@[\w.-]+|@[\w\p{Script=Han}]+|\+?\d[\d -]{5,}\d/gu, '[已隐去]')
    .replace(/(?:回复|联系|告诉|通知|发给|询问|致电|称呼|给)([\p{Script=Han}]{2,4}|[A-Za-z]+)(?=时|的|，|。|\s|$)/gu,
      (phrase, name: string) => phrase.replace(name, '对方'))
    .replace(/(?:[A-Za-z0-9_-]{16,}|[\p{Script=Han}][总董经理]{1,2}(?=[，。\s]))/gu, '[已隐去]')
}
