import { defineCheck, hostError } from 'orca/testing'

// Simulated backend answers for deterministic panel checks. The panel never hard-codes these
// rules; the real worker supplies the saved manuscript and the three built-in examples.
const builtIn = [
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

const loadedState = {
  rules: builtIn,
  revision: 'rev-1',
  warnings: [],
  canUndo: false
}

export default defineCheck({
  'worker-default': {},
  initial: {
    requests: {
      load: () => loadedState
    }
  },
  'draft-dirty': {
    persisted: {
      plugin: {
        draftRules: [
          {
            id: 'builtin-1',
            title: '回复先给结论（本地草稿）',
            body: '每次回复先给结论，再补充理由；这条修改还没有保存。'
          },
          builtIn[1],
          builtIn[2]
        ]
      }
    },
    requests: {
      load: () => loadedState
    }
  },
  'sync-empty-bots': {
    persisted: {
      plugin: {
        activeTab: 'sync'
      }
    },
    requests: {
      load: () => loadedState
    }
  },
  empty: {
    requests: {
      load: () => ({
        rules: [],
        revision: 'rev-0',
        warnings: [],
        canUndo: false
      })
    }
  },
  'load-error': {
    requests: {
      load: () => {
        throw hostError('unavailable', '后台程序暂时无法连接，请稍后重试。')
      }
    }
  },
  'long-content': {
    requests: {
      load: () => ({
        rules: [
          {
            id: 'long-1',
            title:
              '这是一条接近六十字上限的中文规则标题，用来检查窄侧栏里能否完整显示而不被截断，再补上一些字看看效果如何',
            body: '第一段：回复先给结论，再说明理由和下一步。\n\n第二段：修改文件或配置前，先说明要改什么、为什么改，以及可能的影响。\n\n第三段：完成任务后说明改了什么、验证了什么，以及还没验证的部分。'
          },
          builtIn[2]
        ],
        revision: 'rev-long',
        warnings: [
          {
            message: '规则「回复先给结论」与「回复先给结论（副本）」正文重复。',
            blocking: false
          }
        ],
        canUndo: true
      })
    }
  }
})
