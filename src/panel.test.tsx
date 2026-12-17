import { afterEach, assert, hostError, test } from 'orca/testing'
import { mountTestPanel, type TestPanel } from './testing/panel-harness.ts'
import { cloneBots, cloneRules } from './ui/helpers'
import { UI_DRAFT_KEY } from './ui/storage.ts'
import type {
  ApplyInput,
  Bot,
  PreviewInput,
  PreviewResponse,
  Row,
  Rule,
  SaveInput,
  Warning,
  WorkspaceState,
  WriteRowsResponse
} from './ui/types'

const builtIn: Rule[] = [
  {
    id: 'builtin-1',
    title: '回复先给结论',
    body: '每次回复先给结论，再说明理由和下一步。'
  },
  {
    id: 'builtin-2',
    title: '改动前先说明',
    body: '修改文件或配置前，先说明要改什么、为什么改，以及可能的影响。'
  },
  {
    id: 'builtin-3',
    title: '完成后说明结果',
    body: '完成任务后说明改了什么、验证了什么，以及还没验证的部分。'
  }
]

const defaultBots: Bot[] = [
  { id: 'bot-1', name: '小助手' },
  { id: 'bot-2', name: '旧助手', disabledReason: '没有找到 SOUL.md' },
  { id: 'bot-3', name: '研究助手' }
]

type RequestName = 'load' | 'save' | 'listBots' | 'preview' | 'apply' | 'undo'

type FakeState = {
  rules: Rule[]
  revision: string
  warnings: Warning[]
  canUndo: boolean
  bots: Bot[]
  revCounter: number
  previewCounter: number
  lastPreview: PreviewResponse | null
  lastApplyRows: Row[] | null
  calls: { name: RequestName; input: unknown }[]
  saveInputs: SaveInput[]
  previewInputs: PreviewInput[]
  applyInputs: ApplyInput[]
  botsCalls: number
  undoCalls: number
}

type FakeOptions = {
  rules?: Rule[]
  bots?: Bot[]
  revision?: string
  warnings?: Warning[]
  canUndo?: boolean
  saveWarnings?: (rules: Rule[]) => Warning[]
  preview?: (input: PreviewInput, state: FakeState) => PreviewResponse
  apply?: (input: ApplyInput, state: FakeState) => WriteRowsResponse
  undo?: (state: FakeState) => WriteRowsResponse
  errors?: Partial<Record<RequestName, unknown>>
}

function snapshotRules(state: FakeState): Rule[] {
  return cloneRules(state.rules)
}

function snapshotWarnings(state: FakeState): Warning[] {
  return state.warnings.map((warning) => ({
    message: warning.message,
    blocking: warning.blocking
  }))
}

function snapshotState(state: FakeState): WorkspaceState {
  return {
    rules: snapshotRules(state),
    revision: state.revision,
    warnings: snapshotWarnings(state),
    canUndo: state.canUndo
  }
}

function makeBlock(rules: Rule[], ruleIds: string[]): string {
  const lines = ['<!-- orca-bot-rules:begin -->', '## 公共规则', '']
  let number = 0
  for (const id of ruleIds) {
    const rule = rules.find((item) => item.id === id)
    if (!rule) continue
    number += 1
    lines.push(`### ${number}. ${rule.title}`)
    lines.push(rule.body)
    lines.push('')
  }
  lines.push('<!-- orca-bot-rules:end -->')
  return lines.join('\n')
}

function defaultPreview(input: PreviewInput, state: FakeState): PreviewResponse {
  if (input.revision !== state.revision) {
    throw new Error('原稿版本已变化，请重新预览。')
  }
  const rows: Row[] = input.botIds.map((id) => {
    const bot = state.bots.find((item) => item.id === id)
    if (!bot || bot.disabledReason) {
      return { id, name: bot?.name ?? id, status: 'skip', reason: '这个 bot 当前不可用。' }
    }
    return { id, name: bot.name, status: 'add' }
  })
  state.previewCounter += 1
  return {
    previewId: `preview-${state.previewCounter}`,
    expiresAt: Date.now() + 600000,
    block: makeBlock(state.rules, input.ruleIds),
    warnings: [],
    rows
  }
}

function defaultApply(input: ApplyInput, state: FakeState): WriteRowsResponse {
  const preview = state.lastPreview
  if (!preview || input.previewId !== preview.previewId) {
    throw new Error('预览已失效，请重新预览。')
  }
  if (preview.warnings.some((warning) => !warning.blocking) && !input.acknowledged) {
    throw new Error('请先勾选已看过提示。')
  }
  const rows: Row[] = preview.rows.map((row) => {
    if (row.status === 'add') {
      return { id: row.id, name: row.name, status: 'added' }
    }
    if (row.status === 'replace') {
      return { id: row.id, name: row.name, status: 'replaced' }
    }
    if (row.status === 'failed') {
      return {
        id: row.id,
        name: row.name,
        status: 'failed',
        reason: row.reason ?? '模拟写入失败'
      }
    }
    return { id: row.id, name: row.name, status: row.status, ...(row.reason ? { reason: row.reason } : {}) }
  })
  const wrote = rows.some((row) => row.status === 'added' || row.status === 'replaced')
  if (wrote) {
    state.canUndo = true
    state.lastApplyRows = rows
  }
  return { rows, canUndo: state.canUndo }
}

function defaultUndo(state: FakeState): WriteRowsResponse {
  if (!state.canUndo) throw new Error('没有可撤销的写入。')
  const rows: Row[] = (state.lastApplyRows ?? []).map((row) => {
    if (row.status === 'added' || row.status === 'replaced') {
      return { id: row.id, name: row.name, status: 'restored' }
    }
    if (row.status === 'same') {
      return { id: row.id, name: row.name, status: 'same' }
    }
    return {
      id: row.id,
      name: row.name,
      status: 'skip',
      reason: row.reason ?? '这次写入没有改动该 bot'
    }
  })
  state.canUndo = false
  return { rows, canUndo: false }
}

