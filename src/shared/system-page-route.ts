const SYSTEM_PAGE_ROUTES = {
  settings: {
    title: '设置',
    openEvents: ['app:openSystemPlugin']
  },
  'plugin-manager': {
    title: '插件管理',
    openEvents: ['app:openPluginManager']
  },
  'plugin-store': {
    title: '插件商店',
    openEvents: ['app:openPluginStore']
  },
  'background-plugins': {
    title: '运行中的插件',
    openEvents: ['app:openBackgroundPlugins']
  },
  'task-scheduler': {
    title: '任务调度器',
    openEvents: ['app:openTaskScheduler']
  },
  'log-viewer': {
    title: '日志查看器',
    openEvents: ['app:openLogViewer']
  },
  'storage-explorer': {
    title: '插件数据浏览器',
    openEvents: ['app:openStorageExplorer']
  },
  'ai-settings': {
    title: 'AI 设置',
    openEvents: ['app:openAiSettings']
  },
  'ai-mcp-settings': {
    title: 'MCP 设置',
    openEvents: ['app:openAiSettings', 'app:openAiMcpSettings']
  },
  'ai-tools-settings': {
    title: '工具设置',
    openEvents: ['app:openAiSettings', 'app:openAiToolsSettings']
  },
  'ai-skills-settings': {
    title: '技能设置',
    openEvents: ['app:openAiSettings', 'app:openAiSkillsSettings']
  },
  'ai-image-tasks': {
    title: 'AI 图片任务',
    openEvents: ['app:openAiImageTasks']
  }
} as const

export type SystemPageId = keyof typeof SYSTEM_PAGE_ROUTES
export type SystemPageOpenEvent = (typeof SYSTEM_PAGE_ROUTES)[SystemPageId]['openEvents'][number]

export const SYSTEM_PAGE_IDS: readonly SystemPageId[] = Object.freeze(
  Object.keys(SYSTEM_PAGE_ROUTES) as SystemPageId[]
)

export function isSystemPageId(value: unknown): value is SystemPageId {
  return typeof value === 'string' && (SYSTEM_PAGE_IDS as readonly string[]).includes(value)
}

export function systemPageTitle(page: SystemPageId): string {
  return SYSTEM_PAGE_ROUTES[page].title
}

export function systemPageOpenEvents(page: SystemPageId): readonly SystemPageOpenEvent[] {
  return SYSTEM_PAGE_ROUTES[page].openEvents
}
