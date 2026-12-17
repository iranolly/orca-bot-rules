import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Checkbox,
  CodeView,
  EmptyState,
  Heading,
  Input,
  read,
  Row,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea
} from 'orca'
import {
  applyPreview,
  listLocalBots,
  loadWorkspace,
  requestPreview,
  saveWorkspace,
  undoLastWrite
} from './ui/api'
import {
  cloneRules,
  countPreviewWrites,
  createRuleId,
  firstRuleError,
  hasBlockingWarning,
  nonBlockingWarnings,
  normalizeError,
  orderRules,
  reconcileOrder,
  RULE_BODY_MAX,
  RULE_TITLE_MAX,
  sameRules,
  selectedBotsInOrder,
  selectedRulesInOrder,
  sortByOrder,
  statusLabel,
  statusTone,
  summarizeResult,
  validateRule
} from './ui/helpers'
import type {
  Bot,
  Notice,
  OperationResult,
  PreviewResponse,
  Row as ResultRow,
  Rule,
  Warning
} from './ui/types'

type BusyKind = '' | 'load' | 'save' | 'bots' | 'preview' | 'apply' | 'undo'
type RuleField = 'title' | 'body'
type RowContext = 'preview' | 'result'

// Persisted panel state: the local draft and the selected tab survive closing the sidebar.
const activeTabAtom = atom('activeTab', 'rules', { persist: 'plugin' })
const draftRulesAtom = atom<Rule[] | null>('draftRules', null, { persist: 'plugin' })

const loadingAtom = atom('loading', true)
const loadedAtom = atom('loaded', false)
const loadErrorAtom = atom('loadError', '')
const savedRulesAtom = atom<Rule[]>('savedRules', [])
const savedRevisionAtom = atom('savedRevision', '')
const savedWarningsAtom = atom<Warning[]>('savedWarnings', [])
const canUndoAtom = atom('canUndo', false)
const busyAtom = atom<BusyKind>('busy', '')
const noticeAtom = atom<Notice | null>('notice', null)
const editingIdAtom = atom<string | null>('editingId', null)
const pendingDeleteIdAtom = atom<string | null>('pendingDeleteId', null)
const syncOrderAtom = atom<string[]>('syncOrder', [])
const selectedRuleIdsAtom = atom<string[]>('selectedRuleIds', [])
const selectionInitializedAtom = atom('selectionInitialized', false)
const botsAtom = atom<Bot[]>('bots', [])
const botsLoadedAtom = atom('botsLoaded', false)
const selectedBotIdsAtom = atom<string[]>('selectedBotIds', [])
const previewAtom = atom<PreviewResponse | null>('preview', null)
const acknowledgedAtom = atom('acknowledged', false)
const operationResultAtom = atom<OperationResult | null>('operationResult', null)

function clearPreviewAndResult(): void {
  set(previewAtom, null)
  set(acknowledgedAtom, false)
  set(operationResultAtom, null)
}

function isLocked(): boolean {
  return read(busyAtom) !== ''
}

function switchTab(value: string): void {
  if (isLocked()) return
  set(activeTabAtom, value)
  set(pendingDeleteIdAtom, null)
  set(noticeAtom, null)
}

async function loadFromBackend(): Promise<void> {
  set(busyAtom, 'load')
  set(loadingAtom, true)
  set(loadErrorAtom, '')
  try {
    const answer = await loadWorkspace()
    const storedDraft = read(draftRulesAtom)
    set(savedRulesAtom, answer.rules)
    set(savedRevisionAtom, answer.revision)
    set(savedWarningsAtom, answer.warnings)
    set(canUndoAtom, answer.canUndo)
    if (storedDraft !== null && sameRules(storedDraft, answer.rules)) {
      set(draftRulesAtom, null)
    }
    const existingOrder = read(syncOrderAtom)
    const nextOrder = reconcileOrder(
      existingOrder.length > 0 ? existingOrder : answer.rules.map((rule) => rule.id),
      answer.rules
    )
    set(syncOrderAtom, nextOrder)
    if (!read(selectionInitializedAtom)) {
      set(selectedRuleIdsAtom, nextOrder)
      set(selectionInitializedAtom, true)
    } else {
      set(selectedRuleIdsAtom, sortByOrder(read(selectedRuleIdsAtom), nextOrder))
    }
    set(editingIdAtom, null)
    set(pendingDeleteIdAtom, null)
    clearPreviewAndResult()
    set(loadedAtom, true)
    set(loadingAtom, false)
    set(loadErrorAtom, '')
  } catch (error) {
    set(loadedAtom, false)
    set(loadingAtom, false)
    set(loadErrorAtom, normalizeError(error))
  } finally {
    set(busyAtom, '')
  }
}

function commitDraft(next: Rule[]): void {
  const saved = read(savedRulesAtom)
  if (sameRules(next, saved)) set(draftRulesAtom, null)
  else set(draftRulesAtom, cloneRules(next))
  clearPreviewAndResult()
  set(noticeAtom, null)
}

