import type { PanelActions, PanelState, RuleField } from './controller.ts'
import {
  countPreviewWrites,
  firstRuleError,
  hasBlockingWarning,
  nonBlockingWarnings,
  orderRules,
  RULE_BODY_MAX,
  RULE_TITLE_MAX,
  sameRules,
  selectedBotsInOrder,
  selectedRulesInOrder,
  statusLabel,
  statusTone,
  summarizeResult,
  validateRule
} from './helpers.ts'
import type {
  Bot,
  Notice,
  OperationResult,
  Row,
  Rule,
  Warning
} from './types.ts'

export type ViewEvent = {
  key?: string
  target?: { value?: string; checked?: boolean }
  currentTarget?: unknown
  preventDefault?: () => void
  stopPropagation?: () => void
}

export type ViewHandler = (event: ViewEvent) => unknown

export type ViewNode = {
  tag: string
  key?: string
  props: Record<string, unknown>
  on?: Partial<Record<'click' | 'input' | 'change' | 'keydown', ViewHandler>>
  children: ViewChild[]
}

export type ViewChild = ViewNode | string

export function h(
  tag: string,
  props: Record<string, unknown> = {},
  ...children: unknown[]
): ViewNode {
  const { key, on, ...rest } = props
  const flattened: ViewChild[] = []
  const append = (value: unknown): void => {
    if (value === null || value === undefined || value === false) return
    if (Array.isArray(value)) {
      for (const item of value) append(item)
      return
    }
    if (typeof value === 'string') {
      flattened.push(value)
      return
    }
    if (typeof value === 'number') {
      flattened.push(String(value))
      return
    }
    if (typeof value === 'object' && 'tag' in value && 'children' in value) {
      flattened.push(value as ViewNode)
    }
  }
  for (const child of children) append(child)
  return {
    tag,
    ...(key === undefined ? {} : { key: String(key) }),
    props: rest,
    ...(on === undefined
      ? {}
      : { on: on as Partial<Record<'click' | 'input' | 'change' | 'keydown', ViewHandler>> }),
    children: flattened
  }
}

export function textContent(node: ViewChild): string {
  if (typeof node === 'string') return node
  let text = ''
  for (const child of node.children) text += textContent(child)
  return text
}

export function findTextNode(node: ViewChild, text: string): ViewNode | null {
  if (typeof node === 'string') return null
  if (textContent(node) === text) return node
  for (const child of node.children) {
    const found = findTextNode(child, text)
    if (found) return found
  }
  return null
}

function classNames(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(' ')
}

function badge(label: string, tone: string, key?: string): ViewNode {
  return h('span', { ...(key ? { key } : {}), class: `badge badge-${tone}` }, label)
}

function actionButton(
  label: string,
  options: {
    key?: string
    className?: string
    disabled?: boolean
    title?: string
    ariaLabel?: string
    onClick: () => unknown
  }
): ViewNode {
  return h(
    'button',
    {
      ...(options.key ? { key: options.key } : {}),
      type: 'button',
      class: classNames('button', options.className),
      disabled: Boolean(options.disabled),
      ...(options.title ? { title: options.title } : {}),
      ...(options.ariaLabel ? { 'aria-label': options.ariaLabel } : {}),
      on: { click: () => options.onClick() }
    },
    label
  )
}

function noticeView(notice: Notice | null): ViewNode | null {
  if (!notice) return null
  return h(
    'div',
    { key: 'notice', class: `callout tone-${notice.tone}`, role: 'group' },
    notice.title ? h('div', { key: 'notice-title', class: 'callout-title' }, notice.title) : null,
    h('div', { key: 'notice-body', class: 'callout-body' }, notice.message)
  )
}

function warningsCallout(
  key: string,
  warnings: readonly Warning[],
  title?: string
): ViewNode | null {
  if (warnings.length === 0) return null
  const blocking = warnings.some((warning) => warning.blocking)
  return h(
    'div',
    { key, class: `callout tone-${blocking ? 'danger' : 'warning'}` },
    h('div', { key: 'warnings-title', class: 'callout-title' }, title ?? (blocking ? '无法写入' : '请留意提示')),
    ...warnings.map((warning, index) =>
      h(
        'div',
        {
          key: `warning-${index}`,
          class: classNames('callout-text', warning.blocking ? 'danger-text' : '')
        },
        warning.blocking ? `阻止：${warning.message}` : warning.message
      )
    )
  )
}

