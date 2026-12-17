import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import {
  MAX_BLOCK_CHARS,
  charLength,
  cleanBody,
  cleanTitle,
  generateBlock,
} from '../core/block.ts'
import { manuscriptWarnings, previewWarnings, validateRulesInput } from '../core/rules.ts'
import { MAX_SOUL_BYTES, planSoulChange } from '../core/soul.ts'
import type {
  ApplyInput,
  ApplyResult,
  Bot,
  ListBotsResult,
  LoadResult,
  PreviewInput,
  PreviewResult,
  Row,
  Rule,
  SaveInput,
  SaveResult,
  UndoResult,
  Warning,
} from '../core/types.ts'
import { botMapOf, loadBots, toPublicBot, type BotInfo } from './bots.ts'
import {
  backupCapacity,
  backupDescriptorOf,
  backupResourceKeysFromBatches,
  backupResourceKeysFromEntries,
  backupValueFitsLimits,
  buildBackupManifest,
  planBackup,
  readBackup,
  type BackupCapacityResult,
  type BackupDescriptor,
} from './backup-storage.ts'
import { UserError, errorCode, fail } from './errors.ts'
import { createNodeFs, type BackendFs, type FileStatLike } from './fs.ts'
import type { BotRosterSource, OrcaBotDataSource } from './roster.ts'

const KEY_MANUSCRIPT = 'botRules.manuscript'
const KEY_PREVIEWS = 'botRules.previews'
const KEY_BATCHES = 'botRules.batches'
const PREVIEW_TTL_MS = 10 * 60 * 1000
const MAX_BATCHES = 20
const CAPACITY_REASON = '存储空间不足，无法保存原文件备份，未写入'
const KEY_CAPACITY_REASON = '备份记录过多，存储键数量不足，未写入'
const VALUE_CAPACITY_REASON = '备份数据超出存储单值上限，未写入'
const PREVIEW_BATCH_ID_PLACEHOLDER = '00000000-0000-4000-8000-000000000000'

export interface BackendStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
}

export interface BackendOptions {
  botsRoot?: string
  roster?: BotRosterSource
  dataSource?: OrcaBotDataSource
  storage: BackendStorage
  fs?: BackendFs
  now?: () => number
  generateId?: () => string
}

interface ResolvedBotData {
  botsRoot: string
  roster: unknown
  scopeKey: string
}

interface ManuscriptState {
  version: 1
  rules: Rule[]
  revision: string
  revisionNumber: number
}

const DEFAULT_RULES: Rule[] = [
  {
    id: 'example-conclusion',
    title: '回复先给结论',
    body: '每次回复先给结论，再说明理由和下一步。',
  },
  {
    id: 'example-explain-first',
    title: '改动前先说明',
    body: '改动文件或设置前，先说明要改什么、为什么改。',
  },
  {
    id: 'example-report-result',
    title: '完成后说明结果',
    body: '完成后说明做了什么、验证结果和下一步。',
  },
]

interface PreviewTarget {
  botId: string
  botName: string
  folder: string
  status: 'add' | 'replace' | 'same' | 'skip'
  reason?: string
  beforeHash?: string
}

interface PreviewRecord {
  id: string
  createdAt: number
  expiresAt: number
  revision: string
  scopeKey: string
  ruleIds: string[]
  botIds: string[]
  block: string
  warnings: Warning[]
  targets: PreviewTarget[]
}

interface WrittenEntry {
  botId: string
  botName: string
  folder: string
  backupKey: string
  beforeHash: string
  afterHash: string
  beforeSize: number
  afterSize: number
  backupSize?: number
  backup?: BackupDescriptor
}

interface BatchRecord {
  id: string
  createdAt: number
  revision: string
  scopeKey?: string
  entries: WrittenEntry[]
  rows: Row[]
  undone?: boolean
  undoneAt?: number
}

function cloneRule(rule: Rule): Rule {
  return { id: rule.id, title: rule.title, body: rule.body }
}

function cloneRow(row: Row): Row {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    ...(row.reason !== undefined ? { reason: row.reason } : {}),
  }
}

function makeRow(id: string, name: string, status: Row['status'], reason?: string): Row {
  return { id, name, status, ...(reason !== undefined ? { reason } : {}) }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(Buffer.from(bytes)).digest('hex')
}