function addRule(): void {
  if (isLocked()) return
  const saved = read(savedRulesAtom)
  const current = read(draftRulesAtom) ?? saved
  const id = createRuleId([...current, ...saved])
  commitDraft([...cloneRules(current), { id, title: '', body: '' }])
  set(editingIdAtom, id)
  set(pendingDeleteIdAtom, null)
}

function changeRuleField(id: string, field: RuleField, value: string): void {
  if (isLocked()) return
  const saved = read(savedRulesAtom)
  const current = read(draftRulesAtom) ?? saved
  const next = cloneRules(current).map((rule) => {
    if (rule.id !== id) return rule
    return field === 'title' ? { ...rule, title: value } : { ...rule, body: value }
  })
  set(pendingDeleteIdAtom, null)
  commitDraft(next)
}

function startEdit(id: string): void {
  if (isLocked()) return
  set(editingIdAtom, id)
  set(pendingDeleteIdAtom, null)
  set(noticeAtom, null)
}

function finishEdit(): void {
  if (isLocked()) return
  set(editingIdAtom, null)
  set(pendingDeleteIdAtom, null)
  set(noticeAtom, null)
}

function duplicateRule(id: string): void {
  if (isLocked()) return
  const saved = read(savedRulesAtom)
  const current = read(draftRulesAtom) ?? saved
  const index = current.findIndex((rule) => rule.id === id)
  if (index < 0) return
  const source = current[index]
  const newId = createRuleId([...current, ...saved])
  const next = cloneRules(current)
  next.splice(index + 1, 0, { id: newId, title: source.title, body: source.body })
  commitDraft(next)
  set(editingIdAtom, null)
  set(pendingDeleteIdAtom, null)
  set(noticeAtom, {
    tone: 'neutral',
    title: '已复制规则',
    message: '已生成带新编号的副本；保存原稿后生效。'
  })
}

function requestDelete(id: string): void {
  if (isLocked()) return
  set(editingIdAtom, null)
  set(pendingDeleteIdAtom, id)
  set(noticeAtom, null)
}

function cancelDelete(): void {
  if (isLocked()) return
  set(pendingDeleteIdAtom, null)
}

function confirmDelete(id: string): void {
  if (isLocked()) return
  const saved = read(savedRulesAtom)
  const current = read(draftRulesAtom) ?? saved
  commitDraft(cloneRules(current).filter((rule) => rule.id !== id))
  set(editingIdAtom, null)
  set(pendingDeleteIdAtom, null)
}

function discardDraft(): void {
  if (isLocked()) return
  set(draftRulesAtom, null)
  set(editingIdAtom, null)
  set(pendingDeleteIdAtom, null)
  clearPreviewAndResult()
  set(noticeAtom, {
    tone: 'neutral',
    title: '已放弃修改',
    message: '已恢复为上次保存的原稿。'
  })
}

async function saveManuscript(): Promise<void> {
  if (isLocked()) return
  const saved = read(savedRulesAtom)
  const current = read(draftRulesAtom) ?? saved
  const rules = cloneRules(current)
  const firstError = firstRuleError(rules)
  if (firstError) {
    set(editingIdAtom, firstError.ruleId)
    set(pendingDeleteIdAtom, null)
    set(noticeAtom, {
      tone: 'danger',
      title: '无法保存原稿',
      message: `第 ${firstError.index + 1} 条规则：${firstError.message}`
    })
    return
  }
  const previousIds = new Set(saved.map((rule) => rule.id))
  set(busyAtom, 'save')
  set(noticeAtom, null)
  clearPreviewAndResult()
  try {
    const answer = await saveWorkspace({ rules, revision: read(savedRevisionAtom) })
    set(savedRulesAtom, answer.rules)
    set(savedRevisionAtom, answer.revision)
    set(savedWarningsAtom, answer.warnings)
    set(canUndoAtom, answer.canUndo)
    set(draftRulesAtom, null)
    set(editingIdAtom, null)
    set(pendingDeleteIdAtom, null)
    const nextOrder = reconcileOrder(read(syncOrderAtom), answer.rules)
    set(syncOrderAtom, nextOrder)
    const newIds = answer.rules.map((rule) => rule.id).filter((id) => !previousIds.has(id))
    set(selectedRuleIdsAtom, sortByOrder([...read(selectedRuleIdsAtom), ...newIds], nextOrder))
    set(noticeAtom, {
      tone: 'success',
      title: '原稿已保存',
      message:
        answer.warnings.length > 0
          ? '原稿已保存，下方列出了提示；保存不会写入任何 bot。'
          : '原稿已保存，尚未写入任何 bot。'
    })
  } catch (error) {
    set(noticeAtom, { tone: 'danger', title: '保存失败', message: normalizeError(error) })
  } finally {
    set(busyAtom, '')
  }
}