function resultRowList(rows: readonly Row[], context: 'preview' | 'result', key: string): ViewNode {
  return h(
    'div',
    { key, class: 'row-list' },
    ...rows.map((row, index) =>
      h(
        'div',
        { key: `${context}-row-${index}`, class: 'card result-row' },
        h(
          'div',
          { key: 'result-row-header', class: 'row justify-between align-center wrap' },
          h('span', { key: 'result-name', class: 'row-name' }, row.name.trim() || row.id),
          badge(statusLabel(row.status, context), statusTone(row.status), 'result-badge')
        ),
        row.reason
          ? h(
              'div',
              {
                key: 'result-reason',
                class: classNames('small', row.status === 'failed' ? 'danger-text' : 'muted')
              },
              row.reason
            )
          : null
      )
    )
  )
}

function dragHandle(
  kind: 'rules' | 'sync',
  rule: Rule,
  index: number,
  total: number,
  locked: boolean,
  actions: PanelActions
): ViewNode {
  const title = rule.title.trim() || '未命名规则'
  const label =
    kind === 'rules'
      ? `拖动排序：第 ${index + 1} 条「${title}」`
      : `拖动排序：第 ${index + 1} 位「${title}」`
  return h(
    'button',
    {
      key: 'drag-handle',
      type: 'button',
      class: 'drag-handle',
      disabled: locked,
      'data-drag-handle': kind,
      'data-rule-id': rule.id,
      'aria-label': label,
      title: '拖动排序；聚焦后可用上下方向键',
      on: {
        keydown: (event: ViewEvent) => {
          const key = event.key
          if (key !== 'ArrowUp' && key !== 'ArrowDown') return
          event.preventDefault?.()
          const target = key === 'ArrowUp' ? index - 1 : index + 1
          if (target < 0 || target >= total) return
          if (kind === 'rules') actions.moveDraftRule(rule.id, target)
          else actions.moveSyncRule(rule.id, target)
        }
      }
    },
    h('span', { 'aria-hidden': 'true' }, '⋮⋮')
  )
}