function createFakeBackend(options: FakeOptions = {}) {
  const state: FakeState = {
    rules: cloneRules(options.rules ?? builtIn),
    revision: options.revision ?? 'rev-1',
    warnings: (options.warnings ?? []).map((warning) => ({ ...warning })),
    canUndo: options.canUndo ?? false,
    bots: cloneBots(options.bots ?? defaultBots),
    revCounter: 1,
    previewCounter: 0,
    lastPreview: null,
    lastApplyRows: null,
    calls: [],
    saveInputs: [],
    previewInputs: [],
    applyInputs: [],
    botsCalls: 0,
    undoCalls: 0
  }

  function maybeThrow(name: RequestName): void {
    const failure = options.errors?.[name]
    if (failure === undefined) return
    if (typeof failure === 'function') {
      const thrown = (failure as () => unknown)()
      if (thrown !== undefined) throw thrown
      return
    }
    throw failure
  }

  const requests: Record<string, (input: unknown) => unknown> = {
    load: (input) => {
      state.calls.push({ name: 'load', input })
      maybeThrow('load')
      return snapshotState(state)
    },
    save: (input) => {
      const payload = input as SaveInput
      state.calls.push({ name: 'save', input: payload })
      state.saveInputs.push({
        rules: cloneRules(payload.rules),
        revision: payload.revision
      })
      maybeThrow('save')
      if (payload.revision !== state.revision) {
        throw new Error('原稿版本已变化，请重新读取后再保存。')
      }
      state.rules = cloneRules(payload.rules)
      state.revCounter += 1
      state.revision = `rev-${state.revCounter}`
      state.warnings = options.saveWarnings ? options.saveWarnings(state.rules) : []
      return snapshotState(state)
    },
    listBots: (input) => {
      state.calls.push({ name: 'listBots', input })
      state.botsCalls += 1
      maybeThrow('listBots')
      return { bots: cloneBots(state.bots) }
    },
    preview: (input) => {
      const payload = input as PreviewInput
      state.calls.push({ name: 'preview', input: payload })
      state.previewInputs.push({
        revision: payload.revision,
        ruleIds: [...payload.ruleIds],
        botIds: [...payload.botIds]
      })
      maybeThrow('preview')
      const answer = options.preview
        ? options.preview(payload, state)
        : defaultPreview(payload, state)
      state.lastPreview = answer
      return answer
    },
    apply: (input) => {
      const payload = input as ApplyInput
      state.calls.push({ name: 'apply', input: payload })
      state.applyInputs.push({ ...payload })
      maybeThrow('apply')
      return options.apply ? options.apply(payload, state) : defaultApply(payload, state)
    },
    undo: (input) => {
      state.calls.push({ name: 'undo', input })
      state.undoCalls += 1
      maybeThrow('undo')
      return options.undo ? options.undo(state) : defaultUndo(state)
    }
  }

  return { state, requests }
}

let mounted: TestPanel | undefined

afterEach(async () => {
  const current = mounted
  mounted = undefined
  if (current) await current.unmount()
})

async function open(options: FakeOptions = {}, storage?: Record<string, unknown>) {
  const backend = createFakeBackend(options)
  const view = await mountTestPanel({ requests: backend.requests, storage })
  mounted = view
  return { view, backend }
}

function assertClean(view: TestPanel): void {
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  assert.deepEqual(view.warnings, [])
}

test('首次打开只读取原稿，不扫描 bot，规则内容来自后台', async () => {
  const customRules: Rule[] = [
    { id: 'custom-a', title: '甲规则', body: '甲规则正文' },
    { id: 'custom-b', title: '乙规则', body: '乙规则正文' }
  ]
  const { view, backend } = await open({ rules: customRules })
  assert.deepEqual(
    backend.state.calls.map((call) => call.name),
    ['load']
  )
  assert.deepEqual(backend.state.calls[0].input, {})
  assert.ok(view.find({ text: '甲规则' }))
  assert.ok(view.find({ text: '乙规则正文' }))
  assert.equal(view.find({ text: '回复先给结论' }), null)
  assert.ok(view.find({ role: 'tab', text: '规则原稿' }))
  assert.ok(view.find({ role: 'tab', text: '同步到本机 bot' }))
  assert.ok(view.find({ role: 'button', text: '新建规则' }))
  assert.ok(view.find({ role: 'button', text: '保存原稿' }))
  assertClean(view)
})

test('编辑自动保存本地草稿，未保存禁止预览，保存后重开仍在且不碰 bot', async () => {
  const { view, backend } = await open()
  const editButtons = view.findAll({ role: 'button', text: '编辑' })
  assert.equal(editButtons.length, 3)
  await view.press(editButtons[0])
  await view.type({ type: 'Input', label: '规则标题' }, '回复先给结论！', { replace: true })
  await view.type({ type: 'Textarea', label: '规则正文' }, '先给结论，再补充理由。', {
    replace: true
  })
  assert.ok(view.find({ text: '有未保存修改' }))
  const draft = view.persisted.plugin[UI_DRAFT_KEY] as Rule[]
  assert.equal(draft[0].title, '回复先给结论！')
  assert.equal(draft[0].body, '先给结论，再补充理由。')
  assert.equal(backend.state.saveInputs.length, 0)

  await view.select({ type: 'Tabs' }, 'sync')
  assert.ok(view.find({ text: /规则原稿有未保存的修改/ }))
  assert.ok(view.find({ role: 'button', text: '生成预览' })?.disabled)
  assert.equal(backend.state.previewInputs.length, 0)

  const persistedPlugin = { ...view.persisted.plugin }
  await view.unmount()
  mounted = undefined
  const reopened = await mountTestPanel({
    requests: backend.requests,
    persisted: { plugin: persistedPlugin }
  })
  mounted = reopened
  assert.ok(reopened.find({ text: /规则原稿有未保存的修改/ }))
  await reopened.select({ type: 'Tabs' }, 'rules')
  assert.ok(reopened.find({ text: '回复先给结论！' }))
  assert.ok(reopened.find({ text: /先给结论，再补充理由。/ }))

  await reopened.press({ role: 'button', text: '保存原稿' })
  assert.equal(backend.state.saveInputs.length, 1)
  assert.equal(backend.state.saveInputs[0].revision, 'rev-1')
  assert.equal(backend.state.saveInputs[0].rules[0].title, '回复先给结论！')
  assert.deepEqual(
    backend.state.calls.map((call) => call.name),
    ['load', 'load', 'save']
  )
  assert.equal(reopened.find({ text: '有未保存修改' }), null)
  assert.ok(reopened.find({ text: /原稿已保存/ }))
  assert.equal(reopened.persisted.plugin[UI_DRAFT_KEY], null)
  assertClean(reopened)
})