function moveRule(id: string, delta: number): void {
  if (isLocked()) return
  const order = read(syncOrderAtom)
  const index = order.indexOf(id)
  const target = index + delta
  if (index < 0 || target < 0 || target >= order.length) return
  const next = [...order]
  const moved = next[index]
  next[index] = next[target]
  next[target] = moved
  set(syncOrderAtom, next)
  set(selectedRuleIdsAtom, sortByOrder(read(selectedRuleIdsAtom), next))
  clearPreviewAndResult()
  set(noticeAtom, null)
}

function toggleRuleSelection(id: string, checked: boolean): void {
  if (isLocked()) return
  const valid = new Set(read(savedRulesAtom).map((rule) => rule.id))
  if (!valid.has(id)) return
  const order = read(syncOrderAtom)
  const current = read(selectedRuleIdsAtom)
  const next = checked ? sortByOrder([...current, id], order) : current.filter((item) => item !== id)
  set(selectedRuleIdsAtom, next)
  clearPreviewAndResult()
  set(noticeAtom, null)
}

function toggleBotSelection(id: string, checked: boolean): void {
  if (isLocked()) return
  const bots = read(botsAtom)
  const bot = bots.find((item) => item.id === id)
  if (!bot || bot.disabledReason) return
  const current = read(selectedBotIdsAtom)
  const next = checked
    ? bots
        .filter((item) => !item.disabledReason && (item.id === id || current.includes(item.id)))
        .map((item) => item.id)
    : current.filter((item) => item !== id)
  set(selectedBotIdsAtom, next)
  clearPreviewAndResult()
  set(noticeAtom, null)
}

async function refreshBotList(): Promise<void> {
  if (isLocked()) return
  clearPreviewAndResult()
  set(noticeAtom, null)
  set(busyAtom, 'bots')
  try {
    const answer = await listLocalBots()
    set(botsAtom, answer.bots)
    set(botsLoadedAtom, true)
    const selected = new Set(read(selectedBotIdsAtom))
    const enabledOrder = answer.bots
      .filter((bot) => !bot.disabledReason)
      .map((bot) => bot.id)
    set(selectedBotIdsAtom, enabledOrder.filter((id) => selected.has(id)))
  } catch (error) {
    set(noticeAtom, { tone: 'danger', title: '读取失败', message: normalizeError(error) })
  } finally {
    set(busyAtom, '')
  }
}

async function generatePreview(): Promise<void> {
  if (isLocked()) return
  const saved = read(savedRulesAtom)
  const draft = read(draftRulesAtom)
  if (draft !== null && !sameRules(draft, saved)) {
    set(noticeAtom, {
      tone: 'danger',
      title: '无法预览',
      message: '规则原稿有未保存的修改，请先保存原稿。'
    })
    return
  }
  if (!read(botsLoadedAtom)) {
    set(noticeAtom, {
      tone: 'danger',
      title: '无法预览',
      message: '请先读取本机 bot 列表，并勾选要同步的 bot。'
    })
    return
  }
  const order = read(syncOrderAtom)
  const ruleIds = selectedRulesInOrder(read(selectedRuleIdsAtom), saved, order)
  if (ruleIds.length === 0) {
    set(noticeAtom, { tone: 'danger', title: '无法预览', message: '请至少勾选一条规则。' })
    return
  }
  const botIds = selectedBotsInOrder(read(selectedBotIdsAtom), read(botsAtom))
  if (botIds.length === 0) {
    set(noticeAtom, { tone: 'danger', title: '无法预览', message: '请至少勾选一个可用的 bot。' })
    return
  }
  clearPreviewAndResult()
  set(noticeAtom, null)
  set(busyAtom, 'preview')
  try {
    const answer = await requestPreview({
      revision: read(savedRevisionAtom),
      ruleIds,
      botIds
    })
    set(previewAtom, answer)
    set(acknowledgedAtom, false)
  } catch (error) {
    set(previewAtom, null)
    set(acknowledgedAtom, false)
    set(noticeAtom, { tone: 'danger', title: '预览失败', message: normalizeError(error) })
  } finally {
    set(busyAtom, '')
  }
}

function setAcknowledgement(checked: boolean): void {
  if (isLocked()) return
  set(acknowledgedAtom, checked)
}