function ruleCard(
  rule: Rule,
  index: number,
  state: PanelState,
  actions: PanelActions,
  locked: boolean
): ViewNode {
  const editing = state.editingId === rule.id
  const pendingDelete = state.pendingDeleteId === rule.id
  const errors = editing ? validateRule(rule) : {}
  const titleError = errors.title
  const bodyError = errors.body
  const total = (state.draftRules ?? state.savedRules).length

  const headerActions = editing
    ? actionButton('完成编辑', {
        key: 'finish-edit',
        className: 'primary xs',
        disabled: locked,
        onClick: actions.finishEdit
      })
    : h(
        'div',
        { key: 'rule-actions', class: 'actions' },
        actionButton('编辑', {
          key: 'edit',
          className: 'outline xs',
          disabled: locked,
          onClick: () => actions.startEdit(rule.id)
        }),
        actionButton('复制', {
          key: 'duplicate',
          className: 'outline xs',
          disabled: locked,
          onClick: () => actions.duplicateRule(rule.id)
        }),
        actionButton('删除', {
          key: 'delete',
          className: 'outline danger-outline xs',
          disabled: locked,
          onClick: () => actions.requestDelete(rule.id)
        })
      )

  const deleteConfirm = pendingDelete
    ? h(
        'div',
        { key: 'delete-confirm', class: 'callout tone-danger' },
        h('div', { key: 'delete-title', class: 'callout-title' }, '确认删除'),
        h(
          'div',
          { key: 'delete-body', class: 'callout-body' },
          `确定删除「${rule.title.trim() || '未命名规则'}」吗？保存原稿前仍可放弃修改。`
        ),
        h(
          'div',
          { key: 'delete-actions', class: 'actions' },
          actionButton('确认删除', {
            key: 'confirm-delete',
            className: 'danger xs',
            disabled: locked,
            onClick: () => actions.confirmDelete(rule.id)
          }),
          actionButton('取消', {
            key: 'cancel-delete',
            className: 'ghost xs',
            disabled: locked,
            onClick: actions.cancelDelete
          })
        )
      )
    : null

  const editor = editing
    ? h(
        'div',
        { key: 'rule-editor', class: 'field-stack' },
        h(
          'div',
          { key: 'title-field', class: 'field' },
          h('label', { key: 'title-label', class: 'field-label' }, '规则标题'),
          h('input', {
            key: 'title-input',
            type: 'text',
            class: classNames('input', titleError ? 'invalid' : ''),
            'aria-label': '规则标题',
            value: rule.title,
            placeholder: '最多 60 字',
            maxlength: RULE_TITLE_MAX,
            disabled: locked,
            on: {
              input: (event: ViewEvent) =>
                actions.changeRuleField(rule.id, 'title', String(event.target?.value ?? ''))
            }
          }),
          titleError
            ? h('span', { key: 'title-message', class: 'field-error danger-text' }, titleError)
            : h(
                'span',
                { key: 'title-message', class: 'field-count muted small' },
                `标题 ${rule.title.length}/${RULE_TITLE_MAX} 字`
              )
        ),
        h(
          'div',
          { key: 'body-field', class: 'field' },
          h('label', { key: 'body-label', class: 'field-label' }, '规则正文'),
          h('textarea', {
            key: 'body-input',
            class: classNames('input textarea', bodyError ? 'invalid' : ''),
            'aria-label': '规则正文',
            value: rule.body,
            placeholder: '最多 4000 字；不要包含插件标记文字',
            rows: 8,
            maxlength: RULE_BODY_MAX,
            disabled: locked,
            on: {
              input: (event: ViewEvent) =>
                actions.changeRuleField(rule.id, 'body', String(event.target?.value ?? ''))
            }
          }),
          bodyError
            ? h('span', { key: 'body-message', class: 'field-error danger-text' }, bodyError)
            : h(
                'span',
                { key: 'body-message', class: 'field-count muted small' },
                `正文 ${rule.body.length}/${RULE_BODY_MAX} 字`
              )
        ),
        h(
          'div',
          { key: 'edit-hint', class: 'muted small' },
          '修改会自动保存在本机草稿；记得点上方「保存原稿」。'
        )
      )
    : h(
        'div',
        { key: 'rule-view', class: 'rule-view' },
        h(
          'div',
          { key: 'rule-view-title', class: 'rule-title' },
          rule.title.trim() || '（未填写标题）'
        ),
        h(
          'div',
          { key: 'rule-view-body', class: classNames('rule-body', rule.body.trim() ? '' : 'muted') },
          rule.body.trim() ? rule.body : '（未填写正文）'
        )
      )

  return h(
    'section',
    {
      key: `rule-${rule.id}`,
      class: classNames('card rule-card', editing ? 'is-editing' : ''),
      'data-sort-item': rule.id,
      'data-rule-id': rule.id
    },
    h(
      'div',
      { key: 'rule-header', class: 'row justify-between align-center wrap' },
      h(
        'div',
        { key: 'rule-heading', class: 'row align-center' },
        dragHandle('rules', rule, index, total, locked, actions),
        h('span', { key: 'rule-index', class: 'rule-index' }, `第 ${index + 1} 条`)
      ),
      headerActions
    ),
    deleteConfirm,
    editor
  )
}

function rulesTab(state: PanelState, actions: PanelActions, locked: boolean): ViewNode {
  const saved = state.savedRules
  const draft = state.draftRules
  const dirty = draft !== null && !sameRules(draft, saved)
  const rules = draft ?? saved
  const warnings = state.savedWarnings
  const saving = state.busy === 'save'

  return h(
    'div',
    { key: 'tab-rules', class: 'tab-panel', role: 'tabpanel', 'aria-label': '规则原稿' },
    noticeView(state.notice),
    h(
      'section',
      { key: 'toolbar', class: 'section' },
      h(
        'div',
        { key: 'toolbar-row', class: 'row justify-between align-center wrap' },
        badge(dirty ? '有未保存修改' : '已保存', dirty ? 'warning' : 'success', 'saved-badge'),
        h(
          'div',
          { key: 'toolbar-actions', class: 'actions' },
          actionButton('新建规则', {
            key: 'add-rule',
            className: 'outline sm',
            disabled: locked,
            onClick: actions.addRule
          }),
          actionButton(saving ? '正在保存…' : '保存原稿', {
            key: 'save-manuscript',
            className: 'primary sm',
            disabled: locked,
            onClick: actions.saveManuscript
          }),
          dirty
            ? actionButton('放弃修改', {
                key: 'discard-draft',
                className: 'ghost sm',
                disabled: locked,
                onClick: actions.discardDraft
              })
            : null
        )
      ),
      h(
        'p',
        { key: 'toolbar-hint', class: 'hint muted small' },
        '草稿自动保存在本机；「保存原稿」只更新规则原稿，不会写入任何 bot。'
      ),
      dirty
        ? h(
            'div',
            {
              key: 'dirty-callout',
              class: 'callout tone-warning',
              role: 'group'
            },
            h('div', { key: 'dirty-title', class: 'callout-title' }, '有未保存的修改'),
            h(
              'div',
              { key: 'dirty-body', class: 'callout-body' },
              '关闭侧栏后草稿仍在；要生成预览，请先保存原稿。'
            )
          )
        : null,
      !dirty && warnings.length > 0
        ? warningsCallout('saved-warnings', warnings, '原稿提示')
        : null
    ),
    rules.length === 0
      ? h(
          'div',
          { key: 'rules-empty', class: 'empty-state' },
          h('div', { key: 'empty-title', class: 'empty-title' }, '还没有规则'),
          h(
            'div',
            { key: 'empty-desc', class: 'empty-desc muted' },
            '点「新建规则」开始写规则原稿。保存后就能在同步页勾选使用。'
          )
        )
      : h(
          'div',
          { key: 'rules-list', class: 'sort-list', 'data-sort-list': 'rules' },
          ...rules.map((rule, index) => ruleCard(rule, index, state, actions, locked))
        )
  )
}