test('新建、复制、删除确认与重开不恢复已删示例', async () => {
  const saveWarnings = (rules: Rule[]): Warning[] => {
    const bodies = new Map<string, string>()
    for (const rule of rules) {
      const normalized = rule.body.replace(/\s+/g, '')
      if (bodies.has(normalized)) {
        return [
          {
            message: `规则「${bodies.get(normalized)}」与「${rule.title}」正文重复。`,
            blocking: false
          }
        ]
      }
      bodies.set(normalized, rule.title)
    }
    return []
  }
  const { view, backend } = await open({ saveWarnings })

  await view.press({ role: 'button', text: '新建规则' })
  await view.type({ type: 'Input', label: '规则标题' }, '新规则', { replace: true })
  await view.type({ type: 'Textarea', label: '规则正文' }, '新规则的正文。', { replace: true })
  await view.press({ role: 'button', text: '完成编辑' })
  await view.press({ role: 'button', text: '保存原稿' })
  assert.equal(backend.state.saveInputs.length, 1)
  assert.equal(backend.state.saveInputs[0].rules.length, 4)
  assert.equal(backend.state.saveInputs[0].rules[0].title, '新规则')

  const savedIds = backend.state.saveInputs[0].rules.map((rule) => rule.id)
  assert.equal(new Set(savedIds).size, 4)

  await view.press(view.findAll({ role: 'button', text: '复制' })[0])
  assert.ok(view.find({ text: /已复制规则/ }))
  await view.press({ role: 'button', text: '保存原稿' })
  assert.equal(backend.state.saveInputs.length, 2)
  const duplicated = backend.state.saveInputs[1].rules
  assert.equal(duplicated.length, 5)
  assert.notEqual(duplicated[1].id, duplicated[0].id)
  assert.equal(duplicated[1].title, duplicated[0].title)
  assert.equal(duplicated[1].body, duplicated[0].body)
  assert.ok(view.find({ text: /正文重复/ }))

  // Delete needs a second confirmation (rule order: new, copy, builtin-1, builtin-2, builtin-3).
  await view.press(view.findAll({ role: 'button', text: '删除' })[3])
  assert.ok(view.find({ text: /确定删除/ }))
  await view.press({ role: 'button', text: '取消' })
  assert.equal(view.find({ text: /确定删除/ }), null)
  assert.equal(backend.state.saveInputs.length, 2)
  await view.press(view.findAll({ role: 'button', text: '删除' })[3])
  await view.press({ role: 'button', text: '确认删除' })
  assert.equal(view.find({ text: '改动前先说明' }), null)
  await view.press({ role: 'button', text: '保存原稿' })
  assert.equal(backend.state.saveInputs.length, 3)
  assert.equal(backend.state.saveInputs[2].rules.length, 4)
  assert.ok(!backend.state.saveInputs[2].rules.some((rule) => rule.id === 'builtin-2'))

  const persistedPlugin = { ...view.persisted.plugin }
  await view.unmount()
  mounted = undefined
  const reopened = await mountTestPanel({
    requests: backend.requests,
    persisted: { plugin: persistedPlugin }
  })
  mounted = reopened
  assert.equal(reopened.find({ text: '改动前先说明' }), null)
  assert.ok(reopened.find({ text: '新规则' }))
  assertClean(reopened)
})

test('原稿校验在保存前拦住空值、超长和插件标记文字', async () => {
  const { view, backend } = await open()
  await view.press({ role: 'button', text: '新建规则' })
  await view.press({ role: 'button', text: '保存原稿' })
  assert.ok(view.find({ text: /请填写规则标题/ }))
  assert.equal(backend.state.saveInputs.length, 0)

  await view.type({ type: 'Input', label: '规则标题' }, '标'.repeat(61), { replace: true })
  await view.press({ role: 'button', text: '保存原稿' })
  assert.ok(view.find({ text: /标题最多 60 字/ }))
  assert.equal(backend.state.saveInputs.length, 0)

  await view.type({ type: 'Input', label: '规则标题' }, '含标记 orca-bot-rules:begin 的标题', {
    replace: true
  })
  await view.press({ role: 'button', text: '保存原稿' })
  assert.ok(view.find({ text: /标题不能包含插件标记文字/ }))

  await view.type({ type: 'Input', label: '规则标题' }, '合法标题', { replace: true })
  await view.type({ type: 'Textarea', label: '规则正文' }, '正文含 orca-bot-rules:end 标记', {
    replace: true
  })
  await view.press({ role: 'button', text: '保存原稿' })
  assert.ok(view.find({ text: /正文不能包含插件标记文字/ }))
  assert.equal(backend.state.saveInputs.length, 0)

  await view.type({ type: 'Textarea', label: '规则正文' }, '每次回复先给结论。', {
    replace: true
  })
  await view.press({ role: 'button', text: '保存原稿' })
  assert.equal(backend.state.saveInputs.length, 1)
  assert.equal(backend.state.saveInputs[0].rules[0].title, '合法标题')

  // Body length is also guarded when a stale persisted draft is reopened.
  const persistedPlugin = { ...view.persisted.plugin }
  await view.unmount()
  mounted = undefined
  const reopened = await mountTestPanel({
    requests: backend.requests,
    persisted: {
      plugin: {
        ...persistedPlugin,
        [UI_DRAFT_KEY]: [
          { id: 'builtin-1', title: '超长正文', body: '文'.repeat(4001) },
          builtIn[1],
          builtIn[2],
          { id: 'custom-long', title: '合法标题', body: '每次回复先给结论。' }
        ]
      }
    }
  })
  mounted = reopened
  await reopened.press({ role: 'button', text: '保存原稿' })
  assert.ok(reopened.find({ text: /正文最多 4000 字/ }))
  assert.equal(backend.state.saveInputs.length, 1)
  assertClean(reopened)
})