async function confirmWrite(): Promise<void> {
  if (isLocked()) return
  const current = read(previewAtom)
  if (!current) return
  const blocked = hasBlockingWarning(current.warnings) || current.previewId.length === 0
  if (blocked) return
  const warnings = nonBlockingWarnings(current.warnings)
  const ack = read(acknowledgedAtom)
  if (warnings.length > 0 && !ack) return
  if (countPreviewWrites(current.rows) === 0) return
  const acknowledged = warnings.length > 0 ? ack : true
  set(operationResultAtom, null)
  set(noticeAtom, null)
  set(busyAtom, 'apply')
  try {
    const answer = await applyPreview({
      previewId: current.previewId,
      acknowledged
    })
    set(operationResultAtom, { kind: 'apply', rows: answer.rows })
    set(canUndoAtom, answer.canUndo)
    set(previewAtom, null)
    set(acknowledgedAtom, false)
  } catch (error) {
    set(previewAtom, null)
    set(acknowledgedAtom, false)
    set(noticeAtom, { tone: 'danger', title: '写入失败', message: normalizeError(error) })
  } finally {
    set(busyAtom, '')
  }
}

async function undoWrite(): Promise<void> {
  if (isLocked()) return
  clearPreviewAndResult()
  set(noticeAtom, null)
  set(busyAtom, 'undo')
  try {
    const answer = await undoLastWrite()
    set(operationResultAtom, { kind: 'undo', rows: answer.rows })
    set(canUndoAtom, answer.canUndo)
    const hasProblems = answer.rows.some(
      (row) => row.status === 'failed' || row.status === 'skip'
    )
    set(noticeAtom, {
      tone: hasProblems ? 'warning' : 'success',
      title: hasProblems ? '撤销完成，部分 bot 已跳过' : '已撤销最近一次写入',
      message: hasProblems ? '请查看下方撤销结果和原因。' : '已恢复写入前的原稿内容。'
    })
  } catch (error) {
    set(noticeAtom, { tone: 'danger', title: '撤销失败', message: normalizeError(error) })
  } finally {
    set(busyAtom, '')
  }
}

function noticeIcon(tone: Notice['tone']): 'check' | 'error' | 'warning' | 'info' {
  if (tone === 'success') return 'check'
  if (tone === 'danger') return 'error'
  if (tone === 'warning') return 'warning'
  return 'info'
}

function NoticeView() {
  const notice = read(noticeAtom)
  if (!notice) return null
  return (
    <Callout tone={notice.tone} title={notice.title} icon={noticeIcon(notice.tone)}>
      <Text size="sm">{notice.message}</Text>
    </Callout>
  )
}

function WarningsCallout({ warnings, title }: { warnings: Warning[]; title?: string }) {
  if (warnings.length === 0) return null
  const blocking = warnings.some((warning) => warning.blocking)
  return (
    <Callout
      tone={blocking ? 'danger' : 'warning'}
      title={title ?? (blocking ? '无法写入' : '请留意提示')}
      icon={blocking ? 'error' : 'warning'}
    >
      <Stack gap="xs">
        {warnings.map((warning, index) => (
          <Text
            key={`warning-${index}`}
            size="sm"
            tone={warning.blocking ? 'danger' : undefined}
          >
            {warning.blocking ? `阻止：${warning.message}` : warning.message}
          </Text>
        ))}
      </Stack>
    </Callout>
  )
}

function ResultRowList({ rows, context }: { rows: ResultRow[]; context: RowContext }) {
  return (
    <Stack gap="xs">
      {rows.map((row, index) => (
        <Box key={`${context}-row-${index}`} border radius="sm" padding="xs" background="card">
          <Stack gap="xs">
            <Row justify="between" align="center" gap="xs" wrap>
              <Text size="sm" weight="medium">
                {row.name.trim() || row.id}
              </Text>
              <Badge tone={statusTone(row.status)}>{statusLabel(row.status, context)}</Badge>
            </Row>
            {row.reason ? (
              <Text
                size="xs"
                muted={row.status !== 'failed'}
                tone={row.status === 'failed' ? 'danger' : undefined}
              >
                {row.reason}
              </Text>
            ) : null}
          </Stack>
        </Box>
      ))}
    </Stack>
  )
}

type RuleCardProps = {
  rule: Rule
  index: number
  editing: boolean
  pendingDelete: boolean
  locked: boolean
}

