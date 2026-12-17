import type { PanelApi } from './api.ts'
import {
  cloneRules,
  countPreviewWrites,
  createRuleId,
  firstRuleError,
  hasBlockingWarning,
  nonBlockingWarnings,
  normalizeError,
  reconcileOrder,
  sameRules,
  selectedBotsInOrder,
  selectedRulesInOrder,
  sortByOrder,
  validateRule
} from './helpers.ts'
import type { ActiveTab, PanelPersistence } from './storage.ts'
import type {
  ApplyInput,
  Bot,
  Notice,
  OperationResult,
  PreviewInput,
  PreviewResponse,
  Rule,
  SaveInput,
  Warning,
  WorkspaceState,
  WriteRowsResponse
} from './types.ts'

export type BusyKind = '' | 'load' | 'save' | 'bots' | 'preview' | 'apply' | 'undo'
export type RuleField = 'title' | 'body'

export type PanelState = {
  loading: boolean
  loaded: boolean
  loadError: string
  activeTab: ActiveTab
  savedRules: Rule[]
  savedRevision: string
  savedWarnings: Warning[]
  canUndo: boolean
  draftRules: Rule[] | null
  busy: BusyKind
  notice: Notice | null
  editingId: string | null
  pendingDeleteId: string | null
  syncOrder: string[]
  selectedRuleIds: string[]
  selectionInitialized: boolean
  bots: Bot[]
  botsLoaded: boolean
  selectedBotIds: string[]
  preview: PreviewResponse | null
  acknowledged: boolean
  operationResult: OperationResult | null
  announcement: string
}

export type PanelActions = {
  loadFromBackend(): Promise<void>
  switchTab(tab: ActiveTab): void
  addRule(): void
  saveManuscript(): Promise<void>
  discardDraft(): void
  startEdit(id: string): void
  finishEdit(): void
  changeRuleField(id: string, field: RuleField, value: string): void
  duplicateRule(id: string): void
  requestDelete(id: string): void
  cancelDelete(): void
  confirmDelete(id: string): void
  moveDraftRule(id: string, toIndex: number): void
  moveSyncRule(id: string, toIndex: number): void
  toggleRuleSelection(id: string, checked: boolean): void
  toggleBotSelection(id: string, checked: boolean): void
  refreshBotList(): Promise<void>
  generatePreview(): Promise<void>
  setAcknowledgement(checked: boolean): void
  confirmWrite(): Promise<void>
  undoWrite(): Promise<void>
}

export type PanelController = {
  getState(): Readonly<PanelState>
  subscribe(listener: () => void): () => void
  actions: PanelActions
  start(): Promise<void>
  idle(): Promise<void>
  dispose(): void
}

export type ControllerOptions = {
  api: PanelApi
  persistence: PanelPersistence
  now?: () => number
}

class LatestWriter<T> {
  private queued: { value: T } | null = null
  private running = false
  private waiters: (() => void)[] = []
  private readonly write: (value: T) => Promise<void>

  constructor(write: (value: T) => Promise<void>) {
    this.write = write
  }

  schedule(value: T): void {
    this.queued = { value }
    if (!this.running) void this.run()
  }

  private async run(): Promise<void> {
    this.running = true
    while (this.queued !== null) {
      const next = this.queued
      this.queued = null
      try {
        await this.write(next.value)
      } catch {
        // Keep the in-memory draft usable; the next edit retries persistence.
      }
    }
    this.running = false
    const waiters = this.waiters
    this.waiters = []
    for (const resolve of waiters) resolve()
  }

  async idle(): Promise<void> {
    if (!this.running && this.queued === null) return
    if (!this.running && this.queued !== null) void this.run()
    await new Promise<void>((resolve) => this.waiters.push(resolve))
  }
}

function initialState(): PanelState {
  return {
    loading: true,
    loaded: false,
    loadError: '',
    activeTab: 'rules',
    savedRules: [],
    savedRevision: '',
    savedWarnings: [],
    canUndo: false,
    draftRules: null,
    busy: '',
    notice: null,
    editingId: null,
    pendingDeleteId: null,
    syncOrder: [],
    selectedRuleIds: [],
    selectionInitialized: false,
    bots: [],
    botsLoaded: false,
    selectedBotIds: [],
    preview: null,
    acknowledged: false,
    operationResult: null,
    announcement: ''
  }
}

