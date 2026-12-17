import type { PanelController } from './controller.ts'
import { renderPanel, type ViewChild, type ViewNode } from './view.ts'

const EVENT_TYPES = ['click', 'input', 'change', 'keydown'] as const
type EventType = (typeof EVENT_TYPES)[number]

type ChildRecord = { vnode: ViewChild; node: Node }

const recordsMap = new WeakMap<Node, ChildRecord[]>()
const vnodeMap = new WeakMap<Element, ViewNode>()

function isViewNode(value: ViewChild): value is ViewNode {
  return typeof value === 'object'
}

function isElementNode(value: unknown): value is Element {
  return typeof value === 'object' && value !== null && 'tagName' in value
}

function applyProp(el: Element, name: string, value: unknown): void {
  if (name === 'key' || name === 'on' || name === 'description') return
  if (name === 'class') {
    el.setAttribute('class', value === null || value === undefined ? '' : String(value))
    return
  }
  if (name === 'value') {
    const input = el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
    const next = value === null || value === undefined ? '' : String(value)
    if (input.value !== next) input.value = next
    return
  }
  if (name === 'checked') {
    const input = el as HTMLInputElement
    const next = Boolean(value)
    if (input.checked !== next) input.checked = next
    return
  }
  if (name === 'disabled') {
    const control = el as HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement
    if (typeof control.disabled === 'boolean') control.disabled = Boolean(value)
    if (value) el.setAttribute('disabled', '')
    else el.removeAttribute('disabled')
    return
  }
  if (value === null || value === undefined || value === false) {
    el.removeAttribute(name)
    return
  }
  if (value === true) {
    el.setAttribute(name, '')
    return
  }
  el.setAttribute(name, String(value))
}

function setProps(
  el: Element,
  previous: Record<string, unknown>,
  next: Record<string, unknown>
): void {
  for (const name of Object.keys(previous)) {
    if (name === 'key' || name === 'on' || name === 'description') continue
    if (!Object.hasOwn(next, name)) {
      if (name === 'value' || name === 'checked' || name === 'disabled') continue
      el.removeAttribute(name)
    }
  }
  for (const [name, value] of Object.entries(next)) {
    applyProp(el, name, value)
  }
}

function attachListeners(el: Element): void {
  for (const type of EVENT_TYPES) {
    el.addEventListener(type, (event) => {
      const current = vnodeMap.get(el)
      const handler = current?.on?.[type as EventType]
      if (!handler) return
      const wasFocused = document.activeElement === el
      const handleKind = el.getAttribute('data-drag-handle')
      const ruleId = el.getAttribute('data-rule-id')
      const result = handler(event as never)
      void result
      if (type === 'keydown' && wasFocused && handleKind && ruleId) {
        if (el.isConnected) {
          if (document.activeElement !== el && typeof (el as HTMLElement).focus === 'function') {
            ;(el as HTMLElement).focus({ preventScroll: true })
          }
        } else {
          const next = document.querySelector(
            `[data-drag-handle="${handleKind}"][data-rule-id="${ruleId.replace(/["\\]/g, '\\$&')}"]`
          )
          if (next && typeof (next as HTMLElement).focus === 'function') {
            ;(next as HTMLElement).focus({ preventScroll: true })
          }
        }
      }
    })
  }
}

function createNode(vnode: ViewChild): Node {
  if (typeof vnode === 'string') return document.createTextNode(vnode)
  const el = document.createElement(vnode.tag)
  vnodeMap.set(el, vnode)
  attachListeners(el)
  setProps(el, {}, vnode.props)
  recordsMap.set(el, [])
  patchChildren(el, [], vnode.children)
  return el
}

function patchNode(parent: Node, record: ChildRecord, next: ViewChild): Node {
  const previous = record.vnode
  const oldNode = record.node
  if (typeof previous === 'string' && typeof next === 'string') {
    if (previous !== next) oldNode.textContent = next
    record.vnode = next
    return oldNode
  }
  if (
    typeof previous === 'string' ||
    typeof next === 'string' ||
    previous.tag !== next.tag
  ) {
    const newNode = createNode(next)
    if (oldNode.parentNode === parent) parent.replaceChild(newNode, oldNode)
    record.vnode = next
    record.node = newNode
    return newNode
  }
  const el = oldNode as Element
  vnodeMap.set(el, next)
  setProps(el, previous.props, next.props)
  patchChildren(el, recordsMap.get(el) ?? [], next.children)
  record.vnode = next
  return oldNode
}