function RuleCard({ rule, index, editing, pendingDelete, locked }: RuleCardProps) {
  const errors = editing ? validateRule(rule) : {}
  const titleError = errors.title
  const bodyError = errors.body
  return (
    <Box border radius="sm" background="card" padding="sm">
      <Stack gap="sm">
        <Row justify="between" align="center" gap="xs" wrap>
          <Text weight="semibold" size="sm">
            {`第 ${index + 1} 条`}
          </Text>
          {editing ? (
            <Button
              size="xs"
              icon="check"
              variant="solid"
              tone="accent"
              disabled={locked}
              onPress={finishEdit}
            >
              完成编辑
            </Button>
          ) : (
            <Row gap="xs" wrap>
              <Button
                size="xs"
                variant="outline"
                icon="edit"
                disabled={locked}
                onPress={() => startEdit(rule.id)}
              >
                编辑
              </Button>
              <Button
                size="xs"
                variant="outline"
                icon="copy"
                disabled={locked}
                onPress={() => duplicateRule(rule.id)}
              >
                复制
              </Button>
              <Button
                size="xs"
                variant="outline"
                tone="danger"
                icon="delete"
                disabled={locked}
                onPress={() => requestDelete(rule.id)}
              >
                删除
              </Button>
            </Row>
          )}
        </Row>
        {pendingDelete ? (
          <Callout tone="danger" title="确认删除" icon="warning">
            <Stack gap="sm">
              <Text size="sm">
                {`确定删除「${rule.title.trim() || '未命名规则'}」吗？保存原稿前仍可放弃修改。`}
              </Text>
              <Row gap="xs" wrap>
                <Button
                  size="xs"
                  variant="solid"
                  tone="danger"
                  disabled={locked}
                  onPress={() => confirmDelete(rule.id)}
                >
                  确认删除
                </Button>
                <Button size="xs" variant="ghost" disabled={locked} onPress={cancelDelete}>
                  取消
                </Button>
              </Row>
            </Stack>
          </Callout>
        ) : null}
        {editing ? (
          <Stack gap="sm">
            <Input
              label="规则标题"
              value={rule.title}
              placeholder="最多 60 字"
              maxLength={RULE_TITLE_MAX}
              invalid={Boolean(titleError)}
              disabled={locked}
              onChange={(value) => changeRuleField(rule.id, 'title', value)}
            />
            {titleError ? (
              <Text tone="danger" size="xs">
                {titleError}
              </Text>
            ) : (
              <Text muted size="xs">
                {`标题 ${rule.title.length}/${RULE_TITLE_MAX} 字`}
              </Text>
            )}
            <Textarea
              label="规则正文"
              value={rule.body}
              placeholder="最多 4000 字；不要包含插件标记文字"
              rows={8}
              maxLength={RULE_BODY_MAX}
              invalid={Boolean(bodyError)}
              disabled={locked}
              onChange={(value) => changeRuleField(rule.id, 'body', value)}
            />
            {bodyError ? (
              <Text tone="danger" size="xs">
                {bodyError}
              </Text>
            ) : (
              <Text muted size="xs">
                {`正文 ${rule.body.length}/${RULE_BODY_MAX} 字`}
              </Text>
            )}
            <Text muted size="xs">
              修改会自动保存在本机草稿；记得点上方「保存原稿」。
            </Text>
          </Stack>
        ) : (
          <Stack gap="xs">
            <Text weight="medium" size="sm">
              {rule.title.trim() || '（未填写标题）'}
            </Text>
            <Text size="sm" muted={!rule.body.trim()}>
              {rule.body.trim() ? rule.body : '（未填写正文）'}
            </Text>
          </Stack>
        )}
      </Stack>
    </Box>
  )
}

function RulesTab({ locked }: { locked: boolean }) {
  const saved = read(savedRulesAtom)
  const draft = read(draftRulesAtom)
  const dirty = draft !== null && !sameRules(draft, saved)
  const rules = draft ?? saved
  const editingId = read(editingIdAtom)
  const pendingDeleteId = read(pendingDeleteIdAtom)
  const busy = read(busyAtom)
  const warnings = read(savedWarningsAtom)
  const saving = busy === 'save'
  return (
    <Stack gap="md">
      <NoticeView />
      <Stack gap="sm">
        <Row justify="between" align="center" gap="xs" wrap>
          <Badge tone={dirty ? 'warning' : 'success'}>{dirty ? '有未保存修改' : '已保存'}</Badge>
          <Row gap="xs" wrap>
            <Button size="sm" icon="add" disabled={locked} onPress={addRule}>
              新建规则
            </Button>
            <Button
              size="sm"
              icon="check"
              variant="solid"
              tone="accent"
              disabled={locked}
              onPress={saveManuscript}
            >
              {saving ? '正在保存…' : '保存原稿'}
            </Button>
            {dirty ? (
              <Button size="sm" variant="ghost" disabled={locked} onPress={discardDraft}>
                放弃修改
              </Button>
            ) : null}
          </Row>
        </Row>
        <Text muted size="xs">
          草稿自动保存在本机；「保存原稿」只更新规则原稿，不会写入任何 bot。
        </Text>
        {dirty ? (
          <Callout tone="warning" title="有未保存的修改" icon="warning">
            <Text size="sm">关闭侧栏后草稿仍在；要生成预览，请先保存原稿。</Text>
          </Callout>
        ) : null}
        {!dirty && warnings.length > 0 ? (
          <WarningsCallout warnings={warnings} title="原稿提示" />
        ) : null}
      </Stack>
      {rules.length === 0 ? (
        <EmptyState
          icon="file-text"
          title="还没有规则"
          description="点「新建规则」开始写规则原稿。保存后就能在同步页勾选使用。"
        />
      ) : (
        <Stack gap="sm">
          {rules.map((rule, index) => (
            <RuleCard
              key={`rule-${rule.id}`}
              rule={rule}
              index={index}
              editing={editingId === rule.id}
              pendingDelete={pendingDeleteId === rule.id}
              locked={locked}
            />
          ))}
        </Stack>
      )}
    </Stack>
  )
}

