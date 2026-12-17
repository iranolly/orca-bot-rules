import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  BLOCK_BEGIN,
  BLOCK_END,
  MAX_BODY_CHARS,
  MAX_TITLE_CHARS,
  charLength,
  generateBlock,
} from './block.ts'
import { manuscriptWarnings, previewWarnings, validateRulesInput } from './rules.ts'
import { MAX_SOUL_BYTES, planSoulChange, validateSoulBytes } from './soul.ts'
import type { Rule } from './types.ts'

const rule = (id: string, title: string, body: string): Rule => ({ id, title, body })

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function text(value: Uint8Array): string {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(value)
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

test('generateBlock matches fixed format and numbering', () => {
  const rules = [
    rule('a', '回复先给结论', '每次回复先给结论，再说明理由和下一步。'),
    rule('b', '改动前先说明', '第一段\r\n第二段'),
  ]
  const block = generateBlock(rules)
  assert.equal(
    block,
    [
      BLOCK_BEGIN,
      '## 公共规则',
      '',
      '### 1. 回复先给结论',
      '每次回复先给结论，再说明理由和下一步。',
      '',
      '### 2. 改动前先说明',
      '第一段',
      '第二段',
      BLOCK_END,
    ].join('\n'),
  )
  assert.equal(generateBlock(rules), block)
  assert.equal(block.includes('\r'), false)
  assert.equal(block.endsWith('\n'), false)
})

test('generateBlock trims outer whitespace and normalizes line endings', () => {
  const block = generateBlock([rule('a', '  标题  ', '\r\n正文  \r\n')])
  assert.match(block, /### 1\. 标题\n正文\n<!-- orca-bot-rules:end -->/)
})

test('validateRulesInput enforces limits, ids and marker text', () => {
  assert.equal(validateRulesInput([rule('a', '标题', '正文')]).ok, true)
  assert.equal(validateRulesInput({}).ok, false)
  assert.equal(validateRulesInput([rule('', '标题', '正文')]).ok, false)
  assert.equal(validateRulesInput([rule('a', '标题', '正文'), rule('a', '二', '二')]).ok, false)
  assert.equal(validateRulesInput([rule('a', '', '正文')]).ok, false)
  assert.equal(validateRulesInput([rule('a', '标题', '   ')]).ok, false)
  const maxTitle = '字'.repeat(MAX_TITLE_CHARS)
  const overTitle = '字'.repeat(MAX_TITLE_CHARS + 1)
  assert.equal(validateRulesInput([rule('a', maxTitle, '正文')]).ok, true)
  assert.equal(validateRulesInput([rule('a', overTitle, '正文')]).ok, false)
  const maxBody = '字'.repeat(MAX_BODY_CHARS)
  const overBody = '字'.repeat(MAX_BODY_CHARS + 1)
  assert.equal(validateRulesInput([rule('a', '标题', maxBody)]).ok, true)
  assert.equal(validateRulesInput([rule('a', '标题', overBody)]).ok, false)
  assert.equal(validateRulesInput([rule('a', '标题', `前${BLOCK_BEGIN}后`)]).ok, false)
  assert.equal(validateRulesInput([rule('a', '前<!-- orca-bot-rules:end -->', '正文')]).ok, false)
  assert.equal(validateRulesInput([rule('a', '标题', 'ORCA-BOT-RULES:begin')]).ok, false)
  assert.equal(
    validateRulesInput([rule('a', '关于 orca-bot-rules 的说明', '正文提到 orca-bot-rules，只是普通文字。')]).ok,
    true,
  )
})

test('manuscriptWarnings marks exact and suspected duplicates without blocking', () => {
  const warnings = manuscriptWarnings([
    rule('a', '规则一', '每次回复先给结论。\n再说明理由。'),
    rule('b', '规则二', '每次回复先给结论。 再说明理由。'),
    rule('c', '规则一', '回复先给结论。'),
    rule('d', '规则四', 'Reply with CODE.'),
    rule('e', '规则五', 'reply with code'),
  ])
  assert.ok(warnings.some((w) => w.message.includes('规则一') && w.message.includes('规则二') && w.message.includes('重复')))
  assert.ok(warnings.some((w) => w.message.includes('规则一') && w.message.includes('标题相同')))
  assert.ok(warnings.some((w) => w.message.includes('规则四') && w.message.includes('规则五') && w.message.includes('英文大小写')))
  assert.equal(warnings.every((w) => w.blocking === false), true)
})

test('previewWarnings blocks exact duplicates but only hints suspected ones', () => {
  const exact = previewWarnings([
    rule('a', '规则一', '必须运行测试'),
    rule('b', '规则二', '必须\n运行测试'),
  ])
  assert.equal(exact.length, 1)
  assert.equal(exact[0].blocking, true)
  assert.ok(exact[0].message.includes('规则一') && exact[0].message.includes('规则二'))

  const suspected = previewWarnings([
    rule('a', '同名', '第一段'),
    rule('b', '同名', '第二段'),
  ])
  assert.equal(suspected.length, 1)
  assert.equal(suspected[0].blocking, false)
  assert.ok(suspected[0].message.includes('标题相同'))

  const punctuation = previewWarnings([
    rule('a', 'A', '回复要使用中文！'),
    rule('b', 'B', '回复要使用中文'),
  ])
  assert.ok(punctuation.some((w) => w.message.includes('标点')))
})

test('previewWarnings detects opposite requirement words in both examples', () => {
  const first = previewWarnings([
    rule('a', '测试一', '提交前必须运行测试'),
    rule('b', '测试二', '提交前禁止运行测试'),
  ])
  assert.ok(first.some((w) => w.message.includes('相反') && w.blocking === false))

  const second = previewWarnings([
    rule('a', '中文一', '回复要使用中文'),
    rule('b', '中文二', '回复不要使用中文'),
  ])
  assert.ok(second.some((w) => w.message.includes('相反') && w.blocking === false))
})

test('previewWarnings does not promise semantic conflicts', () => {
  const noConflict = previewWarnings([
    rule('a', '简短', '回答尽量简短'),
    rule('b', '详细', '回答要详细'),
  ])
  assert.equal(noConflict.length, 0)
  const differentDays = previewWarnings([
    rule('a', '工作日', '工作日用中文回复'),
    rule('b', '周末', '周末用英文回复'),
  ])
  assert.equal(differentDays.length, 0)
})

test('planSoulChange appends without changing original bytes', () => {
  const block = generateBlock([rule('a', '标题', '正文')])
  const empty = planSoulChange(new Uint8Array(), block)
  assert.equal(empty.status, 'add')
  assert.deepEqual(Array.from(empty.nextBytes ?? []), Array.from(bytes(block)))

  const noNewline = bytes('旧内容')
  const added = planSoulChange(noNewline, block)
  assert.equal(added.status, 'add')
  assert.deepEqual(
    Array.from(added.nextBytes ?? []),
    Array.from(concatBytes(noNewline, bytes('\n'), bytes(block))),
  )

  const lf = bytes('旧内容\n')
  const addedLf = planSoulChange(lf, block)
  assert.equal(addedLf.status, 'add')
  assert.deepEqual(
    Array.from(addedLf.nextBytes ?? []),
    Array.from(concatBytes(lf, bytes(block))),
  )

  const crlf = bytes('旧内容\r\n第二行\r\n')
  const bom = new Uint8Array([0xef, 0xbb, 0xbf])
  const bomCrlf = concatBytes(bom, crlf)
  const addedBom = planSoulChange(bomCrlf, block)
  assert.equal(addedBom.status, 'add')
  const expected = concatBytes(bomCrlf, bytes(block))
  assert.deepEqual(Array.from(addedBom.nextBytes ?? []), Array.from(expected))
})

test('planSoulChange reports same and replaces only marker region', () => {
  const block = generateBlock([rule('a', '标题', '新正文')])
  const before = '\ufeff开头\r\n\r\n'
  const after = '\r\n\r\n结尾  \r\n'
  const oldBlock = generateBlock([rule('a', '标题', '旧正文')])
  const original = concatBytes(bytes(before), bytes(oldBlock), bytes(after))
  const plan = planSoulChange(original, block)
  assert.equal(plan.status, 'replace')
  const expected = concatBytes(bytes(before), bytes(block), bytes(after))
  assert.deepEqual(Array.from(plan.nextBytes ?? []), Array.from(expected))
  assert.equal(text(plan.nextBytes ?? new Uint8Array()).startsWith('\ufeff开头\r\n\r\n'), true)
  assert.equal(text(plan.nextBytes ?? new Uint8Array()).endsWith('\r\n\r\n结尾  \r\n'), true)

  const same = planSoulChange(bytes(`前\r\n${block}\r\n后`), block)
  assert.equal(same.status, 'same')
  assert.equal(same.nextBytes, undefined)
})

test('ordinary orca-bot-rules prose does not break valid blocks', () => {
  const oldRules = [rule('a', '旧标题', '旧正文提到 orca-bot-rules 只是普通文字。')]
  const newRules = [rule('a', '新标题', '新正文也提到 orca-bot-rules，但仍只是普通文字。')]
  const oldBlock = generateBlock(oldRules)
  const newBlock = generateBlock(newRules)
  const original = `前面也提到 orca-bot-rules 插件。\n${oldBlock}\n后面也有 orca-bot-rules 字样。\n`

  const same = planSoulChange(bytes(original), oldBlock)
  assert.equal(same.status, 'same')

  const replaced = planSoulChange(bytes(original), newBlock)
  assert.equal(replaced.status, 'replace')
  assert.equal(
    text(replaced.nextBytes ?? new Uint8Array()),
    `前面也提到 orca-bot-rules 插件。\n${newBlock}\n后面也有 orca-bot-rules 字样。\n`,
  )

  const appended = planSoulChange(bytes('原本只有 orca-bot-rules 这段普通文字。\n'), oldBlock)
  assert.equal(appended.status, 'add')
  assert.equal(
    text(appended.nextBytes ?? new Uint8Array()),
    `原本只有 orca-bot-rules 这段普通文字。\n${oldBlock}`,
  )
  assert.equal(planSoulChange(appended.nextBytes ?? new Uint8Array(), oldBlock).status, 'same')
})

test('rule validation and marker parsing agree on marker-like text', () => {
  const markerLike = [
    'orca-bot-rules:begin',
    'ORCA-BOT-RULES : END',
    'orca_bot_rules-begin',
    'orca-bot-rules begin',
    'orca-bot-rules：end',
  ]
  const block = generateBlock([rule('a', '标题', '正文')])
  for (const token of markerLike) {
    assert.equal(validateRulesInput([rule('a', token, '正文')]).ok, false, `title ${token}`)
    assert.equal(validateRulesInput([rule('a', '标题', token)]).ok, false, `body ${token}`)
    const malformed = `前缀 ${token} 后缀\n`
    assert.equal(planSoulChange(bytes(malformed), block).status, 'skip', `soul ${token}`)
  }
})

test('planSoulChange treats markers in code blocks as real markers', () => {
  const block = generateBlock([rule('a', '标题', '新正文')])
  const old = generateBlock([rule('a', '标题', '旧正文')])
  const content = `\`\`\`markdown\n${old}\n\`\`\`\n`
  const plan = planSoulChange(bytes(content), block)
  assert.equal(plan.status, 'replace')
  assert.equal(text(plan.nextBytes ?? new Uint8Array()), `\`\`\`markdown\n${block}\n\`\`\`\n`)
})

test('planSoulChange skips abnormal markers and invalid text', () => {
  const block = generateBlock([rule('a', '标题', '正文')])
  const cases: string[] = [
    BLOCK_BEGIN,
    `${BLOCK_BEGIN}\n`, // half marker
    `${BLOCK_END}\n`,
    `${BLOCK_END}\n${BLOCK_BEGIN}\n`,
    `${BLOCK_BEGIN}\n${BLOCK_END}\n${BLOCK_BEGIN}\n${BLOCK_END}\n`,
    `前${BLOCK_BEGIN}后\n`,
    ` ${BLOCK_BEGIN}\n${BLOCK_END}\n`,
    `${BLOCK_BEGIN} \n${BLOCK_END}\n`,
    `<!-- orca-bot-rules:begin-->\n`,
    `<!-- ORCA-BOT-RULES:BEGIN -->\n<!-- ORCA-BOT-RULES:END -->\n`,
    `<!-- orca bot rules:begin -->\n`,
    `${BLOCK_BEGIN}\n普通文字\n`,
  ]
  for (const content of cases) {
    const plan = planSoulChange(bytes(content), block)
    assert.equal(plan.status, 'skip', `expected skip for ${JSON.stringify(content)}`)
    assert.ok(plan.reason && /[\u4e00-\u9fff]/u.test(plan.reason))
  }
  assert.equal(planSoulChange(new Uint8Array([0xff, 0xfe, 0x00]), block).status, 'skip')
  assert.equal(planSoulChange(bytes('abc\u0001def'), block).status, 'skip')
  const huge = new Uint8Array(MAX_SOUL_BYTES + 1)
  huge.fill(0x61)
  assert.equal(planSoulChange(huge, block).status, 'skip')
  assert.equal(validateSoulBytes(huge).ok, false)
})

test('BOM before marker at start of file is preserved on replace', () => {
  const block = generateBlock([rule('a', '标题', '新')])
  const old = generateBlock([rule('a', '标题', '旧')])
  const bom = new Uint8Array([0xef, 0xbb, 0xbf])
  const original = concatBytes(bom, bytes(old), bytes('\r\n'))
  const plan = planSoulChange(original, block)
  assert.equal(plan.status, 'replace')
  assert.deepEqual(
    Array.from(plan.nextBytes ?? []),
    Array.from(concatBytes(bom, bytes(block), bytes('\r\n'))),
  )
})

test('charLength counts characters rather than UTF-16 units', () => {
  assert.equal(charLength('😀'), 1)
  assert.equal(charLength('中文'), 2)
})