export function createPanelController(options: ControllerOptions): PanelController {
  const { api, persistence } = options
  void options.now
  const state = initialState()
  const listeners = new Set<() => void>()
  const pending = new Set<Promise<unknown>>()
  const draftWriter = new LatestWriter<Rule[] | null>(async (draft) => {
    await persistence.saveDraft(draft)
  })
  const tabWriter = new LatestWriter<ActiveTab>(async (tab) => {
    await persistence.saveTab(tab)
  })
  let started: Promise<void> | null = null
  let disposed = false

  function notify(): void {
    for (const listener of [...listeners]) listener()
  }

  function track<T>(promise: Promise<T>): Promise<T> {
    pending.add(promise)
    promise.then(
      () => {
        pending.delete(promise)
      },
      () => {
        pending.delete(promise)
      }
    )
    return promise
  }

  function isLocked(): boolean {
    return state.busy !== ''
  }

  function clearPreviewAndResult(): void {
    state.preview = null
    state.acknowledged = false
    state.operationResult = null
  }

  function scheduleDraft(): void {
    draftWriter.schedule(state.draftRules === null ? null : cloneRules(state.draftRules))
  }

  function scheduleTab(): void {
    tabWriter.schedule(state.activeTab)
  }

  function commitDraft(next: Rule[]): void {
    state.draftRules = sameRules(next, state.savedRules) ? null : cloneRules(next)
    clearPreviewAndResult()
    state.notice = null
    scheduleDraft()
  }

  function ruleTitleOf(id: string): string {
    const rule =
      state.savedRules.find((item) => item.id === id) ??
      state.draftRules?.find((item) => item.id === id)
    return rule ? rule.title.trim() || '未命名规则' : '未命名规则'
  }

  async function loadFromBackend(): Promise<void> {
    if (isLocked()) return
    state.busy = 'load'
    state.loading = true
    state.loadError = ''
    notify()
    try {
      const answer = await api.loadWorkspace()
      state.savedRules = cloneRules(answer.rules)
      state.savedRevision = answer.revision
      state.savedWarnings = answer.warnings.map((warning) => ({
        message: warning.message,
        blocking: warning.blocking
      }))
      state.canUndo = answer.canUndo
      if (state.draftRules !== null && sameRules(state.draftRules, answer.rules)) {
        state.draftRules = null
        scheduleDraft()
      }
      const existingOrder = state.syncOrder
      const nextOrder = reconcileOrder(
        existingOrder.length > 0 ? existingOrder : answer.rules.map((rule) => rule.id),
        answer.rules
      )
      state.syncOrder = nextOrder
      if (!state.selectionInitialized) {
        state.selectedRuleIds = [...nextOrder]
        state.selectionInitialized = true
      } else {
        state.selectedRuleIds = sortByOrder(state.selectedRuleIds, nextOrder)
      }
      state.editingId = null
      state.pendingDeleteId = null
      clearPreviewAndResult()
      state.loaded = true
      state.loading = false
      state.loadError = ''
    } catch (error) {
      state.loaded = false
      state.loading = false
      state.loadError = normalizeError(error)
    } finally {
      state.busy = ''
      notify()
    }
  }

  function switchTab(tab: ActiveTab): void {
    if (isLocked()) return
    if (tab !== 'rules' && tab !== 'sync') return
    state.activeTab = tab
    state.pendingDeleteId = null
    state.notice = null
    scheduleTab()
    notify()
  }

  function addRule(): void {
    if (isLocked()) return
    const saved = state.savedRules
    const current = state.draftRules ?? saved
    const id = createRuleId([...current, ...saved])
    // Prepend so the new rule's editor appears directly below the toolbar button,
    // even when the manuscript has a long list of rules.
    const next: Rule[] = [{ id, title: '', body: '' }, ...cloneRules(current)]
    commitDraft(next)
    state.editingId = id
    state.pendingDeleteId = null
    notify()
  }

  function changeRuleField(id: string, field: RuleField, value: string): void {
    if (isLocked()) return
    const saved = state.savedRules
    const current = state.draftRules ?? saved
    const next = cloneRules(current).map((rule) => {
      if (rule.id !== id) return rule
      return field === 'title' ? { ...rule, title: value } : { ...rule, body: value }
    })
    state.pendingDeleteId = null
    commitDraft(next)
    notify()
  }

  function startEdit(id: string): void {
    if (isLocked()) return
    state.editingId = id
    state.pendingDeleteId = null
    state.notice = null
    notify()
  }

  function finishEdit(): void {
    if (isLocked()) return
    state.editingId = null
    state.pendingDeleteId = null
    state.notice = null
    notify()
  }

  function duplicateRule(id: string): void {
    if (isLocked()) return
    const saved = state.savedRules
    const current = state.draftRules ?? saved
    const index = current.findIndex((rule) => rule.id === id)
    if (index < 0) return
    const source = current[index]
    const newId = createRuleId([...current, ...saved])
    const next = cloneRules(current)
    next.splice(index + 1, 0, { id: newId, title: source.title, body: source.body })
    commitDraft(next)
    state.editingId = null
    state.pendingDeleteId = null
    state.notice = {
      tone: 'neutral',
      title: '已复制规则',
      message: '已生成带新编号的副本；保存原稿后生效。'
    }
    notify()
  }

  function requestDelete(id: string): void {
    if (isLocked()) return
    state.editingId = null
    state.pendingDeleteId = id
    state.notice = null
    notify()
  }

  function cancelDelete(): void {
    if (isLocked()) return
    state.pendingDeleteId = null
    notify()
  }

  function confirmDelete(id: string): void {
    if (isLocked()) return
    const saved = state.savedRules
    const current = state.draftRules ?? saved
    commitDraft(cloneRules(current).filter((rule) => rule.id !== id))
    state.editingId = null
    state.pendingDeleteId = null
    notify()
  }

  function discardDraft(): void {
    if (isLocked()) return
    state.draftRules = null
    scheduleDraft()
    state.editingId = null
    state.pendingDeleteId = null
    clearPreviewAndResult()
    state.notice = {
      tone: 'neutral',
      title: '已放弃修改',
      message: '已恢复为上次保存的原稿。'
    }
    notify()
  }

  async function runSaveManuscript(): Promise<void> {
    if (isLocked()) return
    const saved = state.savedRules
    const current = state.draftRules ?? saved
    const rules = cloneRules(current)
    const firstError = firstRuleError(rules)
    if (firstError) {
      state.editingId = firstError.ruleId
      state.pendingDeleteId = null
      state.notice = {
        tone: 'danger',
        title: '无法保存原稿',
        message: `第 ${firstError.index + 1} 条规则：${firstError.message}`
      }
      notify()
      return
    }
    const previousIds = new Set(saved.map((rule) => rule.id))
    state.busy = 'save'
    state.notice = null
    clearPreviewAndResult()
    notify()
    try {
      const answer = await api.saveWorkspace({
        rules,
        revision: state.savedRevision
      } satisfies SaveInput)
      state.savedRules = cloneRules(answer.rules)
      state.savedRevision = answer.revision
      state.savedWarnings = answer.warnings.map((warning) => ({
        message: warning.message,
        blocking: warning.blocking
      }))
      state.canUndo = answer.canUndo
      state.draftRules = null
      scheduleDraft()
      state.editingId = null
      state.pendingDeleteId = null
      const nextOrder = reconcileOrder(state.syncOrder, answer.rules)
      state.syncOrder = nextOrder
      const newIds = answer.rules
        .map((rule) => rule.id)
        .filter((id) => !previousIds.has(id))
      state.selectedRuleIds = sortByOrder([...state.selectedRuleIds, ...newIds], nextOrder)
      state.notice = {
        tone: 'success',
        title: '原稿已保存',
        message:
          answer.warnings.length > 0
            ? '原稿已保存，下方列出了提示；保存不会写入任何 bot。'
            : '原稿已保存，尚未写入任何 bot。'
      }
    } catch (error) {
      state.notice = { tone: 'danger', title: '保存失败', message: normalizeError(error) }
    } finally {
      state.busy = ''
      notify()
    }
  }

  function moveDraftRule(id: string, toIndex: number): void {
    if (isLocked()) return
    const current = state.draftRules ?? state.savedRules
    const from = current.findIndex((rule) => rule.id === id)
    if (from < 0 || !Number.isInteger(toIndex)) return
    const target = Math.max(0, Math.min(current.length - 1, toIndex))
    if (target === from) return
    const next = cloneRules(current)
    const [moved] = next.splice(from, 1)
    next.splice(target, 0, moved)
    commitDraft(next)
    state.pendingDeleteId = null
    state.announcement = `已把「${ruleTitleOf(id)}」移到第 ${target + 1} 条`
    notify()
  }

  function moveSyncRule(id: string, toIndex: number): void {
    if (isLocked()) return
    if (!state.selectedRuleIds.includes(id)) return
    if (!state.savedRules.some((rule) => rule.id === id)) return
    const order = state.syncOrder
    const from = order.indexOf(id)
    if (from < 0 || !Number.isInteger(toIndex)) return
    const target = Math.max(0, Math.min(order.length - 1, toIndex))
    if (target === from) return
    const next = [...order]
    const [moved] = next.splice(from, 1)
    next.splice(target, 0, moved)
    state.syncOrder = next
    state.selectedRuleIds = sortByOrder(state.selectedRuleIds, next)
    clearPreviewAndResult()
    state.notice = null
    const orderedSelected = selectedRulesInOrder(
      state.selectedRuleIds,
      state.savedRules,
      next
    )
    const position = orderedSelected.indexOf(id)
    state.announcement =
      position >= 0
        ? `已把「${ruleTitleOf(id)}」移到写入顺序第 ${position + 1} 条`
        : `已把「${ruleTitleOf(id)}」移到列表第 ${target + 1} 位`
    notify()
  }

  function toggleRuleSelection(id: string, checked: boolean): void {
    if (isLocked()) return
    const valid = new Set(state.savedRules.map((rule) => rule.id))
    if (!valid.has(id)) return
    const order = state.syncOrder
    const current = state.selectedRuleIds
    const next = checked
      ? sortByOrder([...current, id], order)
      : current.filter((item) => item !== id)
    state.selectedRuleIds = next
    clearPreviewAndResult()
    state.notice = null
    notify()
  }

  function toggleBotSelection(id: string, checked: boolean): void {
    if (isLocked()) return
    const bots = state.bots
    const bot = bots.find((item) => item.id === id)
    if (!bot || bot.disabledReason) return
    const current = state.selectedBotIds
    const next = checked
      ? bots
          .filter((item) => !item.disabledReason && (item.id === id || current.includes(item.id)))
          .map((item) => item.id)
      : current.filter((item) => item !== id)
    state.selectedBotIds = next
    clearPreviewAndResult()
    state.notice = null
    notify()
  }

  async function runRefreshBotList(): Promise<void> {
    if (isLocked()) return
    clearPreviewAndResult()
    state.notice = null
    state.busy = 'bots'
    notify()
    try {
      const answer = await api.listLocalBots()
      state.bots = answer.bots
      state.botsLoaded = true
      const selected = new Set(state.selectedBotIds)
      const enabledOrder = answer.bots
        .filter((bot) => !bot.disabledReason)
        .map((bot) => bot.id)
      state.selectedBotIds = enabledOrder.filter((id) => selected.has(id))
    } catch (error) {
      state.notice = { tone: 'danger', title: '读取失败', message: normalizeError(error) }
    } finally {
      state.busy = ''
      notify()
    }
  }

  async function runGeneratePreview(): Promise<void> {
    if (isLocked()) return
    const saved = state.savedRules
    const draft = state.draftRules
    if (draft !== null && !sameRules(draft, saved)) {
      state.notice = {
        tone: 'danger',
        title: '无法预览',
        message: '规则原稿有未保存的修改，请先保存原稿。'
      }
      notify()
      return
    }
    if (!state.botsLoaded) {
      state.notice = {
        tone: 'danger',
        title: '无法预览',
        message: '请先读取本机 bot 列表，并勾选要同步的 bot。'
      }
      notify()
      return
    }
    const order = state.syncOrder
    const ruleIds = selectedRulesInOrder(state.selectedRuleIds, saved, order)
    if (ruleIds.length === 0) {
      state.notice = { tone: 'danger', title: '无法预览', message: '请至少勾选一条规则。' }
      notify()
      return
    }
    const botIds = selectedBotsInOrder(state.selectedBotIds, state.bots)
    if (botIds.length === 0) {
      state.notice = {
        tone: 'danger',
        title: '无法预览',
        message: '请至少勾选一个可用的 bot。'
      }
      notify()
      return
    }
    clearPreviewAndResult()
    state.notice = null
    state.busy = 'preview'
    notify()
    try {
      const answer = await api.requestPreview({
        revision: state.savedRevision,
        ruleIds,
        botIds
      } satisfies PreviewInput)
      state.preview = answer
      state.acknowledged = false
    } catch (error) {
      state.preview = null
      state.acknowledged = false
      state.notice = { tone: 'danger', title: '预览失败', message: normalizeError(error) }
    } finally {
      state.busy = ''
      notify()
    }
  }

  function setAcknowledgement(checked: boolean): void {
    if (isLocked()) return
    state.acknowledged = checked
    notify()
  }

  async function runConfirmWrite(): Promise<void> {
    if (isLocked()) return
    const current = state.preview
    if (!current) return
    const blocked = hasBlockingWarning(current.warnings) || current.previewId.length === 0
    if (blocked) return
    const warnings = nonBlockingWarnings(current.warnings)
    const ack = state.acknowledged
    if (warnings.length > 0 && !ack) return
    if (countPreviewWrites(current.rows) === 0) return
    const acknowledged = warnings.length > 0 ? ack : true
    state.operationResult = null
    state.notice = null
    state.busy = 'apply'
    notify()
    try {
      const answer = await api.applyPreview({
        previewId: current.previewId,
        acknowledged
      } satisfies ApplyInput)
      state.operationResult = { kind: 'apply', rows: answer.rows }
      state.canUndo = answer.canUndo
      state.preview = null
      state.acknowledged = false
    } catch (error) {
      state.preview = null
      state.acknowledged = false
      state.notice = { tone: 'danger', title: '写入失败', message: normalizeError(error) }
    } finally {
      state.busy = ''
      notify()
    }
  }

  async function runUndoWrite(): Promise<void> {
    if (isLocked()) return
    clearPreviewAndResult()
    state.notice = null
    state.busy = 'undo'
    notify()
    try {
      const answer = await api.undoLastWrite()
      state.operationResult = { kind: 'undo', rows: answer.rows }
      state.canUndo = answer.canUndo
      const hasProblems = answer.rows.some(
        (row) => row.status === 'failed' || row.status === 'skip'
      )
      state.notice = {
        tone: hasProblems ? 'warning' : 'success',
        title: hasProblems ? '撤销完成，部分 bot 已跳过' : '已撤销最近一次写入',
        message: hasProblems ? '请查看下方撤销结果和原因。' : '已恢复写入前的原稿内容。'
      }
    } catch (error) {
      state.notice = { tone: 'danger', title: '撤销失败', message: normalizeError(error) }
    } finally {
      state.busy = ''
      notify()
    }
  }

  const actions: PanelActions = {
    loadFromBackend: () => track(loadFromBackend()),
    switchTab,
    addRule,
    saveManuscript: () => track(runSaveManuscript()),
    discardDraft,
    startEdit,
    finishEdit,
    changeRuleField,
    duplicateRule,
    requestDelete,
    cancelDelete,
    confirmDelete,
    moveDraftRule,
    moveSyncRule,
    toggleRuleSelection,
    toggleBotSelection,
    refreshBotList: () => track(runRefreshBotList()),
    generatePreview: () => track(runGeneratePreview()),
    setAcknowledgement,
    confirmWrite: () => track(runConfirmWrite()),
    undoWrite: () => track(runUndoWrite())
  }

  const controller: PanelController = {
    getState(): Readonly<PanelState> {
      return state
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    actions,
    start(): Promise<void> {
      if (started) return started
      started = track(
        (async () => {
          const [tab, draft] = await Promise.all([
            persistence.loadTab(),
            persistence.loadDraft()
          ])
          state.activeTab = tab === 'sync' ? 'sync' : 'rules'
          state.draftRules = draft === null ? null : cloneRules(draft)
          await loadFromBackend()
        })()
      )
      return started
    },
    async idle(): Promise<void> {
      for (;;) {
        if (pending.size > 0) {
          await Promise.allSettled([...pending])
          continue
        }
        await Promise.all([draftWriter.idle(), tabWriter.idle()])
        if (pending.size === 0) return
      }
    },
    dispose(): void {
      disposed = true
      listeners.clear()
      void disposed
    }
  }

  return controller
}

// Re-exported so callers can validate a rule before rendering without importing helpers twice.
export { validateRule }