test('同步页按需读取 bot、多选排序并传正确顺序，改动后旧预览失效', async () => {
  const { view, backend } = await open({ bots: defaultBots })
  await view.select({ type: 'Tabs' }, 'sync')
  assert.equal(backend.state.calls.filter((call) => call.name === 'listBots').length, 0)
  assert.ok(view.find({ role: 'button', text: '读取本机 bot' }))
  assert.ok(view.find({ role: 'button', text: '生成预览' })?.disabled)
  assert.ok(view.find({ text: /尚未读取本机 bot/ }))

  await view.press({ role: 'button', text: '读取本机 bot' })
  assert.equal(backend.state.botsCalls, 1)
  assert.equal(backend.state.calls.filter((call) => call.name === 'listBots').length, 1)
  const disabledBot = view.find({ type: 'Checkbox', label: '旧助手' })
  assert.ok(disabledBot?.disabled)
  assert.ok(String(disabledBot?.props.description).includes('不可用'))
  assert.ok(view.find({ text: /可用 2 个 · 置灰 1 个/ }))

  await view.toggle({ type: 'Checkbox', label: '研究助手' })
  await view.toggle({ type: 'Checkbox', label: '小助手' })
  assert.ok(view.find({ text: /已选 2 个/ }))

  // Move the third rule to the top with the keyboard handle: [builtin-3, builtin-1, builtin-2].
  await view.pressKey({ role: 'button', label: /完成后说明结果/ }, 'ArrowUp')
  await view.pressKey({ role: 'button', label: /完成后说明结果/ }, 'ArrowUp')
  await view.toggle({ type: 'Checkbox', label: '改动前先说明' })

  await view.press({ role: 'button', text: '生成预览' })
  assert.equal(backend.state.previewInputs.length, 1)
  assert.deepEqual(backend.state.previewInputs[0], {
    revision: 'rev-1',
    ruleIds: ['builtin-3', 'builtin-1'],
    botIds: ['bot-1', 'bot-3']
  })
  assert.ok(view.find({ text: /预览有效 10 分钟/ }))
  assert.ok(view.find({ type: 'CodeView' }))
  assert.ok(String(view.find({ type: 'CodeView' })?.props.code).includes('### 1. 完成后说明结果'))
  assert.ok(String(view.find({ type: 'CodeView' })?.props.code).includes('### 2. 回复先给结论'))
  assert.ok(view.find({ text: /确认写入 2 个 bot/ }))

  // Selection change clears the preview.
  await view.toggle({ type: 'Checkbox', label: '回复先给结论' })
  assert.equal(view.find({ type: 'CodeView' }), null)
  // Regenerate, then reorder clears it.
  await view.toggle({ type: 'Checkbox', label: '回复先给结论' })
  await view.press({ role: 'button', text: '生成预览' })
  assert.ok(view.find({ type: 'CodeView' }))
  await view.pressKey({ role: 'button', label: /完成后说明结果/ }, 'ArrowDown')
  assert.equal(view.find({ type: 'CodeView' }), null)
  // Regenerate, then bot selection clears it.
  await view.press({ role: 'button', text: '生成预览' })
  assert.ok(view.find({ type: 'CodeView' }))
  await view.toggle({ type: 'Checkbox', label: '小助手' })
  assert.equal(view.find({ type: 'CodeView' }), null)
  // Regenerate, then refresh clears it and drops a bot that became unavailable.
  await view.toggle({ type: 'Checkbox', label: '小助手' })
  await view.press({ role: 'button', text: '生成预览' })
  assert.ok(view.find({ type: 'CodeView' }))
  backend.state.bots = [
    { id: 'bot-1', name: '小助手', disabledReason: 'SOUL.md 不可读' },
    { id: 'bot-2', name: '旧助手', disabledReason: '没有找到 SOUL.md' },
    { id: 'bot-3', name: '研究助手' }
  ]
  await view.press({ role: 'button', text: '刷新列表' })
  assert.equal(backend.state.botsCalls, 2)
  assert.equal(view.find({ type: 'CodeView' }), null)
  const nowDisabled = view.find({ type: 'Checkbox', label: '小助手' })
  assert.ok(nowDisabled?.disabled)
  assert.equal(nowDisabled?.props.checked, false)
  const stillEnabled = view.find({ type: 'Checkbox', label: '研究助手' })
  assert.equal(stillEnabled?.props.checked, true)
  await view.press({ role: 'button', text: '生成预览' })
  assert.deepEqual(backend.state.previewInputs[backend.state.previewInputs.length - 1].botIds, [
    'bot-3'
  ])
  assertClean(view)
})

test('生成预览后修改原稿会立即让预览失效', async () => {
  const { view } = await open({ bots: [{ id: 'bot-1', name: '小助手' }] })
  await view.select({ type: 'Tabs' }, 'sync')
  await view.press({ role: 'button', text: '读取本机 bot' })
  await view.toggle({ type: 'Checkbox', label: '小助手' })
  await view.press({ role: 'button', text: '生成预览' })
  assert.ok(view.find({ type: 'CodeView' }))

  await view.select({ type: 'Tabs' }, 'rules')
  await view.press(view.findAll({ role: 'button', text: '编辑' })[0])
  await view.type({ type: 'Input', label: '规则标题' }, '已修改标题', { replace: true })
  await view.select({ type: 'Tabs' }, 'sync')
  assert.equal(view.find({ type: 'CodeView' }), null)
  assert.ok(view.find({ role: 'button', text: '生成预览' })?.disabled)
  assert.ok(view.find({ text: /规则原稿有未保存的修改/ }))
  assertClean(view)
})