function emptySyncTab(
  state: PanelState,
  actions: PanelActions,
  locked: boolean,
  dirty: boolean,
  dirtyCallout: ViewNode
): ViewNode {
  return h(
    'div',
    { key: 'tab-sync', class: 'tab-panel', role: 'tabpanel', 'aria-label': '同步到本机 bot' },
    noticeView(state.notice),
    dirty
      ? dirtyCallout
      : h(
          'div',
          { key: 'sync-empty', class: 'empty-state' },
          h('div', { key: 'sync-empty-title', class: 'empty-title' }, '还没有可同步的规则'),
          h(
            'div',
            { key: 'sync-empty-desc', class: 'empty-desc muted' },
            '请先到「规则原稿」新建并保存至少一条规则。'
          ),
          h(
            'div',
            { key: 'sync-empty-action', class: 'actions' },
            actionButton('去规则原稿', {
              key: 'go-rules',
              className: 'outline sm',
              disabled: locked,
              onClick: () => actions.switchTab('rules')
            })
          )
        ),
    resultSection(state.operationResult),
    undoSection(state.canUndo, state.busy, locked, actions)
  )
}

function resultSection(result: OperationResult | null): ViewNode | null {
  if (!result) return null
  return h(
    'section',
    { key: 'result', class: 'section' },
    h(
      'h3',
      { key: 'result-heading', class: 'section-title' },
      result.kind === 'undo' ? '撤销结果' : '写入结果'
    ),
    h(
      'p',
      { key: 'result-summary', class: 'muted small' },
      summarizeResult(result.rows, result.kind)
    ),
    resultRowList(result.rows, 'result', 'result-rows')
  )
}

function undoSection(
  canUndo: boolean,
  busy: string,
  locked: boolean,
  actions: PanelActions
): ViewNode | null {
  if (!canUndo) return null
  return h(
    'section',
    { key: 'undo', class: 'card section' },
    h('div', { key: 'undo-title', class: 'rule-title' }, '最近一次写入可以撤销'),
    h(
      'p',
      { key: 'undo-desc', class: 'muted small' },
      '只有写入后没再被改过的 bot 才会恢复写入前的备份；改过的会跳过并说明。备份最多保留最近 20 批；空间不足时会提前淘汰旧批次。'
    ),
    h(
      'div',
      { key: 'undo-actions', class: 'actions' },
      actionButton(busy === 'undo' ? '正在撤销…' : '撤销这次写入', {
        key: 'undo-button',
        className: 'outline danger-outline sm',
        disabled: locked,
        onClick: actions.undoWrite
      })
    )
  )
}

function syncRuleCard(
  rule: Rule,
  index: number,
  total: number,
  checked: boolean,
  locked: boolean,
  actions: PanelActions
): ViewNode {
  const label = rule.title.trim() || '未命名规则'
  return h(
    'section',
    {
      key: `sync-rule-${rule.id}`,
      class: 'card sync-rule-card',
      'data-sort-item': rule.id,
      'data-rule-id': rule.id
    },
    h(
      'label',
      { key: 'sync-checkbox-label', class: 'checkbox-row' },
      h('input', {
        key: 'sync-checkbox',
        type: 'checkbox',
        'aria-label': label,
        checked,
        disabled: locked,
        on: {
          change: (event: ViewEvent) =>
            actions.toggleRuleSelection(rule.id, Boolean(event.target?.checked))
        }
      }),
      h('span', { key: 'sync-checkbox-text', class: 'checkbox-label' }, label)
    ),
    h(
      'div',
      { key: 'sync-order-row', class: 'row justify-between align-center wrap' },
      h('span', { key: 'sync-order-label', class: 'muted small' }, `写入顺序 ${index + 1}`),
      checked ? dragHandle('sync', rule, index, total, locked, actions) : null
    )
  )
}

