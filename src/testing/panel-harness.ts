import { createPanelApi, type PanelRequest } from '../ui/api.ts'
import { createPanelController, type PanelController } from '../ui/controller.ts'
import { createStoragePersistence } from '../ui/storage.ts'
import { renderPanel, textContent, type ViewChild, type ViewNode } from '../ui/view.ts'

export type TestQuery = {
  type?: string
  role?: string
  text?: string | RegExp
  label?: string | RegExp
  value?: string
  testId?: string
}

export type TestNode = {
  vnode: ViewNode
  tag: string
  text: string
  props: Record<string, unknown>
  disabled: boolean
  checked: boolean
  value: string
}

export type MountPanelOptions = {
  requests: Record<string, (input: unknown) => unknown>
  persisted?: { plugin?: Record<string, unknown> }
  storage?: Record<string, unknown>
}

type Stored = Record<string, unknown>

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

class FakeStorage {
  data: Stored = {}

  constructor(initial: Stored = {}) {
    this.data = cloneJson(initial)
  }

  async get(key: string): Promise<unknown> {
    return Object.hasOwn(this.data, key) ? cloneJson(this.data[key]) : null
  }

  async set(key: string, value: unknown): Promise<void> {
    this.data[key] = cloneJson(value)
  }
}

function ownText(node: ViewNode): string {
  return textContent(node)
}