test('重复规则拦截预览并显示阻止原因，不出现确认按钮', async () => {
  const { view } = await open({
    bots: [{ id: 'bot-1', name: '小助手' }],
    preview: () => ({
      previewId: '',
      expiresAt: Date.now() + 600000,
      block: '',
      warnings: [
        {
          message: '规则「回复先给结论」与「回复先给结论（副本）」正文精确重复。',
          blocking: true
        }
      ],
      rows: [{ id: 'bot-1', name: '小助手', status: 'skip', reason: '预览被阻止' }]
    })
  })
  await view.select({ type: 'Tabs' }, 'sync')
  await view.press({ role: 'button', text: '读取本机 bot' })
  await view.toggle({ type: 'Checkbox', label: '小助手' })
  await view.press({ role: 'button', text: '生成预览' })
  assert.ok(view.find({ text: /正文精确重复/ }))
  assert.ok(view.find({ text: '已阻止' }))
  assert.ok(view.find({ text: /请取消勾选或修改有问题的规则/ }))
  assert.equal(view.find({ role: 'button', text: /确认写入/ }), null)
  assert.equal(view.find({ type: 'Checkbox', label: '已看过提示' }), null)
  assert.ok(view.find({ text: /预览被阻止/ }))
  assertClean(view)
})

test('疑似提示需要勾选已看过提示，完整预览、确认、结果和撤销', async () => {
  const longBlock =
    '<!-- orca-bot-rules:begin -->\n## 公共规则\n\n' +
    '### 1. 回复先给结论\n每次回复先给结论，再说明理由和下一步。\n' +
    '<!-- orca-bot-rules:end -->'
  const { view, backend } = await open({
    bots: defaultBots,
    preview: () => ({
      previewId: 'pv-1',
      expiresAt: Date.now() + 600000,
      block: longBlock,
      warnings: [
        {
          message: '疑似冲突：「回复先给结论」与「回复不要给结论」句式相近。',
          blocking: false
        }
      ],
      rows: [
        { id: 'bot-1', name: '小助手', status: 'add' },
        { id: 'bot-2', name: '旧助手', status: 'replace', reason: '标记位置已存在' },
        { id: 'bot-3', name: '研究助手', status: 'same' },
        { id: 'bot-4', name: '只读助手', status: 'skip', reason: '缺少 SOUL.md' }
      ]
    }),
    undo: () => ({
      rows: [
        { id: 'bot-1', name: '小助手', status: 'restored' },
        { id: 'bot-2', name: '旧助手', status: 'skip', reason: '写入后文件又被修改' },
        { id: 'bot-3', name: '研究助手', status: 'failed', reason: '备份不可读' }
      ],
      canUndo: false
    })
  })
  await view.select({ type: 'Tabs' }, 'sync')
  await view.press({ role: 'button', text: '读取本机 bot' })
  await view.toggle({ type: 'Checkbox', label: '小助手' })
  await view.press({ role: 'button', text: '生成预览' })

  assert.ok(view.find({ text: /疑似冲突/ }))
  assert.equal(view.find({ type: 'CodeView' })?.props.code, longBlock)
  assert.ok(view.find({ text: '新增' }))
  assert.ok(view.find({ text: '替换' }))
  assert.ok(view.find({ text: '已是最新' }))
  assert.ok(view.find({ text: '跳过' }))
  assert.ok(view.find({ text: '标记位置已存在' }))
  assert.ok(view.find({ text: '缺少 SOUL.md' }))
  const confirm = view.find({ role: 'button', text: /确认写入/ })
  assert.equal(confirm?.text, '确认写入 2 个 bot')
  assert.ok(confirm?.disabled)
  const ack = view.find({ type: 'Checkbox', label: '已看过提示' })
  assert.ok(ack)
  assert.equal(view.find({ type: 'CodeView' })?.props.code, longBlock)
  await view.toggle({ type: 'Checkbox', label: '已看过提示' })
  assert.equal(view.find({ type: 'CodeView' })?.props.code, longBlock)
  assert.ok(!view.find({ role: 'button', text: '确认写入 2 个 bot' })?.disabled)

  await view.press({ role: 'button', text: '确认写入 2 个 bot' })
  assert.deepEqual(backend.state.applyInputs, [{ previewId: 'pv-1', acknowledged: true }])
  assert.equal(view.find({ type: 'CodeView' }), null)
  assert.ok(view.find({ text: '写入结果' }))
  assert.ok(
    view.find({
      text: '合计 4 个 bot：已新增 1 · 已替换 1 · 已是最新 1 · 已跳过 1 · 失败 0'
    })
  )
  assert.ok(view.find({ text: '已新增' }))
  assert.ok(view.find({ text: '已替换' }))
  assert.ok(view.find({ text: '已是最新' }))
  assert.ok(view.find({ text: '已跳过' }))
  assert.ok(view.find({ role: 'button', text: '撤销这次写入' }))

  await view.press({ role: 'button', text: '撤销这次写入' })
  assert.equal(backend.state.undoCalls, 1)
  assert.deepEqual(backend.state.calls[backend.state.calls.length - 1], {
    name: 'undo',
    input: {}
  })
  assert.ok(view.find({ text: '撤销结果' }))
  assert.ok(view.find({ text: '合计 3 个 bot：已恢复 1 · 已跳过 1 · 失败 1' }))
  assert.ok(view.find({ text: '已恢复' }))
  assert.ok(view.find({ text: '写入后文件又被修改' }))
  assert.ok(view.find({ text: '备份不可读' }))
  assert.ok(view.find({ text: /撤销完成，部分 bot 已跳过/ }))
  assert.equal(view.find({ role: 'button', text: '撤销这次写入' }), null)
  assertClean(view)
})