function botsSection(
  state: PanelState,
  actions: PanelActions,
  locked: boolean,
  bots: readonly Bot[],
  botsLoaded: boolean,
  selectedBotIds: readonly string[],
  orderedSelectedBots: readonly string[],
  busy: string
): ViewNode {
  const availableBots = bots.filter((bot) => !bot.disabledReason).length
  const disabledBots = bots.length - availableBots
  let body: ViewNode
  if (!botsLoaded) {
    body = h(
      'div',
      { key: 'bots-unloaded', class: 'callout tone-neutral', role: 'group' },
      h('div', { key: 'bots-unloaded-title', class: 'callout-title' }, '尚未读取本机 bot'),
      h(
        'div',
        { key: 'bots-unloaded-body', class: 'callout-body' },
        '点上方「读取本机 bot」查看可同步的 bot。读取名单不会写入任何文件。'
      )
    )
  } else if (bots.length === 0) {
    body = h(
      'div',
      { key: 'bots-empty', class: 'callout tone-neutral', role: 'group' },
      h('div', { key: 'bots-empty-title', class: 'callout-title' }, '没有找到本机 bot'),
      h(
        'div',
        { key: 'bots-empty-body', class: 'callout-body' },
        'Orca 当前没有管理可读取的 bot。请确认后点「刷新列表」重新读取。'
      )
    )
  } else {
    body = h(
      'div',
      { key: 'bots-list', class: 'row-list' },
      ...bots.map((bot) => {
        const unavailable = Boolean(bot.disabledReason)
        const checked = !unavailable && selectedBotIds.includes(bot.id)
        const label = bot.name.trim() || bot.id
        const description = unavailable
          ? `编号 ${bot.id} · 不可用：${bot.disabledReason}`
          : `编号 ${bot.id}`
        return h(
          'div',
          { key: `bot-${bot.id}`, class: 'card bot-card' },
          h(
            'label',
            { key: 'bot-checkbox-label', class: 'checkbox-row' },
            h('input', {
              key: 'bot-checkbox',
              type: 'checkbox',
              'aria-label': label,
              description,
              checked,
              disabled: locked || unavailable,
              on: {
                change: (event: ViewEvent) =>
                  actions.toggleBotSelection(bot.id, Boolean(event.target?.checked))
              }
            }),
            h(
              'span',
              { key: 'bot-checkbox-text', class: 'checkbox-text' },
              h('span', { key: 'bot-label', class: 'checkbox-label' }, label),
              h('span', { key: 'bot-desc', class: 'checkbox-desc muted small' }, description)
            )
          )
        )
      })
    )
  }
  return h(
    'section',
    { key: 'bots', class: 'section' },
    h(
      'div',
      { key: 'bots-header', class: 'row justify-between align-center wrap' },
      h('h3', { key: 'bots-heading', class: 'section-title' }, '本机 bot'),
      actionButton(busy === 'bots' ? '正在读取…' : botsLoaded ? '刷新列表' : '读取本机 bot', {
        key: 'refresh-bots',
        className: 'outline xs',
        disabled: locked,
        onClick: actions.refreshBotList
      })
    ),
    h(
      'p',
      { key: 'bots-hint', class: 'hint muted small' },
      '只读取本机 Orca 当前资料里的 bot 名单；点击按钮才会读取，初次打开不会自动扫描。名单和写入目录跟随当前资料，切换资料或档案后会拒绝操作并提示。没有或读不到 SOUL.md 的 bot 会置灰。'
    ),
    body,
    botsLoaded && bots.length > 0
      ? h(
          'p',
          { key: 'bots-count', class: 'muted small' },
          `可用 ${availableBots} 个 · 置灰 ${disabledBots} 个 · 已选 ${orderedSelectedBots.length} 个`
        )
      : null
  )
}