function normalized(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function matchesText(value: string, expected: string | RegExp): boolean {
  if (typeof expected === 'string') {
    return value === expected || normalized(value) === normalized(expected)
  }
  return expected.test(value)
}

function roleOf(node: ViewNode): string | undefined {
  const explicit = node.props.role
  if (typeof explicit === 'string') return explicit
  if (node.tag === 'button') return 'button'
  if (node.tag === 'textarea') return 'textbox'
  if (node.tag === 'input') {
    const type = node.props.type ?? 'text'
    if (type === 'checkbox') return 'checkbox'
    if (type === 'radio') return 'radio'
    return 'textbox'
  }
  if (/^h[1-6]$/.test(node.tag)) return 'heading'
  return undefined
}

function matchesType(node: ViewNode, type: string): boolean {
  const props = node.props
  switch (type) {
    case 'Input':
      return node.tag === 'input' && (props.type ?? 'text') === 'text'
    case 'Textarea':
      return node.tag === 'textarea'
    case 'Checkbox':
      return node.tag === 'input' && props.type === 'checkbox'
    case 'Tabs':
      return props['data-role'] === 'tabs'
    case 'CodeView':
      return props['data-code-view'] !== undefined
    case 'Button':
      return node.tag === 'button'
    default:
      return node.tag === type || roleOf(node) === type
  }
}

function nodeMatches(node: ViewNode, query: TestQuery): boolean {
  if (query.type !== undefined && !matchesType(node, query.type)) return false
  if (query.role !== undefined && roleOf(node) !== query.role) return false
  if (query.testId !== undefined && node.props.testId !== query.testId) return false
  if (query.value !== undefined) {
    const value = node.props.value
    if (String(value ?? '') !== query.value) return false
  }
  if (query.label !== undefined) {
    const label = node.props['aria-label']
    if (typeof label !== 'string') return false
    if (typeof query.label === 'string') {
      if (label !== query.label) return false
    } else if (!query.label.test(label)) {
      return false
    }
  }
  if (query.text !== undefined) {
    if (!matchesText(ownText(node), query.text)) return false
  }
  return true
}

function toTestNode(node: ViewNode): TestNode {
  const props: Record<string, unknown> = { ...node.props }
  const isCodeView = node.props['data-code-view'] !== undefined
  props.code = isCodeView ? ownText(node) : undefined
  props.value = typeof node.props.value === 'string' ? node.props.value : ''
  props.checked = Boolean(node.props.checked)
  props.disabled = Boolean(node.props.disabled)
  return {
    vnode: node,
    tag: node.tag,
    text: ownText(node).trim(),
    props,
    disabled: Boolean(node.props.disabled),
    checked: Boolean(node.props.checked),
    value: typeof node.props.value === 'string' ? node.props.value : ''
  }
}

function walk(node: ViewNode, visit: (node: ViewNode) => void): void {
  for (const child of node.children) {
    if (typeof child !== 'string') walk(child, visit)
  }
  visit(node)
}

function findInNode(root: ViewNode, query: TestQuery): ViewNode | null {
  let found: ViewNode | null = null
  walk(root, (node) => {
    if (found) return
    if (nodeMatches(node, query)) found = node
  })
  return found
}

function findAllInNode(root: ViewNode, query: TestQuery): ViewNode[] {
  const results: ViewNode[] = []
  walk(root, (node) => {
    if (nodeMatches(node, query)) results.push(node)
  })
  return results
}

export type TestPanel = {
  readonly errors: readonly unknown[]
  readonly warnings: readonly string[]
  readonly refusals: readonly unknown[]
  readonly persisted: { plugin: Record<string, unknown>; workspace: Record<string, unknown>; storage: Record<string, unknown> }
  find(query: TestQuery): TestNode | null
  findAll(query: TestQuery): TestNode[]
  orderOf(query: TestQuery): number
  press(target: TestQuery | TestNode): Promise<void>
  pressKey(target: TestQuery | TestNode, key: string): Promise<void>
  type(
    target: TestQuery | TestNode,
    text: string,
    options?: { replace?: boolean; submit?: boolean }
  ): Promise<void>
  toggle(target: TestQuery | TestNode): Promise<void>
  select(target: TestQuery | TestNode, value: string): Promise<void>
  unmount(): Promise<void>
  state(): ReturnType<PanelController['getState']>
}

export async function mountTestPanel(options: MountPanelOptions): Promise<TestPanel> {
  const storage = new FakeStorage({
    ...(options.persisted?.plugin ?? {}),
    ...(options.storage ?? {})
  })
  const call: PanelRequest = async (name, input) => {
    const handler = options.requests[name]
    if (!handler) {
      const error = new Error(`unknown_method: ${name}`) as Error & { code?: string }
      error.code = 'unknown_method'
      throw error
    }
    return await Promise.resolve().then(() => handler(input))
  }
  const controller = createPanelController({
    api: createPanelApi(call),
    persistence: createStoragePersistence(storage)
  })
  let current: ViewNode = renderPanel(controller.getState(), controller.actions)
  let unmounted = false

  const refresh = (): void => {
    current = renderPanel(controller.getState(), controller.actions)
  }

  const update = async (result: unknown): Promise<void> => {
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      await (result as Promise<unknown>)
    }
    await controller.idle()
    refresh()
  }

  const q = (query: TestQuery): TestNode => {
    const node = findInNode(current, query)
    if (!node) throw new Error(`No element matched ${JSON.stringify(query)}`)
    return toTestNode(node)
  }

  const view: TestPanel = {
    get errors() {
      return []
    },
    get warnings() {
      return []
    },
    get refusals() {
      return []
    },
    get persisted() {
      return {
        plugin: cloneJson(storage.data),
        workspace: {},
        storage: cloneJson(storage.data)
      }
    },
    find(query: TestQuery): TestNode | null {
      const node = findInNode(current, query)
      return node ? toTestNode(node) : null
    },
    findAll(query: TestQuery): TestNode[] {
      return findAllInNode(current, query).map(toTestNode)
    },
    orderOf(query: TestQuery): number {
      let found = -1
      let index = 0
      const visit = (node: ViewNode): void => {
        if (found < 0 && nodeMatches(node, query)) found = index
        index += 1
        for (const child of node.children) {
          if (typeof child !== 'string') visit(child)
        }
      }
      visit(current)
      return found
    },
    async press(target: TestQuery | TestNode): Promise<void> {
      const node = 'vnode' in target ? target.vnode : q(target as TestQuery).vnode
      const handler = node.on?.click
      if (!handler) throw new Error('Pressed element has no click handler.')
      const result = handler({ preventDefault() {}, stopPropagation() {} })
      await update(result)
    },
    async pressKey(target: TestQuery | TestNode, key: string): Promise<void> {
      const node = 'vnode' in target ? target.vnode : q(target as TestQuery).vnode
      const handler = node.on?.keydown
      if (!handler) throw new Error('Focused element has no keydown handler.')
      const result = handler({ key, preventDefault() {}, stopPropagation() {} })
      await update(result)
    },
    async type(
      target: TestQuery | TestNode,
      text: string,
      opts = {}
    ): Promise<void> {
      const node = 'vnode' in target ? target.vnode : q(target as TestQuery).vnode
      const handler = node.on?.input
      if (!handler) throw new Error('Typed element has no input handler.')
      const previous = typeof node.props.value === 'string' ? node.props.value : ''
      const next = opts.replace ? text : previous + text
      const result = handler({ target: { value: next } })
      await update(result)
    },
    async toggle(target: TestQuery | TestNode): Promise<void> {
      const node = 'vnode' in target ? target.vnode : q(target as TestQuery).vnode
      const handler = node.on?.change
      if (!handler) throw new Error('Toggled element has no change handler.')
      const previous = Boolean(node.props.checked)
      const result = handler({ target: { checked: !previous } })
      await update(result)
    },
    async select(target: TestQuery | TestNode, value: string): Promise<void> {
      const container = 'vnode' in target ? target.vnode : q(target as TestQuery).vnode
      let tab: ViewNode | null = null
      walk(container, (node) => {
        if (node.props['data-tab-value'] === value) tab = node
      })
      if (!tab) throw new Error(`No tab with value ${JSON.stringify(value)}`)
      const handler = (tab as ViewNode).on?.click
      if (!handler) throw new Error('Selected tab has no click handler.')
      const result = handler({ preventDefault() {}, stopPropagation() {} })
      await update(result)
    },
    async unmount(): Promise<void> {
      if (unmounted) return
      unmounted = true
      await controller.idle()
      controller.dispose()
    },
    state() {
      return controller.getState()
    }
  }

  await controller.start()
  await controller.idle()
  refresh()
  return view
}