function patchChildren(parent: Node, oldRecords: ChildRecord[], nextChildren: ViewChild[]): void {
  const oldByKey = new Map<string, ChildRecord>()
  const oldUnkeyed: ChildRecord[] = []
  for (const record of oldRecords) {
    if (isViewNode(record.vnode) && record.vnode.key !== undefined) {
      oldByKey.set(record.vnode.key, record)
    } else {
      oldUnkeyed.push(record)
    }
  }
  const consumed = new Set<ChildRecord>()
  const newRecords: ChildRecord[] = []
  let unkeyedCursor = 0

  for (const child of nextChildren) {
    if (isViewNode(child) && child.key !== undefined) {
      const existing = oldByKey.get(child.key)
      if (existing) {
        oldByKey.delete(child.key)
        consumed.add(existing)
        const node = patchNode(parent, existing, child)
        newRecords.push({ vnode: child, node })
      } else {
        const node = createNode(child)
        newRecords.push({ vnode: child, node })
      }
    } else {
      const existing = oldUnkeyed[unkeyedCursor]
      if (existing) {
        unkeyedCursor += 1
        consumed.add(existing)
        const node = patchNode(parent, existing, child)
        newRecords.push({ vnode: child, node })
      } else {
        const node = createNode(child)
        newRecords.push({ vnode: child, node })
      }
    }
  }

  for (const record of oldRecords) {
    if (consumed.has(record)) continue
    if (record.node.parentNode === parent) parent.removeChild(record.node)
  }

  let reference = parent.firstChild
  for (const record of newRecords) {
    const node = record.node
    if (node === reference) {
      reference = reference.nextSibling
    } else {
      parent.insertBefore(node, reference)
    }
  }
  recordsMap.set(parent, newRecords)
}

type DragKind = 'rules' | 'sync'

type DragState = {
  kind: DragKind
  ruleId: string
  item: HTMLElement
  list: HTMLElement
  handle: HTMLButtonElement
  pointerId: number
  startX: number
  startY: number
  moved: boolean
  insertionIndex: number
}

function hasAttribute(el: Element, name: string): boolean {
  return el.hasAttribute(name)
}

function sortItems(list: HTMLElement, dragged?: HTMLElement): HTMLElement[] {
  const items: HTMLElement[] = []
  for (const child of Array.from(list.children)) {
    if (!isElementNode(child) || !hasAttribute(child, 'data-sort-item')) continue
    if (dragged && child === dragged) continue
    items.push(child as HTMLElement)
  }
  return items
}

function clearDropMarkers(list: HTMLElement): void {
  for (const child of Array.from(list.children)) {
    if (!isElementNode(child)) continue
    child.classList.remove('drop-before', 'drop-after')
  }
}

function markDrop(list: HTMLElement, dragged: HTMLElement, insertionIndex: number): void {
  clearDropMarkers(list)
  const items = sortItems(list, dragged)
  if (items.length === 0) return
  if (insertionIndex >= items.length) {
    items[items.length - 1].classList.add('drop-after')
  } else {
    items[Math.max(0, insertionIndex)].classList.add('drop-before')
  }
}

function insertionIndexAt(list: HTMLElement, dragged: HTMLElement, clientY: number): number {
  const items = sortItems(list, dragged)
  let index = items.length
  for (let i = 0; i < items.length; i += 1) {
    const rect = items[i].getBoundingClientRect()
    if (clientY < rect.top + rect.height / 2) {
      index = i
      break
    }
  }
  return Math.max(0, Math.min(items.length, index))
}

