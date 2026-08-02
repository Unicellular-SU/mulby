# AI 图片任务中心交互与布局修正实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 恢复 AI 图片任务中心主体点击能力，并在 Mulby 的 800–900px 系统窗口中提供紧凑的左右主从布局。

**Architecture:** 保持现有任务 ViewModel、宿主 API 和子组件数据流不变，只修正任务中心渲染层。页面主体明确退出 Electron 拖拽区域，布局从 `md` 断点开始左右排列，列表与详情继续各自负责内部滚动。

**Tech Stack:** React 19、TypeScript、Tailwind CSS、Node test runner、React server rendering

## Global Constraints

- 页头非按钮区域继续可用于拖动窗口。
- 768px 及以上使用左右主从布局；详情宽度最小 320px、最大 420px、目标 38%。
- 小于 768px 保留纵向布局兜底。
- 不修改图片任务宿主服务、IPC、数据库和系统窗口尺寸。
- 不删除现有任务字段或操作入口。

---

### Task 1: 点击区域和主从布局回归

**Files:**
- Modify: `src/renderer/__tests__/ai-image-task-center-ui.test.ts`
- Modify: `src/renderer/components/AiImageTasksView.tsx`

**Interfaces:**
- Consumes: `AiImageTasksView({ onBack: () => void })`
- Produces: 任务中心主体的 `no-drag` 点击区域，以及 `md` 起生效的列表/详情左右布局

- [ ] **Step 1: 写入失败的页面布局测试**

在 UI 测试中用最小 `window.mulby.ai.images` 外壳服务端渲染真实 `AiImageTasksView`，断言主体包含 `no-drag`、`md:flex-row`，详情包含 `md:min-w-[320px]`、`md:max-w-[420px]` 和 `md:w-[38%]`：

```ts
function renderImageTasksView(): string {
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  Object.assign(globalThis, {
    window: {
      mulby: { ai: { images: { tasks: {}, systemTasks: {} } } },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval
    },
    document: {}
  })
  try {
    return renderToStaticMarkup(createElement(AiImageTasksView, { onBack: () => {} }))
  } finally {
    Object.assign(globalThis, { window: previousWindow, document: previousDocument })
  }
}

it('keeps the task workspace clickable and uses the supported-window master-detail layout', () => {
  const html = renderImageTasksView()
  assert.match(html, /<main class="[^"]*no-drag[^"]*md:flex-row[^"]*"/)
  assert.match(html, /class="[^"]*md:w-\[38%\][^"]*md:min-w-\[320px\][^"]*md:max-w-\[420px\][^"]*" aria-label="任务详情面板"/)
})
```

- [ ] **Step 2: 运行测试并确认 RED**

Run: `node --import tsx --test src/renderer/__tests__/ai-image-task-center-ui.test.ts`

Expected: 新测试因主体缺少 `no-drag`、仍使用 `lg:flex-row` 且详情没有 320–420px 边界而失败。

- [ ] **Step 3: 实施最小布局修正**

把任务中心主体改为：

```tsx
<main
  className="no-drag flex min-h-0 flex-1 flex-col gap-3 p-3 md:flex-row"
  aria-label="AI 图片任务中心"
>
```

详情面板改为：

```tsx
<section
  className="min-h-[18rem] min-w-0 overflow-hidden rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 md:min-h-0 md:w-[38%] md:min-w-[320px] md:max-w-[420px] md:shrink-0"
  aria-label="任务详情面板"
>
```

- [ ] **Step 4: 运行测试并确认 GREEN**

Run: `node --import tsx --test src/renderer/__tests__/ai-image-task-center-ui.test.ts`

Expected: 全部 UI 测试通过。

- [ ] **Step 5: 提交点击和布局修正**

```bash
git add src/renderer/__tests__/ai-image-task-center-ui.test.ts src/renderer/components/AiImageTasksView.tsx
git commit -m "fix(ai): restore task center interactions"
```

### Task 2: 有限高度下的信息密度

**Files:**
- Modify: `src/renderer/__tests__/ai-image-task-center-ui.test.ts`
- Modify: `src/renderer/components/ai-image-tasks/AiImageTaskFilters.tsx`
- Modify: `src/renderer/components/ai-image-tasks/AiImageTaskList.tsx`
- Modify: `src/renderer/components/ai-image-tasks/AiImageTaskDetail.tsx`

**Interfaces:**
- Consumes: 现有筛选、列表和详情组件 Props，不改变签名
- Produces: 更紧凑的筛选区、任务行和详情滚动内容

- [ ] **Step 1: 写入失败的紧凑密度测试**

在现有筛选、列表和详情静态渲染断言中增加可观察的密度约束：

```ts
assert.match(filtersHtml, /class="space-y-2 border-b[^\"]*p-3/)
assert.match(listHtml, /class="flex gap-2 px-3 py-2"/)
assert.match(detailHtml, /class="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3"/)
```

- [ ] **Step 2: 运行测试并确认 RED**

Run: `node --import tsx --test src/renderer/__tests__/ai-image-task-center-ui.test.ts`

Expected: 新密度断言因现有 `space-y-3 p-4`、`gap-3 px-4 py-3` 和 `space-y-6 px-5 py-4` 而失败。

- [ ] **Step 3: 收紧组件纵向间距**

实施以下替换，不删除元数据：

```tsx
// AiImageTaskFilters
className="space-y-2 border-b border-slate-200 p-3 dark:border-slate-800"

// AiImageTaskList task row
className="flex gap-2 px-3 py-2"

// AiImageTaskDetail header/content
className="flex items-start gap-3 border-b border-slate-200 px-4 py-3 dark:border-slate-800"
className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3"
```

- [ ] **Step 4: 运行 UI 测试并确认 GREEN**

Run: `node --import tsx --test src/renderer/__tests__/ai-image-task-center-ui.test.ts`

Expected: 全部 UI 测试通过，原有字段与交互断言保持绿色。

- [ ] **Step 5: 运行完整验证**

Run: `pnpm typecheck`

Expected: exit 0。

Run: `pnpm lint`

Expected: 0 errors；允许仓库现有的 3 个 warning。

Run: `pnpm test:unit`

Expected: 0 failures。

Run: `pnpm build:bundle`

Expected: exit 0。

- [ ] **Step 6: 提交密度优化**

```bash
git add src/renderer/__tests__/ai-image-task-center-ui.test.ts src/renderer/components/ai-image-tasks/AiImageTaskFilters.tsx src/renderer/components/ai-image-tasks/AiImageTaskList.tsx src/renderer/components/ai-image-tasks/AiImageTaskDetail.tsx
git commit -m "fix(ai): compact image task workspace"
```
