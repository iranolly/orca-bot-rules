import {
  MAX_BODY_CHARS,
  MAX_TITLE_CHARS,
  charLength,
  containsMarkerLikeText
} from '../core/block'
import type {
  Bot,
  ResultKind,
  Row,
  RowContext,
  RowStatus,
  Rule,
  Warning
} from './types'

export const RULE_TITLE_MAX = MAX_TITLE_CHARS
export const RULE_BODY_MAX = MAX_BODY_CHARS

let ruleIdCounter = 0

export function cloneRules(rules: readonly Rule[]): Rule[] {
  return rules.map((rule) => ({ id: rule.id, title: rule.title, body: rule.body }))
}

export function cloneBots(bots: readonly Bot[]): Bot[] {
  return bots.map((bot) => {
    const copy: Bot = { id: bot.id, name: bot.name }
    if (bot.disabledReason !== undefined) copy.disabledReason = bot.disabledReason
    return copy
  })
}

export function sameRules(a: readonly Rule[], b: readonly Rule[]): boolean {
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]
    const right = b[index]
    if (left.id !== right.id || left.title !== right.title || left.body !== right.body) {
      return false
    }
  }
  return true
}

export function createRuleId(existing: readonly Rule[]): string {
  const taken = new Set(existing.map((rule) => rule.id))
  let candidate = ''
  do {
    ruleIdCounter += 1
    candidate = `rule-${Date.now().toString(36)}-${ruleIdCounter.toString(36)}`
  } while (taken.has(candidate))
  return candidate
}

export function validateRule(rule: Rule): { title?: string; body?: string } {
  const errors: { title?: string; body?: string } = {}
  if (rule.title.trim().length === 0) {
    errors.title = '请填写规则标题'
  } else if (containsMarkerLikeText(rule.title)) {
    errors.title = '标题不能包含插件标记文字（orca-bot-rules）'
  } else if (charLength(rule.title) > RULE_TITLE_MAX) {
    errors.title = `标题最多 ${RULE_TITLE_MAX} 字（当前 ${charLength(rule.title)} 字）`
  }

  if (rule.body.trim().length === 0) {
    errors.body = '请填写规则正文'
  } else if (containsMarkerLikeText(rule.body)) {
    errors.body = '正文不能包含插件标记文字（orca-bot-rules）'
  } else if (charLength(rule.body) > RULE_BODY_MAX) {
    errors.body = `正文最多 ${RULE_BODY_MAX} 字（当前 ${charLength(rule.body)} 字）`
  }
  return errors
}

export function firstRuleError(
  rules: readonly Rule[]
): { index: number; ruleId: string; message: string } | null {
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index]
    const errors = validateRule(rule)
    const message = errors.title ?? errors.body
    if (message) return { index, ruleId: rule.id, message }
  }
  return null
}

export function orderRules(rules: readonly Rule[], order: readonly string[]): Rule[] {
  const byId = new Map(rules.map((rule) => [rule.id, rule]))
  const result: Rule[] = []
  const seen = new Set<string>()
  for (const id of order) {
    const rule = byId.get(id)
    if (rule && !seen.has(id)) {
      result.push(rule)
      seen.add(id)
    }
  }
  for (const rule of rules) {
    if (!seen.has(rule.id)) result.push(rule)
  }
  return result
}

export function reconcileOrder(order: readonly string[], rules: readonly Rule[]): string[] {
  return orderRules(rules, order).map((rule) => rule.id)
}

export function sortByOrder(ids: readonly string[], order: readonly string[]): string[] {
  const positions = new Map(order.map((id, index) => [id, index]))
  const unique = new Set(ids)
  return [...unique]
    .filter((id) => positions.has(id))
    .sort((left, right) => (positions.get(left) ?? 0) - (positions.get(right) ?? 0))
}