function installDrag(root: HTMLElement, controller: PanelController): () => void {
  let drag: DragState | null = null

  function removeWindowListeners(): void {
    window.removeEventListener('pointermove', onPointerMove)
    window.removeEventListener('pointerup', onPointerUp)
    window.removeEventListener('pointercancel', onPointerCancel)
    window.removeEventListener('blur', onWindowBlur)
  }

  function finish(cancelled: boolean, clientY?: number): void {
    const current = drag
    if (!current) return
    drag = null
    let targetIndex: number | null = null
    if (!cancelled && current.moved && typeof clientY === 'number') {
      targetIndex = insertionIndexAt(current.list, current.item, clientY)
    }
    removeWindowListeners()
    clearDropMarkers(current.list)
    current.item.classList.remove('dragging')
    root.classList.remove('is-dragging')
    try {
      if (current.handle.hasPointerCapture?.(current.pointerId)) {
        current.handle.releasePointerCapture(current.pointerId)
      }
    } catch {
      // The pointer capture may already be gone.
    }
    if (targetIndex !== null) {
      if (current.kind === 'rules') {
        controller.actions.moveDraftRule(current.ruleId, targetIndex)
      } else {
        controller.actions.moveSyncRule(current.ruleId, targetIndex)
      }
    }
  }

  function onPointerMove(event: PointerEvent): void {
    const current = drag
    if (!current || event.pointerId !== current.pointerId) return
    if (!current.moved) {
      const distance = Math.hypot(event.clientX - current.startX, event.clientY - current.startY)
      if (distance < 4) return
      current.moved = true
      current.item.classList.add('dragging')
      root.classList.add('is-dragging')
    }
    event.preventDefault()
    const index = insertionIndexAt(current.list, current.item, event.clientY)
    current.insertionIndex = index
    markDrop(current.list, current.item, index)
  }

  function onPointerUp(event: PointerEvent): void {
    const current = drag
    if (!current || event.pointerId !== current.pointerId) return
    event.preventDefault()
    finish(false, event.clientY)
  }

  function onPointerCancel(event: PointerEvent): void {
    const current = drag
    if (!current || event.pointerId !== current.pointerId) return
    finish(true)
  }

  function onWindowBlur(): void {
    finish(true)
  }

  function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0 || event.isPrimary === false) return
    const target = event.target
    if (!isElementNode(target)) return
    const handle = target.closest('[data-drag-handle]')
    if (!handle || !isElementNode(handle) || handle.tagName !== 'BUTTON') return
    const button = handle as HTMLButtonElement
    if (button.disabled) return
    const kind = button.getAttribute('data-drag-handle')
    const ruleId = button.getAttribute('data-rule-id')
    if ((kind !== 'rules' && kind !== 'sync') || !ruleId) return
    const list = root.querySelector(`[data-sort-list="${kind}"]`)
    if (!list || !isElementNode(list)) return
    const item = sortItems(list as HTMLElement).find(
      (candidate) => candidate.getAttribute('data-rule-id') === ruleId
    )
    if (!item) return
    // The drag handle is a button; keep keyboard focus on it and stop text selection.
    if (typeof button.focus === 'function') button.focus({ preventScroll: true })
    event.preventDefault()
    if (typeof button.setPointerCapture === 'function') {
      try {
        button.setPointerCapture(event.pointerId)
      } catch {
        // Capture is best effort; window listeners still follow the pointer.
      }
    }
    drag = {
      kind,
      ruleId,
      item,
      list: list as HTMLElement,
      handle: button,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      insertionIndex: 0
    }
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    window.addEventListener('blur', onWindowBlur)
  }

  const onPointerDownListener = (event: Event): void => {
    onPointerDown(event as PointerEvent)
  }
  root.addEventListener('pointerdown', onPointerDownListener)
  return () => {
    root.removeEventListener('pointerdown', onPointerDownListener)
    removeWindowListeners()
    finish(true)
  }
}

export function mountPanelDom(root: HTMLElement, controller: PanelController): () => void {
  const render = (): void => {
    const next = renderPanel(controller.getState(), controller.actions)
    const oldRecords = recordsMap.get(root) ?? []
    patchChildren(root, oldRecords, [next])
  }
  const unsubscribe = controller.subscribe(render)
  render()
  const uninstallDrag = installDrag(root, controller)
  return () => {
    unsubscribe()
    uninstallDrag()
  }
}