function capacityReasonFor(result: BackupCapacityResult | null): string {
  if (
    result &&
    result.keyCount > result.keyBudget &&
    result.totalBytes <= result.totalBudget
  ) {
    return KEY_CAPACITY_REASON
  }
  return CAPACITY_REASON
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function atomicWrite(
  fs: BackendFs,
  soulPath: string,
  bytes: Uint8Array,
  mode?: number,
): Promise<void> {
  const dir = dirname(soulPath)
  const name = basename(soulPath)
  const token = randomBytes(8).toString('hex')
  const tempPath = join(dir, `.${name}.orca-bot-rules-${token}.tmp`)
  let renamed = false
  try {
    await fs.writeFile(
      tempPath,
      bytes,
      mode !== undefined ? { mode: mode & 0o777 } : undefined,
    )
    await fs.rename(tempPath, soulPath)
    renamed = true
  } catch (error) {
    if (!renamed) {
      try {
        await fs.unlink(tempPath)
      } catch {
        // The temp file was never created or is already gone.
      }
    }
    throw error
  }
}

export function createBackend(options: BackendOptions) {
  const fs = options.fs ?? createNodeFs()
  const storage = options.storage
  const staticBotsRoot = options.botsRoot
  const staticRoster = options.roster
  const dataSource = options.dataSource
  const now = options.now ?? (() => Date.now())
  const generateId = options.generateId ?? (() => randomUUID())
  const lastKnownNames = new Map<string, string>()
  let lastListScope: string | null = null

  let queue: Promise<void> = Promise.resolve()

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task, task)
    queue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  function wrap<T>(task: (input: unknown) => Promise<T>): (input: unknown) => Promise<T> {
    return (input) =>
      serialize(async () => {
        try {
          return await task(input)
        } catch (error) {
          throw error instanceof UserError
            ? error
            : new UserError(/[\u4e00-\u9fff]/u.test(String((error as Error)?.message ?? ''))
                ? String((error as Error).message)
                : '操作失败，请稍后重试')
        }
      })
  }

  async function storageGetRaw(key: string): Promise<unknown> {
    try {
      return await storage.get(key)
    } catch {
      fail('读取插件存储失败')
    }
  }

  async function storageSetOrFail(key: string, value: unknown, message: string): Promise<void> {
    try {
      await storage.set(key, value)
    } catch {
      fail(message)
    }
  }

  async function readManuscript(): Promise<ManuscriptState> {
    const raw = await storageGetRaw(KEY_MANUSCRIPT)
    if (raw === null || raw === undefined) {
      const initial: ManuscriptState = {
        version: 1,
        rules: DEFAULT_RULES.map(cloneRule),
        revision: '1',
        revisionNumber: 1,
      }
      await storageSetOrFail(KEY_MANUSCRIPT, initial, '初始化原稿失败，请稍后重试')
      return initial
    }
    if (!isRecord(raw)) {
      fail('原稿数据损坏，无法读取')
    }
    const rawRules = raw.rules
    const rawRevision = raw.revision
    if (!Array.isArray(rawRules) || typeof rawRevision !== 'string') {
      fail('原稿数据损坏，无法读取')
    }
    const validated = validateRulesInput(rawRules)
    if (!validated.ok) {
      fail('原稿数据损坏，无法读取')
    }
    const rawRevisionNumber = raw.revisionNumber
    const revisionNumber =
      typeof rawRevisionNumber === 'number' &&
      Number.isInteger(rawRevisionNumber) &&
      rawRevisionNumber >= 1
        ? rawRevisionNumber
        : Number.parseInt(rawRevision, 10) || 1
    return {
      version: 1,
      rules: validated.rules,
      revision: rawRevision,
      revisionNumber,
    }
  }

  async function writeManuscript(state: ManuscriptState): Promise<void> {
    await storageSetOrFail(KEY_MANUSCRIPT, state, '保存原稿失败，请稍后重试')
  }

  async function readPreviews(): Promise<Record<string, PreviewRecord>> {
    const raw = await storageGetRaw(KEY_PREVIEWS)
    if (!isRecord(raw) || !isRecord(raw.previews)) return {}
    const result: Record<string, PreviewRecord> = {}
    for (const [id, value] of Object.entries(raw.previews)) {
      if (!isRecord(value)) continue
      if (
        typeof value.expiresAt !== 'number' ||
        typeof value.revision !== 'string' ||
        typeof value.scopeKey !== 'string' ||
        typeof value.block !== 'string' ||
        !Array.isArray(value.ruleIds) ||
        !Array.isArray(value.botIds) ||
        !Array.isArray(value.targets) ||
        !Array.isArray(value.warnings)
      ) {
        continue
      }
      result[id] = value as unknown as PreviewRecord
    }
    return result
  }

  async function writePreviews(previews: Record<string, PreviewRecord>): Promise<void> {
    await storageSetOrFail(KEY_PREVIEWS, { version: 1, previews }, '保存预览记录失败，请稍后重试')
  }

  async function clearPreviewsBestEffort(): Promise<void> {
    try {
      const previews = await readPreviews()
      if (Object.keys(previews).length > 0) {
        await writePreviews({})
      }
    } catch {
      // Clearing stale previews is best effort; each apply also checks expiry and revision.
    }
  }

  async function readBatches(): Promise<BatchRecord[]> {
    const raw = await storageGetRaw(KEY_BATCHES)
    if (!isRecord(raw) || !Array.isArray(raw.batches)) return []
    const batches: BatchRecord[] = []
    for (const value of raw.batches) {
      if (
        !isRecord(value) ||
        typeof value.id !== 'string' ||
        !Array.isArray(value.entries) ||
        !Array.isArray(value.rows)
      ) {
        continue
      }
      batches.push(value as unknown as BatchRecord)
    }
    return batches
  }

  async function writeBatches(batches: BatchRecord[], failMessage: string): Promise<void> {
    await storageSetOrFail(KEY_BATCHES, { version: 1, batches }, failMessage)
  }

  function canUndoFromBatches(batches: BatchRecord[]): boolean {
    if (batches.length === 0) return false
    const last = batches[batches.length - 1]
    return last.undone !== true && Array.isArray(last.entries) && last.entries.length > 0
  }

  async function resolveBotData(): Promise<ResolvedBotData> {
    if (dataSource) {
      try {
        const data = await dataSource()
        if (
          !isRecord(data) ||
          typeof data.botsRoot !== 'string' ||
          data.botsRoot.length === 0 ||
          typeof data.scopeKey !== 'string' ||
          data.scopeKey.length === 0
        ) {
          fail('读取本机 bot 名单失败')
        }
        return {
          botsRoot: data.botsRoot,
          roster: data.roster,
          scopeKey: data.scopeKey,
        }
      } catch (error) {
        if (error instanceof UserError) throw error
        fail('读取本机 bot 名单失败')
      }
    }
    if (!staticBotsRoot || !staticRoster) {
      fail('后台配置不完整，无法读取本机 bot')
    }
    let raw: unknown
    try {
      raw = await staticRoster()
    } catch (error) {
      if (error instanceof UserError) throw error
      fail('读取本机 bot 名单失败')
    }
    const botsRoot = resolve(staticBotsRoot)
    return {
      botsRoot,
      roster: raw,
      scopeKey: `static:${botsRoot.toLowerCase()}`,
    }
  }

  function nameKey(scopeKey: string, botId: string): string {
    return `${scopeKey}\0${botId}`
  }

  async function scanAndRemember(data: ResolvedBotData): Promise<BotInfo[]> {
    const bots = await loadBots(data.botsRoot, fs, async () => data.roster)
    for (const bot of bots) {
      lastKnownNames.set(nameKey(data.scopeKey, bot.id), bot.name)
    }
    return bots
  }

  async function currentCanUndo(): Promise<boolean> {
    return canUndoFromBatches(await readBatches())
  }

  async function findDropCount(
    manuscript: ManuscriptState,
    batches: BatchRecord[],
    newBatch: BatchRecord,
  ): Promise<{ drops: number | null; last: BackupCapacityResult | null }> {
    const maxDrop = batches.length > 0 ? batches.length - 1 : 0
    let last: BackupCapacityResult | null = null
    for (let drops = 0; drops <= maxDrop; drops += 1) {
      const planned = [...batches.slice(drops), newBatch]
      last = await backupCapacity(storage, manuscript, planned, {
        manuscript: KEY_MANUSCRIPT,
        batches: KEY_BATCHES,
      })
      if (last.fits) return { drops, last }
    }
    return { drops: null, last }
  }

  async function cleanupUnreferencedKeys(
    candidateKeys: Iterable<string>,
    keptBatches: readonly BatchRecord[],
    stagedEntries: readonly WrittenEntry[] = [],
  ): Promise<void> {
    const keep = backupResourceKeysFromBatches(keptBatches)
    for (const key of backupResourceKeysFromEntries(stagedEntries)) {
      keep.add(key)
    }
    for (const key of new Set(candidateKeys)) {
      if (keep.has(key)) continue
      try {
        await storage.delete(key)
      } catch {
        // Cleanup is best effort; capacity was reserved for the operation.
      }
    }
  }

  function resourceKeysForBatches(batches: readonly BatchRecord[]): string[] {
    return [...backupResourceKeysFromBatches(batches)]
  }

  async function handleLoad(_input: unknown): Promise<LoadResult> {
    const state = await readManuscript()
    return {
      rules: state.rules.map(cloneRule),
      revision: state.revision,
      warnings: manuscriptWarnings(state.rules),
      canUndo: await currentCanUndo(),
    }
  }

  async function handleSave(input: unknown): Promise<SaveResult> {
    if (!isRecord(input)) fail('保存内容格式无效')
    const rulesInput = input.rules
    const revisionInput = input.revision
    const validated = validateRulesInput(rulesInput)
    if (!validated.ok) fail(validated.error ?? '规则原稿格式无效')
    if (typeof revisionInput !== 'string' || revisionInput.length === 0) {
      fail('原稿版本无效，请重新载入')
    }
    const state = await readManuscript()
    if (revisionInput !== state.revision) {
      fail('原稿已被修改，请重新载入后再保存')
    }
    const nextRevisionNumber = state.revisionNumber + 1
    const nextState: ManuscriptState = {
      version: 1,
      rules: validated.rules,
      revision: String(nextRevisionNumber),
      revisionNumber: nextRevisionNumber,
    }
    await writeManuscript(nextState)
    return {
      rules: nextState.rules.map(cloneRule),
      revision: nextState.revision,
      warnings: manuscriptWarnings(nextState.rules),
      canUndo: await currentCanUndo(),
    }
  }

  async function handleListBots(_input: unknown): Promise<ListBotsResult> {
    const data = await resolveBotData()
    const bots = await scanAndRemember(data)
    lastListScope = data.scopeKey
    await clearPreviewsBestEffort()
    return { bots: bots.map(toPublicBot) }
  }

  async function handlePreview(input: unknown): Promise<PreviewResult> {
    if (!isRecord(input)) fail('预览内容格式无效')
    const revisionInput = input.revision
    const ruleIdsInput = input.ruleIds
    const botIdsInput = input.botIds
    if (typeof revisionInput !== 'string' || revisionInput.length === 0) {
      fail('原稿版本无效，请重新载入')
    }
    if (!Array.isArray(ruleIdsInput) || ruleIdsInput.length === 0) {
      fail('请至少选择一条规则')
    }
    if (!Array.isArray(botIdsInput) || botIdsInput.length === 0) {
      fail('请至少选择一个 bot')
    }
    if (!ruleIdsInput.every((id) => typeof id === 'string')) {
      fail('所选规则无效，请重新选择')
    }
    if (!botIdsInput.every((id) => typeof id === 'string')) {
      fail('所选 bot 无效，请重新选择')
    }

    const state = await readManuscript()
    if (revisionInput !== state.revision) {
      fail('原稿已更新，请重新载入后再预览')
    }

    const ruleIds = [...new Set(ruleIdsInput as string[])]
    const botIds = [...new Set(botIdsInput as string[])]
    if (ruleIds.length === 0) fail('请至少选择一条规则')
    if (botIds.length === 0) fail('请至少选择一个 bot')

    const rulesById = new Map<string, Rule>()
    for (const rule of state.rules) rulesById.set(rule.id, rule)
    const selectedRules: Rule[] = []
    for (const id of ruleIds) {
      const rule = rulesById.get(id)
      if (!rule) fail('所选规则不存在，请刷新原稿后重试')
      selectedRules.push(cloneRule(rule))
    }

    const block = generateBlock(selectedRules)
    const warnings = previewWarnings(selectedRules)
    if (charLength(block) > MAX_BLOCK_CHARS) {
      warnings.push({
        message: `公共段超过 ${MAX_BLOCK_CHARS} 字上限（当前 ${charLength(block)} 字）`,
        blocking: true,
      })
    }
    const blocked = warnings.some((warning) => warning.blocking)

    const data = await resolveBotData()
    if (lastListScope !== null && lastListScope !== data.scopeKey) {
      fail('Orca 资料已切换，请重新读取本机 bot 后再预览')
    }
    const bots = await scanAndRemember(data)
    const botMap = botMapOf(bots)
    const rows: Row[] = []
    const targets: PreviewTarget[] = []
    const capacityCandidates: Array<{
      row: Row
      target: PreviewTarget
      bytes: Uint8Array
      nextBytes: Uint8Array
    }> = []
    for (const botId of botIds) {
      const info = botMap.get(botId)
      if (!info) {
        const fallbackName = lastKnownNames.get(nameKey(data.scopeKey, botId)) ?? botId
        rows.push(makeRow(botId, fallbackName, 'skip', 'bot 已不在名单里'))
        targets.push({
          botId,
          botName: fallbackName,
          folder: '',
          status: 'skip',
          reason: 'bot 已不在名单里',
        })
        continue
      }
      if (info.disabledReason) {
        rows.push(makeRow(botId, info.name, 'skip', info.disabledReason))
        targets.push({
          botId,
          botName: info.name,
          folder: info.folder,
          status: 'skip',
          reason: info.disabledReason,
        })
        continue
      }
      let stat: FileStatLike
      try {
        stat = await fs.lstat(info.soulPath)
      } catch (error) {
        const code = errorCode(error)
        const reason = code === 'ENOENT' || code === 'ENOTDIR' ? 'SOUL.md 不存在' : '读不到 SOUL.md'
        rows.push(makeRow(botId, info.name, 'skip', reason))
        targets.push({
          botId,
          botName: info.name,
          folder: info.folder,
          status: 'skip',
          reason,
        })
        continue
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        const reason = 'SOUL.md 不是普通文件'
        rows.push(makeRow(botId, info.name, 'skip', reason))
        targets.push({
          botId,
          botName: info.name,
          folder: info.folder,
          status: 'skip',
          reason,
        })
        continue
      }
      if (stat.size > MAX_SOUL_BYTES) {
        const reason = 'SOUL.md 过大'
        rows.push(makeRow(botId, info.name, 'skip', reason))
        targets.push({
          botId,
          botName: info.name,
          folder: info.folder,
          status: 'skip',
          reason,
        })
        continue
      }
      let bytes: Uint8Array
      try {
        bytes = await fs.readFile(info.soulPath)
      } catch (error) {
        const code = errorCode(error)
        const reason = code === 'ENOENT' ? 'SOUL.md 不存在' : '读不到 SOUL.md'
        rows.push(makeRow(botId, info.name, 'skip', reason))
        targets.push({
          botId,
          botName: info.name,
          folder: info.folder,
          status: 'skip',
          reason,
        })
        continue
      }
      const plan = planSoulChange(bytes, block)
      if (plan.status === 'skip') {
        const reason = plan.reason ?? 'SOUL.md 无法写入'
        rows.push(makeRow(botId, info.name, 'skip', reason))
        targets.push({
          botId,
          botName: info.name,
          folder: info.folder,
          status: 'skip',
          reason,
        })
        continue
      }
      const row = makeRow(botId, info.name, plan.status)
      const target: PreviewTarget = {
        botId,
        botName: info.name,
        folder: info.folder,
        status: plan.status,
        beforeHash: sha256(bytes),
      }
      rows.push(row)
      targets.push(target)
      if ((plan.status === 'add' || plan.status === 'replace') && plan.nextBytes) {
        capacityCandidates.push({
          row,
          target,
          bytes,
          nextBytes: plan.nextBytes,
        })
      }
    }

    const createdAt = now()
    const expiresAt = createdAt + PREVIEW_TTL_MS
    if (blocked) {
      await clearPreviewsBestEffort()
      return { previewId: '', expiresAt, block, warnings, rows }
    }

    if (capacityCandidates.length > 0) {
      const batchesForCapacity = await readBatches()
      const acceptedEntries: WrittenEntry[] = []
      for (const candidate of capacityCandidates) {
        const backupPlan = planBackup(candidate.bytes)
        const manifest = buildBackupManifest({
          batchId: PREVIEW_BATCH_ID_PLACEHOLDER,
          index: acceptedEntries.length,
          botId: candidate.target.botId,
          folder: candidate.target.folder,
          botName: candidate.target.botName,
          createdAt,
          plan: backupPlan,
        })
        if (
          !backupPlan.unique.every((chunk) => backupValueFitsLimits(chunk)) ||
          !backupValueFitsLimits(manifest)
        ) {
          candidate.row.status = 'skip'
          candidate.row.reason = VALUE_CAPACITY_REASON
          candidate.target.status = 'skip'
          candidate.target.reason = VALUE_CAPACITY_REASON
          continue
        }
        const tentative: WrittenEntry = {
          botId: candidate.target.botId,
          botName: candidate.target.botName,
          folder: candidate.target.folder,
          backupKey: manifest.key,
          beforeHash: backupPlan.hash,
          afterHash: sha256(candidate.nextBytes),
          beforeSize: backupPlan.length,
          afterSize: candidate.nextBytes.length,
          backupSize: manifest.entryBytes,
          backup: backupDescriptorOf(backupPlan),
        }
        const tentativeBatch: BatchRecord = {
          id: PREVIEW_BATCH_ID_PLACEHOLDER,
          createdAt,
          revision: state.revision,
          entries: [...acceptedEntries, tentative],
          rows: rows.map(cloneRow),
          undone: false,
        }
        const { drops, last } = await findDropCount(
          state,
          batchesForCapacity,
          tentativeBatch,
        )
        if (drops === null) {
          const reason = capacityReasonFor(last)
          candidate.row.status = 'skip'
          candidate.row.reason = reason
          candidate.target.status = 'skip'
          candidate.target.reason = reason
          continue
        }
        acceptedEntries.push(tentative)
      }
    }

    const previewId = generateId()
    const record: PreviewRecord = {
      id: previewId,
      createdAt,
      expiresAt,
      revision: state.revision,
      scopeKey: data.scopeKey,
      ruleIds,
      botIds,
      block,
      warnings,
      targets,
    }
    await writePreviews({ [previewId]: record })
    return { previewId, expiresAt, block, warnings, rows }
  }

  async function handleApply(input: unknown): Promise<ApplyResult> {
    if (!isRecord(input)) fail('确认内容格式无效')
    const previewIdInput = input.previewId
    const acknowledgedInput = input.acknowledged
    if (typeof previewIdInput !== 'string' || previewIdInput.length === 0) {
      fail('预览号无效，请重新预览')
    }
    if (acknowledgedInput !== undefined && typeof acknowledgedInput !== 'boolean') {
      fail('确认参数无效')
    }
    const acknowledged = acknowledgedInput === true
    const previewId = previewIdInput

    const previews = await readPreviews()
    const preview = previews[previewId]
    if (!preview) fail('预览号无效或已使用，请重新预览')
    const timestamp = now()
    if (timestamp >= preview.expiresAt) {
      delete previews[previewId]
      try {
        await writePreviews(previews)
      } catch {
        // Expired preview is rejected either way.
      }
      fail('预览已过期，请重新预览')
    }

    const state = await readManuscript()
    if (preview.revision !== state.revision) {
      delete previews[previewId]
      try {
        await writePreviews(previews)
      } catch {
        // Revision mismatch is rejected either way.
      }
      fail('原稿已修改，请重新预览')
    }
    const rulesById = new Map<string, Rule>()
    for (const rule of state.rules) rulesById.set(rule.id, rule)
    const selectedRules: Rule[] = []
    for (const id of preview.ruleIds) {
      const rule = rulesById.get(id)
      if (rule) selectedRules.push(rule)
    }
    if (selectedRules.length !== preview.ruleIds.length) {
      fail('预览内容已失效，请重新预览')
    }
    if (generateBlock(selectedRules) !== preview.block) {
      fail('预览内容已失效，请重新预览')
    }
    if (preview.warnings.length > 0 && !acknowledged) {
      fail('有需要留意的提示，请先勾选「已看过提示」再确认写入')
    }

    const data = await resolveBotData()
    if (preview.scopeKey !== data.scopeKey) {
      fail('Orca 资料已切换，请重新预览后再写入')
    }
    const bots = await scanAndRemember(data)
    delete previews[previewId]
    await writePreviews(previews)
    const botMap = botMapOf(bots)
    const rows: Row[] = []
    const written: WrittenEntry[] = []
    const batchId = generateId()
    let batches = await readBatches()
    let persistedBatches = [...batches]

    for (let index = 0; index < preview.botIds.length; index += 1) {
      const botId = preview.botIds[index]
      const target = preview.targets.find((item) => item.botId === botId)
      const fallbackName =
        target?.botName ?? lastKnownNames.get(nameKey(data.scopeKey, botId)) ?? botId
      const info = botMap.get(botId)
      if (!info) {
        rows.push(makeRow(botId, fallbackName, 'skip', 'bot 已不在名单里'))
        continue
      }
      if (!target) {
        rows.push(makeRow(botId, info.name, 'skip', '预览记录不完整，请重新预览'))
        continue
      }
      if (target.folder !== info.folder) {
        rows.push(makeRow(botId, info.name, 'skip', 'bot 已不在名单里或目录已变化'))
        continue
      }
      if (target.status === 'skip') {
        rows.push(makeRow(botId, info.name, 'skip', target.reason ?? '跳过'))
        continue
      }
      if (info.disabledReason) {
        rows.push(makeRow(botId, info.name, 'skip', info.disabledReason))
        continue
      }

      let stat: FileStatLike
      let bytes: Uint8Array
      try {
        stat = await fs.lstat(info.soulPath)
        if (stat.isSymbolicLink() || !stat.isFile()) {
          rows.push(makeRow(botId, info.name, 'skip', '预览后文件不再是普通文件'))
          continue
        }
        if (stat.size > MAX_SOUL_BYTES) {
          rows.push(makeRow(botId, info.name, 'skip', '预览后文件已被修改'))
          continue
        }
        bytes = await fs.readFile(info.soulPath)
      } catch (error) {
        const code = errorCode(error)
        rows.push(
          makeRow(
            botId,
            info.name,
            'skip',
            code === 'ENOENT' ? '预览后文件不存在或无法读取' : '预览后文件无法读取',
          ),
        )
        continue
      }
      const currentHash = sha256(bytes)
      if (currentHash !== target.beforeHash) {
        rows.push(makeRow(botId, info.name, 'skip', '预览后文件已被修改'))
        continue
      }
      const plan = planSoulChange(bytes, preview.block)
      if (plan.status === 'skip' || plan.status === 'same' || plan.status !== target.status) {
        if (plan.status === 'skip') {
          rows.push(makeRow(botId, info.name, 'skip', plan.reason ?? '跳过'))
        } else if (plan.status === 'same' && target.status === 'same') {
          rows.push(makeRow(botId, info.name, 'same'))
        } else {
          rows.push(makeRow(botId, info.name, 'skip', '预览后文件已被修改'))
        }
        continue
      }
      const nextBytes = plan.nextBytes
      if (!nextBytes) {
        rows.push(makeRow(botId, info.name, 'skip', '无法生成写入内容'))
        continue
      }

      const afterHash = sha256(nextBytes)
      const backupPlan = planBackup(bytes)
      if (!backupPlan.unique.every((chunk) => backupValueFitsLimits(chunk))) {
        rows.push(makeRow(botId, info.name, 'failed', VALUE_CAPACITY_REASON))
        continue
      }
      const backupCreatedAt = now()
      const builtManifest = buildBackupManifest({
        batchId,
        index: written.length,
        botId,
        folder: info.folder,
        botName: info.name,
        createdAt: backupCreatedAt,
        plan: backupPlan,
      })
      if (!backupValueFitsLimits(builtManifest)) {
        rows.push(makeRow(botId, info.name, 'failed', VALUE_CAPACITY_REASON))
        continue
      }
      const tentativeEntry: WrittenEntry = {
        botId,
        botName: info.name,
        folder: info.folder,
        backupKey: builtManifest.key,
        beforeHash: currentHash,
        afterHash,
        beforeSize: bytes.length,
        afterSize: nextBytes.length,
        backupSize: builtManifest.entryBytes,
        backup: backupDescriptorOf(backupPlan),
      }
      const tentativeBatch: BatchRecord = {
        id: batchId,
        createdAt: backupCreatedAt,
        revision: state.revision,
        entries: [...written, tentativeEntry],
        rows: rows.map(cloneRow),
        undone: false,
      }
      const { drops, last } = await findDropCount(state, batches, tentativeBatch)
      if (drops === null) {
        rows.push(makeRow(botId, info.name, 'failed', capacityReasonFor(last)))
        continue
      }
      if (drops > 0) {
        const droppedBatches = batches.slice(0, drops)
        const keptBatches = batches.slice(drops)
        const protectedKeys = backupResourceKeysFromBatches(keptBatches)
        for (const key of backupResourceKeysFromEntries(written)) {
          protectedKeys.add(key)
        }
        for (const chunk of backupPlan.unique) protectedKeys.add(chunk.key)
        const beforeDropBatches = batches
        batches = keptBatches
        try {
          await writeBatches(batches, '整理旧备份失败，请稍后重试')
        } catch {
          batches = beforeDropBatches
          rows.push(makeRow(botId, info.name, 'failed', '整理旧备份失败，未写入'))
          continue
        }
        persistedBatches = [...batches]
        for (const key of resourceKeysForBatches(droppedBatches)) {
          if (protectedKeys.has(key)) continue
          try {
            await storage.delete(key)
          } catch {
            // Dropped record cleanup is best effort.
          }
        }
      }
      const liveResourceKeys = backupResourceKeysFromBatches(batches)
      for (const key of backupResourceKeysFromEntries(written)) {
        liveResourceKeys.add(key)
      }
      const newResourceKeys: string[] = []
      try {
        for (const chunk of backupPlan.unique) {
          if (liveResourceKeys.has(chunk.key)) continue
          await storage.set(chunk.key, chunk.record)
          newResourceKeys.push(chunk.key)
        }
        await storage.set(builtManifest.key, builtManifest.record)
        newResourceKeys.push(builtManifest.key)
      } catch {
        await cleanupUnreferencedKeys(
          [...newResourceKeys, ...backupPlan.unique.map((chunk) => chunk.key)],
          batches,
          written,
        )
        rows.push(makeRow(botId, info.name, 'failed', '备份失败，未写入'))
        continue
      }
      try {
        await atomicWrite(fs, info.soulPath, nextBytes, stat.mode)
      } catch {
        await cleanupUnreferencedKeys(
          [builtManifest.key, ...backupPlan.unique.map((chunk) => chunk.key)],
          batches,
          written,
        )
        rows.push(makeRow(botId, info.name, 'failed', '写入失败，原文件未改动'))
        continue
      }
      written.push(tentativeEntry)
      rows.push(
        makeRow(botId, info.name, plan.status === 'add' ? 'added' : 'replaced'),
      )
    }

    if (written.length === 0) {
      return { rows, canUndo: await currentCanUndo() }
    }

    const batch: BatchRecord = {
      id: batchId,
      createdAt: now(),
      revision: state.revision,
      scopeKey: data.scopeKey,
      entries: written,
      rows: rows.map(cloneRow),
      undone: false,
    }
    batches.push(batch)
    const dropped: BatchRecord[] = []
    while (batches.length > MAX_BATCHES) {
      const old = batches.shift()
      if (old) dropped.push(old)
    }
    try {
      await writeBatches(batches, '保存写入记录失败，请稍后重试')
    } catch {
      let rollbackOk = true
      for (const entry of written) {
        try {
          const backup = await readBackup(storage, entry)
          if (!backup.ok) {
            rollbackOk = false
            continue
          }
          const soulPath = join(data.botsRoot, entry.folder, 'SOUL.md')
          const stat = await fs.lstat(soulPath)
          await atomicWrite(fs, soulPath, backup.bytes, stat.mode)
        } catch {
          rollbackOk = false
        }
      }
      await cleanupUnreferencedKeys(
        [...backupResourceKeysFromEntries(written)],
        persistedBatches,
        [],
      )
      if (rollbackOk) {
        fail('保存写入记录失败，已恢复原文件')
      }
      fail('保存写入记录失败，部分文件已写入，请检查')
    }
    const keptResourceKeys = backupResourceKeysFromBatches(batches)
    for (const old of dropped) {
      for (const key of resourceKeysForBatches([old])) {
        if (keptResourceKeys.has(key)) continue
        try {
          await storage.delete(key)
        } catch {
          // Expired backups are best effort to remove.
        }
      }
    }
    return { rows, canUndo: canUndoFromBatches(batches) }
  }

  async function handleUndo(_input: unknown): Promise<UndoResult> {
    const batches = await readBatches()
    if (!canUndoFromBatches(batches)) {
      fail('没有可撤销的写入')
    }
    const batch = batches[batches.length - 1]
    const data = await resolveBotData()
    if (typeof batch.scopeKey !== 'string' || batch.scopeKey.length === 0) {
      fail('写入记录缺少资料信息，无法确认要撤销哪份资料，未恢复任何文件')
    }
    if (batch.scopeKey !== data.scopeKey) {
      fail('当前 Orca 资料与写入时不同，未撤销；请切回写入时的资料后再试')
    }
    const bots = await scanAndRemember(data)
    const botMap = botMapOf(bots)
    batch.undone = true
    batch.undoneAt = now()
    await writeBatches(batches, '保存撤销状态失败，请稍后重试')

    const rows: Row[] = []
    for (const entry of batch.entries) {
      const info = botMap.get(entry.botId)
      const rowName = info?.name ?? entry.botName
      if (!info) {
        rows.push(makeRow(entry.botId, rowName, 'skip', 'bot 已不在名单里'))
        continue
      }
      if (info.folder !== entry.folder) {
        rows.push(makeRow(entry.botId, rowName, 'skip', 'bot 所在目录已变化'))
        continue
      }
      if (info.disabledReason) {
        rows.push(makeRow(entry.botId, rowName, 'skip', info.disabledReason))
        continue
      }
      let stat: FileStatLike
      let currentBytes: Uint8Array
      try {
        stat = await fs.lstat(info.soulPath)
        if (stat.isSymbolicLink() || !stat.isFile()) {
          rows.push(makeRow(entry.botId, rowName, 'skip', '写入后文件已被修改或不存在'))
          continue
        }
        currentBytes = await fs.readFile(info.soulPath)
      } catch {
        rows.push(makeRow(entry.botId, rowName, 'skip', '写入后文件已被修改或不存在'))
        continue
      }
      if (sha256(currentBytes) !== entry.afterHash) {
        rows.push(makeRow(entry.botId, rowName, 'skip', '写入后文件已被修改'))
        continue
      }
      const backup = await readBackup(storage, entry)
      if (!backup.ok) {
        rows.push(
          makeRow(
            entry.botId,
            rowName,
            'failed',
            backup.kind === 'read'
              ? '读取备份失败，未恢复'
              : '备份缺失或损坏，未恢复',
          ),
        )
        continue
      }
      try {
        await atomicWrite(fs, info.soulPath, backup.bytes, stat.mode)
      } catch {
        rows.push(makeRow(entry.botId, rowName, 'failed', '恢复失败，文件未改动'))
        continue
      }
      rows.push(makeRow(entry.botId, rowName, 'restored'))
    }

    const olderBatches = batches.slice(0, -1)
    await cleanupUnreferencedKeys(
      backupResourceKeysFromEntries(batch.entries),
      olderBatches,
      [],
    )
    return { rows, canUndo: canUndoFromBatches(batches) }
  }

  return {
    load: wrap(handleLoad),
    save: wrap(handleSave),
    listBots: wrap(handleListBots),
    preview: wrap(handlePreview),
    apply: wrap(handleApply),
    undo: wrap(handleUndo),
  }
}

export type BackendHandlers = ReturnType<typeof createBackend>