function previewSection(
  state: PanelState,
  actions: PanelActions,
  locked: boolean,
  dirty: boolean,
  hasRuleSelection: boolean,
  hasBotSelection: boolean
): ViewNode {
  const preview = state.preview
  const acknowledged = state.acknowledged
  const busy = state.busy
  const previewDisabled =
    locked || dirty || !hasRuleSelection || !hasBotSelection || !state.botsLoaded
  const blockingPreview = preview
    ? hasBlockingWarning(preview.warnings) || preview.previewId.length === 0
    : false
  const previewWarningList = preview ? nonBlockingWarnings(preview.warnings) : []
  const writeCount = preview ? countPreviewWrites(preview.rows) : 0
  const confirming = busy === 'apply'

  const previewBox = preview
    ? h(
        'div',
        { key: 'preview-box', class: 'card preview-box' },
        !blockingPreview
          ? h(
              'p',
              { key: 'preview-ttl', class: 'muted small' },
              '预览有效 10 分钟；过期后请重新生成预览。'
            )
          : null,
        blockingPreview
          ? h(
              'div',
              { key: 'preview-blocked', class: 'callout tone-danger', role: 'group' },
              h('div', { key: 'preview-blocked-title', class: 'callout-title' }, '无法写入'),
              ...preview.warnings
                .filter((warning) => warning.blocking)
                .map((warning, index) =>
                  h(
                    'div',
                    { key: `blocking-${index}`, class: 'callout-text danger-text' },
                    warning.message
                  )
                ),
              preview.warnings.some((warning) => warning.blocking)
                ? null
                : h(
                    'div',
                    { key: 'blocking-fallback', class: 'callout-text' },
                    '当前预览不能用于写入，请调整后重新生成预览。'
                  ),
              h(
                'div',
                { key: 'blocking-next', class: 'callout-text' },
                '请取消勾选或修改有问题的规则，再重新生成预览。'
              )
            )
          : null,
        previewWarningList.length > 0
          ? warningsCallout(
              'preview-warnings',
              previewWarningList,
              blockingPreview ? '其他提示' : '请留意提示'
            )
          : null,
        preview.block
          ? h(
              'div',
              { key: 'preview-block-wrap', class: 'stack' },
              h(
                'div',
                { key: 'preview-block-label', class: 'rule-title small' },
                blockingPreview
                  ? '公共段内容（当前被阻止，不会写入）'
                  : '将要写入的完整公共段'
              ),
              preview.block.length > 60000
                ? h(
                    'p',
                    { key: 'preview-block-too-long', class: 'muted small' },
                    `公共段太长（${preview.block.length} 字符），面板内无法完整显示；请减少所选规则或缩短正文后重新预览。`
                  )
                : h(
                    'pre',
                    {
                      key: 'preview-code',
                      class: 'code-block',
                      'data-code-view': 'true',
                      tabindex: 0,
                      'aria-label': blockingPreview
                        ? '公共段内容（当前被阻止，不会写入）'
                        : '将要写入的完整公共段'
                    },
                    preview.block
                  )
            )
          : null,
        preview.rows.length > 0
          ? h(
              'div',
              { key: 'preview-rows-wrap', class: 'stack' },
              h('div', { key: 'preview-rows-title', class: 'rule-title small' }, '逐个 bot 的预览'),
              resultRowList(preview.rows, 'preview', 'preview-rows')
            )
          : null,
        !blockingPreview
          ? h(
              'div',
              { key: 'preview-confirm', class: 'stack' },
              previewWarningList.length > 0
                ? h(
                    'label',
                    { key: 'ack-row', class: 'checkbox-row' },
                    h('input', {
                      key: 'ack-checkbox',
                      type: 'checkbox',
                      'aria-label': '已看过提示',
                      description: '勾选后才能确认写入',
                      checked: acknowledged,
                      disabled: locked,
                      on: {
                        change: (event: ViewEvent) =>
                          actions.setAcknowledgement(Boolean(event.target?.checked))
                      }
                    }),
                    h(
                      'span',
                      { key: 'ack-text', class: 'checkbox-text' },
                      h('span', { key: 'ack-label', class: 'checkbox-label' }, '已看过提示'),
                      h(
                        'span',
                        { key: 'ack-desc', class: 'checkbox-desc muted small' },
                        '勾选后才能确认写入'
                      )
                    )
                  )
                : null,
              h(
                'div',
                { key: 'confirm-actions', class: 'actions' },
                actionButton(
                  confirming ? '正在写入…' : `确认写入 ${writeCount} 个 bot`,
                  {
                    key: 'confirm-write',
                    className: 'primary sm',
                    disabled:
                      locked ||
                      writeCount === 0 ||
                      (previewWarningList.length > 0 && !acknowledged),
                    onClick: actions.confirmWrite
                  }
                )
              ),
              writeCount === 0
                ? h(
                    'p',
                    { key: 'no-writes', class: 'muted small' },
                    '没有需要写入的 bot（都已是最新或会被跳过），无需确认写入。'
                  )
                : null,
              h(
                'p',
                { key: 'confirm-hint', class: 'muted small' },
                '确认后后台会逐个复核文件有没有在预览后变过；变过的 bot 会跳过。写入前先备份原文件。'
              ),
              h(
                'p',
                { key: 'capacity-hint', class: 'muted small' },
                '备份最多保留最近 20 批；空间不足时会提前淘汰旧批次，无法安全备份的 bot 会跳过、不写入；超大文件首次备份可能较慢。'
              )
            )
          : null
      )
    : null

  return h(
    'section',
    { key: 'preview', class: 'section' },
    h(
      'div',
      { key: 'preview-header', class: 'row justify-between align-center wrap' },
      h('h3', { key: 'preview-heading', class: 'section-title' }, '预览与确认'),
      preview && blockingPreview ? badge('已阻止', 'danger', 'preview-badge') : null,
      preview && !blockingPreview
        ? badge(
            previewWarningList.length > 0 ? '请先看提示' : '可以写入',
            previewWarningList.length > 0 ? 'warning' : 'success',
            'preview-badge'
          )
        : null
    ),
    h(
      'p',
      { key: 'preview-hint', class: 'hint muted small' },
      '预览不会写入任何文件。改动规则、顺序、勾选或刷新列表后需要重新预览。'
    ),
    h(
      'div',
      { key: 'preview-actions', class: 'actions' },
      actionButton(busy === 'preview' ? '正在生成预览…' : '生成预览', {
        key: 'generate-preview',
        className: 'primary sm',
        disabled: previewDisabled,
        onClick: actions.generatePreview
      })
    ),
    !dirty && !hasRuleSelection
      ? h('p', { key: 'need-rule', class: 'muted small' }, '请至少勾选一条规则。')
      : null,
    !dirty && !state.botsLoaded
      ? h(
          'p',
          { key: 'need-bots', class: 'muted small' },
          '请先点上方「读取本机 bot」并勾选可用的 bot。'
        )
      : null,
    !dirty && state.botsLoaded && !hasBotSelection
      ? h('p', { key: 'need-bot-selection', class: 'muted small' }, '请至少勾选一个可用的 bot。')
      : null,
    previewBox
  )
}

