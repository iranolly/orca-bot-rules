import { createPanelApi, type PanelRequest } from './ui/api.ts'
import { createPanelController } from './ui/controller.ts'
import { mountPanelDom } from './ui/dom.ts'
import { createStoragePersistence } from './ui/storage.ts'

const frame = globalThis.orca

const request: PanelRequest = (name, input, options) =>
  frame.plugin.request(name, input as never, options as never) as Promise<unknown>

const controller = createPanelController({
  api: createPanelApi(request),
  persistence: createStoragePersistence({
    get: (key) => frame.storage.get(key),
    set: (key, value) => frame.storage.set(key, value as never)
  })
})

const root = document.getElementById('app')
if (!root) throw new Error('公共规则面板的挂载位置不存在。')
mountPanelDom(root, controller)
void controller.start()