function SyncTab({ locked }: { locked: boolean }) {
  const saved = read(savedRulesAtom)
  const draft = read(draftRulesAtom)
  const dirty = draft !== null && !sameRules(draft, saved)
  const order = read(syncOrderAtom)
  const orderedRules = orderRules(saved, order)
  const selectedRuleIds = selectedRulesInOrder(read(selectedRuleIdsAtom), saved, order)
  const bots = read(botsAtom)
  const botsLoaded = read(botsLoadedAtom)
  const selectedBotIds = read(selectedBotIdsAtom)
  const orderedSelectedBots = selectedBotsInOrder(selectedBotIds, bots)
  const preview = read(previewAtom)
  const acknowledged = read(acknowledgedAtom)
  const result = read(operationResultAtom)
  const canUndo = read(canUndoAtom)
  const busy = read(busyAtom)

  const hasRuleSelection = selectedRuleIds.length > 0
  const hasBotSelection = orderedSelectedBots.length > 0
  const availableBots = bots.filter((bot) => !bot.disabledReason).length
  const disabledBots = bots.length - availableBots
  const previewDisabled =
    locked || dirty || !hasRuleSelection || !hasBotSelection || !botsLoaded

  const dirtyCallout = (
    <Callout tone="warning" title="先保存原稿" icon="warning">
      <Stack gap="sm">
        <Text size="sm">规则原稿有未保存的修改，暂时不能预览。请先到「规则原稿」保存。</Text>
        <Row>
          <Button size="xs" disabled={locked} onPress={() => switchTab('rules')}>
            去保存原稿
          </Button>
        </Row>
      </Stack>
    </Callout>
  )

  const resultSection = result ? (
    <Stack gap="sm">
      <Heading level={3}>{result.kind === 'undo' ? '撤销结果' : '写入结果'}</Heading>
      <Text size="xs" muted>
        {summarizeResult(result.rows, result.kind)}
      </Text>
      <ResultRowList rows={result.rows} context="result" />
    </Stack>
  ) : null

  const undoSection = canUndo ? (
    <Box border radius="md" padding="sm" background="card">
      <Stack gap="sm">
        <Text weight="semibold" size="sm">
          最近一次写入可以撤销
        </Text>
        <Text muted size="xs">
          只有写入后没再被改过的 bot 才会恢复写入前的备份；改过的会跳过并说明。备份最多保留最近 20 批；空间不足时会提前淘汰旧批次。
        </Text>
        <Row>
          <Button
            size="sm"
            variant="outline"
            tone="danger"
            icon="refresh"
            disabled={locked}
            onPress={undoWrite}
          >
            {busy === 'undo' ? '正在撤销…' : '撤销这次写入'}
          </Button>
        </Row>
      </Stack>
    </Box>
  ) : null

  if (saved.length === 0) {
    return (
      <Stack gap="md">
        <NoticeView />
        {dirty ? (
          dirtyCallout
        ) : (
          <EmptyState
            icon="file-text"
            title="还没有可同步的规则"
            description="请先到「规则原稿」新建并保存至少一条规则。"
          >
            <Button size="sm" disabled={locked} onPress={() => switchTab('rules')}>
              去规则原稿
            </Button>
          </EmptyState>
        )}
        {resultSection}
        {undoSection}
      </Stack>
    )
  }

  const blockingPreview = preview
    ? hasBlockingWarning(preview.warnings) || preview.previewId.length === 0
    : false
  const previewWarningList = preview ? nonBlockingWarnings(preview.warnings) : []
  const writeCount = preview ? countPreviewWrites(preview.rows) : 0
  const confirming = busy === 'apply'

  return (
    <Stack gap="md">
      <NoticeView />
      {dirty ? dirtyCallout : null}

      <Stack gap="sm">
        <Row justify="between" align="center" gap="xs" wrap>
          <Heading level={3}>选择规则和顺序</Heading>
          <Badge tone={hasRuleSelection ? 'accent' : 'neutral'}>
            {`已选 ${selectedRuleIds.length}/${orderedRules.length} 条`}
          </Badge>
        </Row>
        <Text muted size="xs">
          勾选本次要用的规则；用「上移」「下移」调整顺序，顺序就是写入顺序。
        </Text>
        <Stack gap="xs">
          {orderedRules.map((rule, index) => {
            const checked = selectedRuleIds.includes(rule.id)
            return (
              <Box
                key={`sync-rule-${rule.id}`}
                border
                radius="sm"
                padding="xs"
                background="card"
              >
                <Stack gap="xs">
                  <Checkbox
                    label={rule.title.trim() || '未命名规则'}
                    checked={checked}
                    disabled={locked}
                    onChange={(value) => toggleRuleSelection(rule.id, value)}
                  />
                  <Row justify="between" align="center" gap="xs" wrap>
                    <Text muted size="xs">
                      {`写入顺序 ${index + 1}`}
                    </Text>
                    <Row gap="xs">
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={locked || index === 0}
                        onPress={() => moveRule(rule.id, -1)}
                      >
                        上移
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={locked || index === orderedRules.length - 1}
                        onPress={() => moveRule(rule.id, 1)}
                      >
                        下移
                      </Button>
                    </Row>
                  </Row>
                </Stack>
              </Box>
            )
          })}
        </Stack>
      </Stack>

      <Stack gap="sm">
        <Row justify="between" align="center" gap="xs" wrap>
          <Heading level={3}>本机 bot</Heading>
          <Button
            size="xs"
            icon="refresh"
            disabled={locked}
            onPress={refreshBotList}
          >
            {busy === 'bots' ? '正在读取…' : botsLoaded ? '刷新列表' : '读取本机 bot'}
          </Button>
        </Row>
        <Text muted size="xs">
          只读取本机 Orca 当前资料里的 bot 名单；点击按钮才会读取，初次打开不会自动扫描。名单和写入目录跟随当前资料，切换资料或档案后会拒绝操作并提示。没有或读不到 SOUL.md 的 bot 会置灰。
        </Text>
        {!botsLoaded ? (
          <Callout tone="neutral" title="尚未读取本机 bot" icon="info">
            <Text size="sm">
              点上方「读取本机 bot」查看可同步的 bot。读取名单不会写入任何文件。
            </Text>
          </Callout>
        ) : bots.length === 0 ? (
          <Callout tone="neutral" title="没有找到本机 bot" icon="info">
            <Text size="sm">Orca 当前没有管理可读取的 bot。请确认后点「刷新列表」重新读取。</Text>
          </Callout>
        ) : (
          <Stack gap="xs">
            {bots.map((bot) => {
              const unavailable = Boolean(bot.disabledReason)
              const checked = !unavailable && selectedBotIds.includes(bot.id)
              const description = unavailable
                ? `编号 ${bot.id} · 不可用：${bot.disabledReason}`
                : `编号 ${bot.id}`
              return (
                <Box
                  key={`bot-${bot.id}`}
                  border
                  radius="sm"
                  padding="xs"
                  background="card"
                >
                  <Checkbox
                    label={bot.name.trim() || bot.id}
                    description={description}
                    checked={checked}
                    disabled={locked || unavailable}
                    onChange={(value) => toggleBotSelection(bot.id, value)}
                  />
                </Box>
              )
            })}
          </Stack>
        )}
        {botsLoaded && bots.length > 0 ? (
          <Text muted size="xs">
            {`可用 ${availableBots} 个 · 置灰 ${disabledBots} 个 · 已选 ${orderedSelectedBots.length} 个`}
          </Text>
        ) : null}
      </Stack>

      <Stack gap="sm">
        <Row justify="between" align="center" gap="xs" wrap>
          <Heading level={3}>预览与确认</Heading>
          {preview && blockingPreview ? <Badge tone="danger">已阻止</Badge> : null}
          {preview && !blockingPreview ? (
            <Badge tone={previewWarningList.length > 0 ? 'warning' : 'success'}>
              {previewWarningList.length > 0 ? '请先看提示' : '可以写入'}
            </Badge>
          ) : null}
        </Row>
        <Text muted size="xs">
          预览不会写入任何文件。改动规则、顺序、勾选或刷新列表后需要重新预览。
        </Text>
        <Row gap="xs" wrap>
          <Button
            size="sm"
            variant="solid"
            tone="accent"
            icon="search"
            disabled={previewDisabled}
            onPress={generatePreview}
          >
            {busy === 'preview' ? '正在生成预览…' : '生成预览'}
          </Button>
        </Row>
        {!dirty && !hasRuleSelection ? (
          <Text muted size="xs">
            请至少勾选一条规则。
          </Text>
        ) : null}
        {!dirty && !botsLoaded ? (
          <Text muted size="xs">
            请先点上方「读取本机 bot」并勾选可用的 bot。
          </Text>
        ) : null}
        {!dirty && botsLoaded && !hasBotSelection ? (
          <Text muted size="xs">
            请至少勾选一个可用的 bot。
          </Text>
        ) : null}
        {preview ? (
          <Box border radius="md" padding="sm" background="card">
            <Stack gap="md">
              {!blockingPreview ? (
                <Text muted size="xs">
                  预览有效 10 分钟；过期后请重新生成预览。
                </Text>
              ) : null}
              {blockingPreview ? (
                <Callout tone="danger" title="无法写入" icon="error">
                  <Stack gap="xs">
                    {preview.warnings
                      .filter((warning) => warning.blocking)
                      .map((warning, index) => (
                        <Text key={`blocking-${index}`} size="sm" tone="danger">
                          {warning.message}
                        </Text>
                      ))}
                    {preview.warnings.some((warning) => warning.blocking) ? null : (
                      <Text size="sm">
                        当前预览不能用于写入，请调整后重新生成预览。
                      </Text>
                    )}
                    <Text size="sm">
                      请取消勾选或修改有问题的规则，再重新生成预览。
                    </Text>
                  </Stack>
                </Callout>
              ) : null}
              {previewWarningList.length > 0 ? (
                <WarningsCallout
                  warnings={previewWarningList}
                  title={blockingPreview ? '其他提示' : '请留意提示'}
                />
              ) : null}
              {preview.block ? (
                <Stack gap="xs">
                  <Text weight="semibold" size="sm">
                    {blockingPreview
                      ? '公共段内容（当前被阻止，不会写入）'
                      : '将要写入的完整公共段'}
                  </Text>
                  {preview.block.length > 60000 ? (
                    <Text muted size="xs">
                      {`公共段太长（${preview.block.length} 字符），面板内无法完整显示；请减少所选规则或缩短正文后重新预览。`}
                    </Text>
                  ) : (
                    <CodeView
                      code={preview.block}
                      language="markdown"
                      label={
                        blockingPreview
                          ? '公共段内容（当前被阻止，不会写入）'
                          : '将要写入的完整公共段'
                      }
                      wrap
                    />
                  )}
                </Stack>
              ) : null}
              {preview.rows.length > 0 ? (
                <Stack gap="xs">
                  <Text weight="semibold" size="sm">
                    逐个 bot 的预览
                  </Text>
                  <ResultRowList rows={preview.rows} context="preview" />
                </Stack>
              ) : null}
              {!blockingPreview ? (
                <Stack gap="sm">
                  {previewWarningList.length > 0 ? (
                    <Checkbox
                      label="已看过提示"
                      description="勾选后才能确认写入"
                      checked={acknowledged}
                      disabled={locked}
                      onChange={setAcknowledgement}
                    />
                  ) : null}
                  <Row gap="xs" wrap>
                    <Button
                      size="sm"
                      variant="solid"
                      tone="accent"
                      icon="check"
                      disabled={
                        locked ||
                        writeCount === 0 ||
                        (previewWarningList.length > 0 && !acknowledged)
                      }
                      onPress={confirmWrite}
                    >
                      {confirming ? '正在写入…' : `确认写入 ${writeCount} 个 bot`}
                    </Button>
                  </Row>
                  {writeCount === 0 ? (
                    <Text muted size="xs">
                      没有需要写入的 bot（都已是最新或会被跳过），无需确认写入。
                    </Text>
                  ) : null}
                  <Text muted size="xs">
                    确认后后台会逐个复核文件有没有在预览后变过；变过的 bot 会跳过。写入前先备份原文件。
                  </Text>
                  <Text muted size="xs">
                    备份最多保留最近 20 批；空间不足时会提前淘汰旧批次，无法安全备份的 bot 会跳过、不写入；超大文件首次备份可能较慢。
                  </Text>
                </Stack>
              ) : null}
            </Stack>
          </Box>
        ) : null}
      </Stack>

      {resultSection}
      {undoSection}
    </Stack>
  )
}