test('无提示预览可直接确认，预览失效或写入失败会清除预览并提示中文错误', async () => {
  const { view, backend } = await open({
    bots: [{ id: 'bot-1', name: '小助手' }],
    preview: () => ({
      previewId: 'pv-ok',
      expiresAt: Date.now() + 600000,
      block: '<!-- orca-bot-rules:begin -->\n## 公共规则\n\n### 1. 回复先给结论\n结论。\n<!-- orca-bot-rules:end -->',
      warnings: [],
      rows: [{ id: 'bot-1', name: '小助手', status: 'add' }]
    }),
    errors: { apply: new Error('预览已过期，请重新预览。') }
  })
  await view.select({ type: 'Tabs' }, 'sync')
  await view.press({ role: 'button', text: '读取本机 bot' })
  await view.toggle({ type: 'Checkbox', label: '小助手' })
  await view.press({ role: 'button', text: '生成预览' })
  assert.equal(view.find({ type: 'Checkbox', label: '已看过提示' }), null)
  const confirm = view.find({ role: 'button', text: '确认写入 1 个 bot' })
  assert.ok(confirm && !confirm.disabled)
  await view.press({ role: 'button', text: '确认写入 1 个 bot' })
  assert.equal(backend.state.applyInputs.length, 1)
  assert.deepEqual(backend.state.applyInputs[0], { previewId: 'pv-ok', acknowledged: true })
  assert.ok(view.find({ text: '预览已过期，请重新预览。' }))
  assert.ok(view.find({ text: /写入失败/ }))
  assert.equal(view.find({ type: 'CodeView' }), null)
  assert.equal(view.find({ role: 'button', text: /确认写入/ }), null)
  assertClean(view)
})

test('后台读取错误显示中文提示，重试后可恢复', async () => {
  let loadAttempts = 0
  const { view, backend } = await open({
    errors: {
      load: () => {
        loadAttempts += 1
        return loadAttempts === 1 ? hostError('unavailable') : undefined
      }
    }
  })
  assert.ok(view.find({ text: /读取失败/ }))
  assert.ok(view.find({ text: /后台程序暂时无法连接，请稍后重试。/ }))
  await view.press({ role: 'button', text: '重试' })
  assert.equal(loadAttempts, 2)
  assert.ok(view.find({ text: '回复先给结论' }))
  assert.equal(backend.state.calls.filter((call) => call.name === 'load').length, 2)
  assertClean(view)
})

test('读取 bot 失败显示中文错误，源稿仍可继续编辑', async () => {
  const { view } = await open({
    bots: defaultBots,
    errors: { listBots: hostError('unavailable') }
  })
  await view.select({ type: 'Tabs' }, 'sync')
  await view.press({ role: 'button', text: '读取本机 bot' })
  assert.ok(view.find({ text: /后台程序暂时无法连接，请稍后重试。/ }))
  assert.ok(view.find({ text: /读取失败/ }))
  assert.ok(view.find({ role: 'button', text: '读取本机 bot' }))
  await view.select({ type: 'Tabs' }, 'rules')
  assert.ok(view.find({ text: '回复先给结论' }))
  assertClean(view)
})

test('长公共段完整显示不截断，不触发组件上限', async () => {
  const blockText =
    '<!-- orca-bot-rules:begin -->\n## 公共规则\n\n### 1. 长规则\n' +
    '规'.repeat(39500) +
    '\n<!-- orca-bot-rules:end -->'
  const longRules: Rule[] = [
    { id: 'long-1', title: '长规则', body: '规'.repeat(4000) },
    ...builtIn
  ]
  const { view } = await open({
    rules: longRules,
    bots: [{ id: 'bot-1', name: '小助手' }],
    preview: () => ({
      previewId: 'pv-long',
      expiresAt: Date.now() + 600000,
      block: blockText,
      warnings: [],
      rows: [{ id: 'bot-1', name: '小助手', status: 'add' }]
    })
  })
  await view.select({ type: 'Tabs' }, 'sync')
  await view.press({ role: 'button', text: '读取本机 bot' })
  await view.toggle({ type: 'Checkbox', label: '小助手' })
  await view.press({ role: 'button', text: '生成预览' })
  const codeView = view.find({ type: 'CodeView' })
  assert.ok(codeView)
  assert.equal(codeView?.props.code, blockText)
  assert.equal(String(codeView?.props.code).length, blockText.length)
  assertClean(view)
})

test('被阻止的超长公共段不会触发组件上限', async () => {
  const hugeBlock =
    '<!-- orca-bot-rules:begin -->\n## 公共规则\n\n' +
    '长'.repeat(70000) +
    '\n<!-- orca-bot-rules:end -->'
  const { view } = await open({
    bots: [{ id: 'bot-1', name: '小助手' }],
    preview: () => ({
      previewId: '',
      expiresAt: Date.now() + 600000,
      block: hugeBlock,
      warnings: [
        { message: '公共段超过 40000 字上限（当前 70040 字）', blocking: true }
      ],
      rows: [{ id: 'bot-1', name: '小助手', status: 'skip', reason: '预览被阻止' }]
    })
  })
  await view.select({ type: 'Tabs' }, 'sync')
  await view.press({ role: 'button', text: '读取本机 bot' })
  await view.toggle({ type: 'Checkbox', label: '小助手' })
  await view.press({ role: 'button', text: '生成预览' })
  assert.ok(view.find({ text: /公共段超过 40000 字上限/ }))
  assert.ok(view.find({ text: /面板内无法完整显示/ }))
  assert.equal(view.find({ type: 'CodeView' }), null)
  assertClean(view)
})

test('删掉全部规则并保存后重开保持空原稿，不自动恢复示例', async () => {
  const { view, backend } = await open({
    rules: [{ id: 'only-1', title: '唯一规则', body: '唯一正文。' }]
  })
  await view.press({ role: 'button', text: '删除' })
  await view.press({ role: 'button', text: '确认删除' })
  assert.ok(view.find({ text: /还没有规则/ }))
  await view.press({ role: 'button', text: '保存原稿' })
  assert.equal(backend.state.saveInputs.length, 1)
  assert.deepEqual(backend.state.saveInputs[0].rules, [])
  assert.ok(view.find({ text: /原稿已保存/ }))
  assert.equal(view.find({ text: '唯一规则' }), null)

  const persistedPlugin = { ...view.persisted.plugin }
  await view.unmount()
  mounted = undefined
  const reopened = await mountTestPanel({
    requests: backend.requests,
    persisted: { plugin: persistedPlugin }
  })
  mounted = reopened
  assert.ok(reopened.find({ text: /还没有规则/ }))
  assert.equal(reopened.find({ text: '回复先给结论' }), null)
  await reopened.select({ type: 'Tabs' }, 'sync')
  assert.ok(reopened.find({ text: /还没有可同步的规则/ }))
  assert.equal(reopened.find({ role: 'button', text: '生成预览' }), null)
  assertClean(reopened)
})