function syncTab(state: PanelState, actions: PanelActions, locked: boolean): ViewNode {
  const saved = state.savedRules
  const draft = state.draftRules
  const dirty = draft !== null && !sameRules(draft, saved)
  const order = state.syncOrder
  const orderedRules = orderRules(saved, order)
  const selectedRuleIds = selectedRulesInOrder(state.selectedRuleIds, saved, order)
  const bots = state.bots
  const botsLoaded = state.botsLoaded
  const selectedBotIds = state.selectedBotIds
  const orderedSelectedBots = selectedBotsInOrder(selectedBotIds, bots)
  const busy = state.busy
  const hasRuleSelection = selectedRuleIds.length > 0
  const hasBotSelection = orderedSelectedBots.length > 0

  const dirtyCallout = h(
    'div',
    { key: 'dirty-save', class: 'callout tone-warning', role: 'group' },
    h('div', { key: 'dirty-save-title', class: 'callout-title' }, '先保存原稿'),
    h(
      'div',
      { key: 'dirty-save-body', class: 'callout-body' },
      '规则原稿有未保存的修改，暂时不能预览。请先到「规则原稿」保存。'
    ),
    h(
      'div',
      { key: 'dirty-save-actions', class: 'actions' },
      actionButton('去保存原稿', {
        key: 'go-save',
        className: 'outline xs',
        disabled: locked,
        onClick: () => actions.switchTab('rules')
      })
    )
  )

  if (saved.length === 0) {
    return emptySyncTab(state, actions, locked, dirty, dirtyCallout)
  }

  return h(
    'div',
    { key: 'tab-sync', class: 'tab-panel', role: 'tabpanel', 'aria-label': '同步到本机 bot' },
    noticeView(state.notice),
    dirty ? dirtyCallout : null,
    h(
      'section',
      { key: 'selection', class: 'section' },
      h(
        'div',
        { key: 'selection-header', class: 'row justify-between align-center wrap' },
        h('h3', { key: 'selection-heading', class: 'section-title' }, '选择规则和顺序'),
        badge(
          `已选 ${selectedRuleIds.length}/${orderedRules.length} 条`,
          hasRuleSelection ? 'accent' : 'neutral',
          'selection-badge'
        )
      ),
      h(
        'p',
        { key: 'selection-hint', class: 'hint muted small' },
        '勾选本次要用的规则；拖动已勾选规则的把手调整顺序，顺序就是写入顺序。'
      ),
      h(
        'div',
        { key: 'sync-rules', class: 'sort-list', 'data-sort-list': 'sync' },
        ...orderedRules.map((rule, index) =>
          syncRuleCard(
            rule,
            index,
            orderedRules.length,
            selectedRuleIds.includes(rule.id),
            locked,
            actions
          )
        )
      )
    ),
    botsSection(
      state,
      actions,
      locked,
      bots,
      botsLoaded,
      selectedBotIds,
      orderedSelectedBots,
      busy
    ),
    previewSection(state, actions, locked, dirty, hasRuleSelection, hasBotSelection),
    resultSection(state.operationResult),
    undoSection(state.canUndo, busy, locked, actions)
  )
}