export function selectedBotsInOrder(selected: readonly string[], bots: readonly Bot[]): string[] {
  const selectedSet = new Set(selected)
  return bots
    .filter((bot) => !bot.disabledReason && selectedSet.has(bot.id))
    .map((bot) => bot.id)
}

export function selectedRulesInOrder(
  selected: readonly string[],
  rules: readonly Rule[],
  order: readonly string[]
): string[] {
  const valid = new Set(rules.map((rule) => rule.id))
  return sortByOrder(selected, order).filter((id) => valid.has(id))
}

export function hasBlockingWarning(warnings: readonly Warning[]): boolean {
  return warnings.some((warning) => warning.blocking)
}

export function nonBlockingWarnings(warnings: readonly Warning[]): Warning[] {
  return warnings.filter((warning) => !warning.blocking)
}

export function countPreviewWrites(rows: readonly Row[]): number {
  return rows.filter((row) => row.status === 'add' || row.status === 'replace').length
}

export function statusLabel(status: RowStatus, context: RowContext): string {
  switch (status) {
    case 'add':
      return '新增'
    case 'replace':
      return '替换'
    case 'same':
      return '已是最新'
    case 'skip':
      return context === 'preview' ? '跳过' : '已跳过'
    case 'failed':
      return '失败'
    case 'added':
      return '已新增'
    case 'replaced':
      return '已替换'
    case 'restored':
      return '已恢复'
    default:
      return status
  }
}

export function statusTone(
  status: RowStatus
): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  switch (status) {
    case 'add':
    case 'added':
    case 'restored':
      return 'success'
    case 'replace':
    case 'replaced':
      return 'accent'
    case 'same':
      return 'neutral'
    case 'skip':
      return 'warning'
    case 'failed':
      return 'danger'
    default:
      return 'neutral'
  }
}

export function summarizeResult(rows: readonly Row[], kind: ResultKind): string {
  let added = 0
  let replaced = 0
  let same = 0
  let skip = 0
  let failed = 0
  let restored = 0
  for (const row of rows) {
    switch (row.status) {
      case 'add':
      case 'added':
        added += 1
        break
      case 'replace':
      case 'replaced':
        replaced += 1
        break
      case 'same':
        same += 1
        break
      case 'skip':
        skip += 1
        break
      case 'failed':
        failed += 1
        break
      case 'restored':
        restored += 1
        break
    }
  }
  if (kind === 'undo') {
    return `合计 ${rows.length} 个 bot：已恢复 ${restored} · 已跳过 ${skip} · 失败 ${failed}`
  }
  return `合计 ${rows.length} 个 bot：已新增 ${added} · 已替换 ${replaced} · 已是最新 ${same} · 已跳过 ${skip} · 失败 ${failed}`
}

export function normalizeError(error: unknown): string {
  let message = ''
  let code = ''
  if (error instanceof Error) {
    message = error.message
    code = typeof (error as { code?: unknown }).code === 'string' ? String((error as { code?: unknown }).code) : ''
  } else if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>
    if (typeof record.message === 'string') message = record.message
    if (typeof record.code === 'string') code = record.code
  } else if (typeof error === 'string') {
    message = error
  }
  const trimmed = message.trim()
  if (trimmed && /[\u3400-\u9fff]/.test(trimmed)) return trimmed
  switch (code) {
    case 'unknown_method':
      return '后台功能尚未就绪，请稍后重试或更新插件。'
    case 'unavailable':
      return '后台程序暂时无法连接，请稍后重试。'
    case 'timeout':
      return '后台处理超时，请稍后重试。'
    case 'not_permitted':
    case 'capability_denied':
      return '插件缺少所需权限，请在 Orca 插件设置中检查授权。'
    case 'invalid_params':
    case 'invalid_request':
      return '提交的内容格式不正确，请刷新面板后重试。'
    case 'rate_limited':
      return '操作太快了，请稍等片刻再试。'
    default:
      return '操作失败，请稍后重试。'
  }
}
