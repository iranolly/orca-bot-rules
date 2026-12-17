import type { Rule } from './types.ts'

export const BLOCK_BEGIN = '<!-- orca-bot-rules:begin -->'
export const BLOCK_END = '<!-- orca-bot-rules:end -->'

// A marker-like token needs a begin/end suffix; a bare plugin-name mention in ordinary prose is not a marker.
const MARKER_LIKE_PATTERN = /orca[\s_-]*bot[\s_-]*rules[\s:：_-]*(?:begin|end)/i

export function containsMarkerLikeText(value: string): boolean {
  return MARKER_LIKE_PATTERN.test(value)
}

export function countMarkerLikeText(value: string): number {
  const matches = value.match(new RegExp(MARKER_LIKE_PATTERN.source, 'gi'))
  return matches ? matches.length : 0
}

export const MAX_TITLE_CHARS = 60
export const MAX_BODY_CHARS = 4000
export const MAX_BLOCK_CHARS = 40000

export function charLength(value: string): number {
  return Array.from(value).length
}

export function normalizeNewlines(value: string): string {
  return value.replace(/\r\n?/g, '\n')
}

export function cleanTitle(value: string): string {
  return normalizeNewlines(value).trim()
}

export function cleanBody(value: string): string {
  return normalizeNewlines(value).trim()
}

export function generateBlock(rules: Rule[]): string {
  const lines: string[] = [BLOCK_BEGIN, '## 公共规则']
  rules.forEach((rule, index) => {
    lines.push('')
    lines.push(`### ${index + 1}. ${cleanTitle(rule.title)}`)
    lines.push(cleanBody(rule.body))
  })
  lines.push(BLOCK_END)
  return lines.join('\n')
}