export function renderPanel(state: PanelState, actions: PanelActions): ViewNode {
  if (state.loading) {
    return h(
      'div',
      { key: 'loading', class: 'panel' },
      h('h1', { key: 'loading-title', class: 'heading' }, '公共规则'),
      h('p', { key: 'loading-text', class: 'muted' }, '正在读取规则原稿…')
    )
  }

  if (!state.loaded) {
    return h(
      'div',
      { key: 'load-error', class: 'panel' },
      h('h1', { key: 'error-title', class: 'heading' }, '公共规则'),
      h(
        'div',
        { key: 'error-callout', class: 'callout tone-danger', role: 'group' },
        h('div', { key: 'error-callout-title', class: 'callout-title' }, '读取失败'),
        h(
          'div',
          { key: 'error-callout-body', class: 'callout-body' },
          state.loadError || '规则原稿暂时无法读取，请稍后重试。'
        ),
        h(
          'div',
          { key: 'error-actions', class: 'actions' },
          actionButton('重试', {
            key: 'retry-load',
            className: 'outline sm',
            disabled: state.busy !== '',
            onClick: actions.loadFromBackend
          })
        )
      )
    )
  }

  const locked = state.busy !== ''
  const tab = state.activeTab
  return h(
    'div',
    { key: 'loaded', class: 'panel' },
    h(
      'header',
      { key: 'panel-header', class: 'panel-header' },
      h('h1', { key: 'panel-title', class: 'heading' }, '公共规则'),
      h(
        'p',
        { key: 'panel-subtitle', class: 'muted small' },
        '多个 bot 共用一份规则原稿；先预览，确认后才会写入所选 bot 的 SOUL.md。'
      )
    ),
    h(
      'div',
      {
        key: 'tabs',
        class: 'tabs',
        role: 'tablist',
        'aria-label': '公共规则页面',
        'data-role': 'tabs'
      },
      h(
        'button',
        {
          key: 'tab-rules',
          type: 'button',
          role: 'tab',
          class: classNames('tab', tab === 'rules' ? 'active' : ''),
          'aria-selected': tab === 'rules' ? 'true' : 'false',
          'data-tab-value': 'rules',
          disabled: locked,
          on: { click: () => actions.switchTab('rules') }
        },
        '规则原稿'
      ),
      h(
        'button',
        {
          key: 'tab-sync',
          type: 'button',
          role: 'tab',
          class: classNames('tab', tab === 'sync' ? 'active' : ''),
          'aria-selected': tab === 'sync' ? 'true' : 'false',
          'data-tab-value': 'sync',
          disabled: locked,
          on: { click: () => actions.switchTab('sync') }
        },
        '同步到本机 bot'
      )
    ),
    tab === 'rules' ? rulesTab(state, actions, locked) : syncTab(state, actions, locked),
    h(
      'div',
      {
        key: 'live-region',
        class: 'sr-only',
        role: 'status',
        'aria-live': 'polite',
        'aria-atomic': 'true'
      },
      state.announcement
    )
  )
}

// Kept so a caller can import validation alongside view helpers without reaching into helpers.
export { firstRuleError }
