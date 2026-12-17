import type { Rule, Warning } from './types.ts'
import {
  MAX_BODY_CHARS,
  MAX_TITLE_CHARS,
  charLength,
  cleanTitle,
  containsMarkerLikeText,
} from './block.ts'

export interface RuleValidationResult {
  ok: boolean
  rules: Rule[]
  error?: string
}

export function validateRulesInput(input: unknown): RuleValidationResult {
  if (!Array.isArray(input)) {
    return { ok: false, rules: [], error: '规则原稿格式无效' }
  }
  const seen = new Set<string>()
  const rules: Rule[] = []
  for (const item of input) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, rules: [], error: '规则内容格式无效' }
    }
    const raw = item as { id?: unknown; title?: unknown; body?: unknown }
    if (typeof raw.id !== 'string' || raw.id.trim().length === 0) {
      return { ok: false, rules: [], error: '规则编号不能为空' }
    }
    if (seen.has(raw.id)) {
      return { ok: false, rules: [], error: '规则编号重复' }
    }
    seen.add(raw.id)
    if (typeof raw.title !== 'string' || typeof raw.body !== 'string') {
      return { ok: false, rules: [], error: '规则标题和正文必须是文字' }
    }
    if (raw.title.trim().length === 0) {
      return { ok: false, rules: [], error: '规则标题不能为空' }
    }
    if (raw.body.trim().length === 0) {
      return { ok: false, rules: [], error: '规则正文不能为空' }
    }
    if (charLength(raw.title) > MAX_TITLE_CHARS) {
      return { ok: false, rules: [], error: `规则标题最多 ${MAX_TITLE_CHARS} 字` }
    }
    if (charLength(raw.body) > MAX_BODY_CHARS) {
      return { ok: false, rules: [], error: `规则正文最多 ${MAX_BODY_CHARS} 字` }
    }
    if (containsMarkerLikeText(raw.title) || containsMarkerLikeText(raw.body)) {
      return { ok: false, rules: [], error: '规则标题和正文不能包含插件标记文字' }
    }
    rules.push({ id: raw.id, title: raw.title, body: raw.body })
  }
  return { ok: true, rules }
}

function bodyWithoutWhitespace(body: string): string {
  return body.replace(/\s+/gu, '')
}

function suspectedBodyKey(body: string): string {
  return body.replace(/[\p{P}\s]+/gu, '').toLowerCase()
}

interface PolarityToken {
  text: string
  sign: '+' | '-'
}

const POLARITY_TOKENS: PolarityToken[] = [
  { text: '不可以', sign: '-' },
  { text: '不允许', sign: '-' },
  { text: '不建议', sign: '-' },
  { text: '没必要', sign: '-' },
  { text: '一定要', sign: '+' },
  { text: '必须', sign: '+' },
  { text: '务必', sign: '+' },
  { text: '需要', sign: '+' },
  { text: '应当', sign: '+' },
  { text: '应该', sign: '+' },
  { text: '可以', sign: '+' },
  { text: '允许', sign: '+' },
  { text: '建议', sign: '+' },
  { text: '请勿', sign: '-' },
  { text: '禁止', sign: '-' },
  { text: '严禁', sign: '-' },
  { text: '不得', sign: '-' },
  { text: '不要', sign: '-' },
  { text: '不准', sign: '-' },
  { text: '不许', sign: '-' },
  { text: '不可', sign: '-' },
  { text: '不能', sign: '-' },
  { text: '无需', sign: '-' },
  { text: '不必', sign: '-' },
  { text: '要', sign: '+' },
  { text: '请', sign: '+' },
  { text: '勿', sign: '-' },
  { text: '别', sign: '-' },
].sort((a, b) => b.text.length - a.text.length)

function polaritySkeleton(body: string): { skeleton: string; signs: string[] } {
  const text = body.replace(/[\p{P}\s]+/gu, '').toLowerCase()
  let skeleton = ''
  const signs: string[] = []
  let index = 0
  while (index < text.length) {
    let matched: PolarityToken | null = null
    for (const token of POLARITY_TOKENS) {
      if (text.startsWith(token.text, index)) {
        matched = token
        break
      }
    }
    if (matched) {
      skeleton += '\u0001'
      signs.push(matched.sign)
      index += matched.text.length
    } else {
      skeleton += text[index]
      index += 1
    }
  }
  return { skeleton, signs }
}

interface PairFinding {
  kind: 'exact-duplicate' | 'suspected-duplicate' | 'conflict'
  message: string
}

function pairFindings(a: Rule, b: Rule): PairFinding[] {
  const titleA = cleanTitle(a.title)
  const titleB = cleanTitle(b.title)
  const label = `规则「${titleA}」与「${titleB}」`

  if (bodyWithoutWhitespace(a.body) === bodyWithoutWhitespace(b.body)) {
    return [
      {
        kind: 'exact-duplicate',
        message: `${label}正文重复（只差空白、空行或换行）`,
      },
    ]
  }

  const findings: PairFinding[] = []
  const bodyA = suspectedBodyKey(a.body)
  const bodyB = suspectedBodyKey(b.body)
  if (bodyA.length > 0 && bodyA === bodyB) {
    findings.push({
      kind: 'suspected-duplicate',
      message: `${label}疑似重复（正文忽略标点和英文大小写后相同）`,
    })
  } else if (titleA === titleB) {
    findings.push({
      kind: 'suspected-duplicate',
      message: `${label}疑似重复（标题相同但正文不同）`,
    })
  }

  const left = polaritySkeleton(a.body)
  const right = polaritySkeleton(b.body)
  if (
    left.signs.length > 0 &&
    left.signs.length === right.signs.length &&
    left.skeleton === right.skeleton &&
    left.signs.some((sign, index) => sign !== right.signs[index])
  ) {
    findings.push({
      kind: 'conflict',
      message: `${label}疑似冲突：要求相反，请核对`,
    })
  }
  return findings
}

export function manuscriptWarnings(rules: Rule[]): Warning[] {
  const warnings: Warning[] = []
  for (let i = 0; i < rules.length; i += 1) {
    for (let j = i + 1; j < rules.length; j += 1) {
      for (const finding of pairFindings(rules[i], rules[j])) {
        if (finding.kind === 'conflict') continue
        warnings.push({ message: finding.message, blocking: false })
      }
    }
  }
  return warnings
}

export function previewWarnings(rules: Rule[]): Warning[] {
  const warnings: Warning[] = []
  for (let i = 0; i < rules.length; i += 1) {
    for (let j = i + 1; j < rules.length; j += 1) {
      for (const finding of pairFindings(rules[i], rules[j])) {
        warnings.push({
          message: finding.message,
          blocking: finding.kind === 'exact-duplicate',
        })
      }
    }
  }
  return warnings
}