test('删空全部规则并保存后，同步页仍显示撤销按钮且撤销结果可见', async () => {
  const { view, backend } = await open({
    rules: [{ id: 'only-1', title: '唯一规则', body: '唯一正文。' }],
    canUndo: true,
    bots: [{ id: 'bot-1', name: '小助手' }],
    undo: () => ({
      rows: [{ id: 'bot-1', name: '小助手', status: 'restored' }],
      canUndo: false
    })
  })
  await view.press({ role: 'button', text: '删除' })
  await view.press({ role: 'button', text: '确认删除' })
  await view.press({ role: 'button', text: '保存原稿' })
  assert.deepEqual(backend.state.saveInputs[0].rules, [])
  assert.ok(view.find({ text: /原稿已保存/ }))

  await view.select({ type: 'Tabs' }, 'sync')
  assert.ok(view.find({ text: /还没有可同步的规则/ }))
  assert.ok(view.find({ role: 'button', text: '撤销这次写入' }))

  const persistedPlugin = { ...view.persisted.plugin }
  await view.unmount()
  mounted = undefined
  const reopened = await mountTestPanel({
    requests: backend.requests,
    persisted: { plugin: persistedPlugin }
  })
  mounted = reopened
  await reopened.select({ type: 'Tabs' }, 'sync')
  assert.ok(reopened.find({ text: /还没有可同步的规则/ }))
  assert.ok(reopened.find({ role: 'button', text: '撤销这次写入' }))

  await reopened.press({ role: 'button', text: '撤销这次写入' })
  assert.equal(backend.state.undoCalls, 1)
  assert.ok(reopened.find({ text: '撤销结果' }))
  assert.ok(reopened.find({ text: '合计 1 个 bot：已恢复 1 · 已跳过 0 · 失败 0' }))
  assert.ok(reopened.find({ text: '已恢复' }))
  assert.equal(reopened.find({ role: 'button', text: '撤销这次写入' }), null)
  assertClean(reopened)
})

test('重开后可以从原稿状态撤销最近一次写入', async () => {
  const { view, backend } = await open({
    canUndo: true,
    bots: [{ id: 'bot-1', name: '小助手' }],
    undo: () => ({
      rows: [{ id: 'bot-1', name: '小助手', status: 'restored' }],
      canUndo: false
    })
  })
  await view.select({ type: 'Tabs' }, 'sync')
  assert.ok(view.find({ role: 'button', text: '撤销这次写入' }))
  await view.press({ role: 'button', text: '撤销这次写入' })
  assert.equal(backend.state.undoCalls, 1)
  assert.ok(view.find({ text: '撤销结果' }))
  assert.ok(view.find({ text: '合计 1 个 bot：已恢复 1 · 已跳过 0 · 失败 0' }))
  assert.equal(view.find({ role: 'button', text: '撤销这次写入' }), null)
  assertClean(view)
})

test('新建规则后标题和正文编辑框直接出现在新建按钮下方，保存和放弃都按本地草稿处理', async () => {
  const { view, backend } = await open()
  const buttonOrder = view.orderOf({ role: 'button', text: '新建规则' })
  await view.press({ role: 'button', text: '新建规则' })
  const titleOrder = view.orderOf({ type: 'Input', label: '规则标题' })
  const bodyOrder = view.orderOf({ type: 'Textarea', label: '规则正文' })
  const existingOrder = view.orderOf({ text: '回复先给结论' })
  assert.ok(buttonOrder >= 0)
  assert.ok(titleOrder > buttonOrder)
  assert.ok(bodyOrder > titleOrder)
  assert.ok(existingOrder > bodyOrder)
  assert.ok(view.find({ text: '有未保存修改' }))
  const draft = view.state().draftRules
  assert.ok(draft)
  assert.equal(draft[0].title, '')
  assert.equal(draft[1].title, '回复先给结论')
  assert.equal(backend.state.saveInputs.length, 0)

  await view.type({ type: 'Input', label: '规则标题' }, '新建标题')
  await view.type({ type: 'Textarea', label: '规则正文' }, '新建正文')
  const persistedDraft = view.persisted.plugin[UI_DRAFT_KEY] as Rule[]
  assert.equal(persistedDraft[0].title, '新建标题')

  await view.press({ role: 'button', text: '放弃修改' })
  assert.equal(view.find({ type: 'Input', label: '规则标题' }), null)
  assert.equal(view.state().draftRules, null)
  assert.equal(view.state().savedRules.length, 3)
  assert.equal(view.find({ text: '新建标题' }), null)
  assert.equal(backend.state.saveInputs.length, 0)

  await view.press({ role: 'button', text: '新建规则' })
  await view.type({ type: 'Input', label: '规则标题' }, '新建标题')
  await view.type({ type: 'Textarea', label: '规则正文' }, '新建正文')
  await view.press({ role: 'button', text: '保存原稿' })
  assert.equal(backend.state.saveInputs.length, 1)
  assert.equal(backend.state.saveInputs[0].rules.length, 4)
  assert.equal(backend.state.saveInputs[0].rules[0].title, '新建标题')
  assert.equal(view.state().draftRules, null)
  assertClean(view)
})