export function setup(): void {
  void loadFromBackend()
}

export default function Panel() {
  const loading = read(loadingAtom)
  const loaded = read(loadedAtom)
  const error = read(loadErrorAtom)
  const tab = read(activeTabAtom)
  const busy = read(busyAtom)

  if (loading) {
    return (
      <Stack gap="md">
        <Heading>公共规则</Heading>
        <Text muted size="sm">
          正在读取规则原稿…
        </Text>
        <Spinner label="正在读取规则原稿" />
      </Stack>
    )
  }

  if (!loaded) {
    return (
      <Stack gap="md">
        <Heading>公共规则</Heading>
        <Callout tone="danger" title="读取失败" icon="error">
          <Stack gap="sm">
            <Text size="sm">{error || '规则原稿暂时无法读取，请稍后重试。'}</Text>
            <Row>
              <Button size="sm" icon="refresh" disabled={busy !== ''} onPress={loadFromBackend}>
                重试
              </Button>
            </Row>
          </Stack>
        </Callout>
      </Stack>
    )
  }

  const locked = busy !== ''
  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Heading>公共规则</Heading>
        <Text muted size="xs">
          多个 bot 共用一份规则原稿；先预览，确认后才会写入所选 bot 的 SOUL.md。
        </Text>
      </Stack>
      <Tabs label="公共规则页面" value={tab} onChange={switchTab}>
        <Tab value="rules" label="规则原稿" disabled={locked}>
          <RulesTab locked={locked} />
        </Tab>
        <Tab value="sync" label="同步到本机 bot" disabled={locked}>
          <SyncTab locked={locked} />
        </Tab>
      </Tabs>
    </Stack>
  )
}
