import { cloneRules } from './helpers.ts'
import type { Rule } from './types.ts'

export type ActiveTab = 'rules' | 'sync'

export const UI_TAB_KEY = 'panel.activeTab'
export const UI_DRAFT_KEY = 'panel.draftRules'

export type JsonStorage = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export type PanelPersistence = {
  loadTab(): Promise<ActiveTab>
  saveTab(tab: ActiveTab): Promise<void>
  loadDraft(): Promise<Rule[] | null>
  saveDraft(draft: Rule[] | null): Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseDraft(value: unknown): Rule[] | null {
  if (!Array.isArray(value)) return null
  const rules: Rule[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      item.id.length === 0 ||
      typeof item.title !== 'string' ||
      typeof item.body !== 'string' ||
      seen.has(item.id)
    ) {
      return null
    }
    seen.add(item.id)
    rules.push({ id: item.id, title: item.title, body: item.body })
  }
  return rules
}

/**
 * Persists the panel's own draft and active tab in the plugin's private storage.
 *
 * Drafts live in `orca.storage` (storage.json), not in the components-panel atom store,
 * because html panels have no access to the components panel state. Existing components
 * panel state is left untouched.
 */
export function createStoragePersistence(storage: JsonStorage): PanelPersistence {
  return {
    async loadTab(): Promise<ActiveTab> {
      try {
        const value = await storage.get(UI_TAB_KEY)
        return value === 'sync' ? 'sync' : 'rules'
      } catch {
        return 'rules'
      }
    },
    async saveTab(tab: ActiveTab): Promise<void> {
      await storage.set(UI_TAB_KEY, tab)
    },
    async loadDraft(): Promise<Rule[] | null> {
      try {
        const draft = parseDraft(await storage.get(UI_DRAFT_KEY))
        return draft === null ? null : cloneRules(draft)
      } catch {
        return null
      }
    },
    async saveDraft(draft: Rule[] | null): Promise<void> {
      await storage.set(UI_DRAFT_KEY, draft === null ? null : cloneRules(draft))
    }
  }
}