test('规则原稿拖动只改草稿，放弃还原，保存后才按新顺序重读，且不影响同步页排序', async () => {
  const { view, backend } = await open({ bots: defaultBots })
  assert.equal(view.findAll({ role: 'button', text: '上移' }).length, 0)
  assert.equal(view.findAll({ role: 'button', text: '下移' }).length, 0)
  const handles = view.findAll({ role: 'button', label: /^拖动排序：/ })
  assert.equal(handles.length, 3)
  assert.match(String(handles[0].props['aria-label']), /回复先给结论/)

  // Non-adjacent forward move: first rule to the end with the keyboard handle.
  await view.pressKey({ role: 'button', label: /第 1 条「回复先给结论」/ }, 'ArrowDown')
  await view.pressKey({ role: 'button', label: /第 2 条「回复先给结论」/ }, 'ArrowDown')
  const draft = view.state().draftRules
  assert.ok(draft)
  assert.deepEqual(
    draft.map((rule) => rule.title),
    ['改动前先说明', '完成后说明结果', '回复先给结论']
  )
  assert.ok(view.find({ text: '有未保存修改' }))
  assert.equal(backend.state.saveInputs.length, 0)
  const persistedDraft = view.persisted.plugin[UI_DRAFT_KEY] as Rule[]
  assert.deepEqual(
    persistedDraft.map((rule) => rule.title),
    ['改动前先说明', '完成后说明结果', '回复先给结论']
  )

  // The sync tab keeps its own order and has no up/down buttons.
  await view.select({ type: 'Tabs' }, 'sync')
  assert.equal(view.findAll({ role: 'button', text: '上移' }).length, 0)
  assert.equal(view.findAll({ role: 'button', text: '下移' }).length, 0)
  assert.deepEqual(view.state().syncOrder, ['builtin-1', 'builtin-2', 'builtin-3'])
  assert.deepEqual(view.state().selectedRuleIds, ['builtin-1', 'builtin-2', 'builtin-3'])

  // Discard restores the saved manuscript order and clears the draft.
  await view.select({ type: 'Tabs' }, 'rules')
  await view.press({ role: 'button', text: '放弃修改' })
  assert.equal(view.state().draftRules, null)
  assert.deepEqual(
    view.state().savedRules.map((rule) => rule.title),
    ['回复先给结论', '改动前先说明', '完成后说明结果']
  )
  assert.equal(view.persisted.plugin[UI_DRAFT_KEY], null)

  // Drag again, then save: the backend receives the new order and a fresh panel reads it.
  await view.pressKey({ role: 'button', label: /第 1 条「回复先给结论」/ }, 'ArrowDown')
  await view.pressKey({ role: 'button', label: /第 2 条「回复先给结论」/ }, 'ArrowDown')
  await view.press({ role: 'button', text: '保存原稿' })
  assert.equal(backend.state.saveInputs.length, 1)
  assert.deepEqual(
    backend.state.saveInputs[0].rules.map((rule) => rule.title),
    ['改动前先说明', '完成后说明结果', '回复先给结论']
  )
  assert.deepEqual(
    view.state().savedRules.map((rule) => rule.title),
    ['改动前先说明', '完成后说明结果', '回复先给结论']
  )
  assert.equal(view.state().draftRules, null)

  // Saving the manuscript does not reorder the sync tab's independent list.
  await view.select({ type: 'Tabs' }, 'sync')
  assert.deepEqual(view.state().syncOrder, ['builtin-1', 'builtin-2', 'builtin-3'])

  const persistedPlugin = { ...view.persisted.plugin }
  await view.unmount()
  mounted = undefined
  const reopened = await mountTestPanel({
    requests: backend.requests,
    persisted: { plugin: persistedPlugin }
  })
  mounted = reopened
  assert.deepEqual(
    reopened.state().savedRules.map((rule) => rule.title),
    ['改动前先说明', '完成后说明结果', '回复先给结论']
  )
  assert.equal(reopened.find({ text: '有未保存修改' }), null)
  assertClean(reopened)
})

test('同步页只能拖动本次选中的规则，拖动后预览按新顺序且旧预览失效，不改原稿和 bot 勾选', async () => {
  const { view, backend } = await open({ bots: defaultBots })
  await view.select({ type: 'Tabs' }, 'sync')
  await view.press({ role: 'button', text: '读取本机 bot' })
  await view.toggle({ type: 'Checkbox', label: '小助手' })
  await view.toggle({ type: 'Checkbox', label: '改动前先说明' })

  assert.equal(view.find({ role: 'button', label: /改动前先说明/ }), null)
  assert.equal(view.findAll({ role: 'button', label: /^拖动排序：/ }).length, 2)

  await view.press({ role: 'button', text: '生成预览' })
  assert.equal(backend.state.previewInputs.length, 1)
  assert.deepEqual(backend.state.previewInputs[0].ruleIds, ['builtin-1', 'builtin-3'])
  assert.ok(
    String(view.find({ type: 'CodeView' })?.props.code).includes('### 1. 回复先给结论')
  )

  // Drag selected rule 3 across the unselected rule 2 to the top.
  await view.pressKey({ role: 'button', label: /第 3 位「完成后说明结果」/ }, 'ArrowUp')
  await view.pressKey({ role: 'button', label: /第 2 位「完成后说明结果」/ }, 'ArrowUp')
  assert.equal(view.find({ type: 'CodeView' }), null)
  assert.deepEqual(view.state().syncOrder, ['builtin-3', 'builtin-1', 'builtin-2'])
  assert.deepEqual(
    view.state().savedRules.map((rule) => rule.title),
    ['回复先给结论', '改动前先说明', '完成后说明结果']
  )
  assert.equal(view.state().draftRules, null)
  assert.equal(view.state().selectedRuleIds.includes('builtin-2'), false)
  assert.equal(view.find({ type: 'Checkbox', label: '改动前先说明' }).props.checked, false)
  assert.equal(view.find({ type: 'Checkbox', label: '小助手' }).props.checked, true)

  await view.press({ role: 'button', text: '生成预览' })
  assert.equal(backend.state.previewInputs.length, 2)
  assert.deepEqual(backend.state.previewInputs[1].ruleIds, ['builtin-3', 'builtin-1'])
  assert.deepEqual(backend.state.previewInputs[1].botIds, ['bot-1'])
  const code = String(view.find({ type: 'CodeView' })?.props.code)
  assert.ok(code.includes('### 1. 完成后说明结果'))
  assert.ok(code.includes('### 2. 回复先给结论'))

  await view.select({ type: 'Tabs' }, 'rules')
  assert.equal(view.state().draftRules, null)
  const first = view.orderOf({ text: '回复先给结论' })
  const second = view.orderOf({ text: '改动前先说明' })
  const third = view.orderOf({ text: '完成后说明结果' })
  assert.ok(first >= 0 && first < second && second < third)
  assertClean(view)
})
