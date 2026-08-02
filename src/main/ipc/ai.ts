import { app, dialog, ipcMain, IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import { aiService, getImagePlatform } from '../ai'
import { aiMcpService } from '../ai/mcp'
import { aiSkillService } from '../ai/skills'
import { getAiSettings, updateAiSettings } from '../ai/config'
import { resetProviderRegistry } from '../ai/providers'
import { appSettingsManager } from '../services/app-settings'
import { resolveIpcCallerSource, type IpcCallerInfo } from '../services/ipc-caller-resolver'
import { pluginNetworkChannel } from '../plugin/plugin-network-channel'
import type { AiOption, AiMessage, AiImageGenerateProgressChunk, AiImageOperationErrorPayload, AiMcpServer } from '../../shared/types/ai'
import { serializeImageOperationError } from '../ai/images/operation-error'
import type { AiToolWebSearchSettings } from '../../shared/types/settings'
import type { PluginPermissions } from '../../shared/types/plugin'
import {
  registerImageTaskHandlers,
  resolveImageOwner
} from './ai-image-tasks'
import type { AttachmentOwnerContext } from '../ai/attachments'
import { withIgnoringBlur } from '../services/blur-manager'
import { windowFromWebContents } from '../services/webcontents-registry'

/** AI IPC handlers 的可选回调钩子 */
export interface AiHandlersHooks {
  /** 当 disabledPluginTools 变更时触发（用于 MCP Server 工具列表刷新） */
  onDisabledPluginToolsChanged?: () => void
}

type ImageInvokeResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: AiImageOperationErrorPayload }

interface AiPluginLookupResult {
  manifest: {
    type?: string
    permissions?: PluginPermissions
  }
}

let pluginLookup: ((pluginId: string) => AiPluginLookupResult | undefined) | null = null

export function setAiPluginLookup(
  lookup: (pluginId: string) => AiPluginLookupResult | undefined
): void {
  pluginLookup = lookup
}

export function optionWithCallerIdentity(option: AiOption, caller: IpcCallerInfo): AiOption {
  if (caller.source === 'untrusted') {
    throw new Error('拒绝未知窗口调用 AI 能力')
  }

  const plugin = caller.source === 'plugin' && caller.pluginId
    ? pluginLookup?.(caller.pluginId)
    : undefined
  const callerIdentity = caller.source === 'plugin' && caller.pluginId
    ? {
        kind: 'ai' as const,
        host: 'plugin' as const,
        actor: 'ai' as const,
        pluginId: caller.pluginId,
        pluginType: plugin?.manifest.type
      }
    : {
        kind: 'ai' as const,
        host: 'app' as const,
        actor: 'ai' as const
      }

  return {
    ...option,
    toolContext: {
      ...option.toolContext,
      pluginName: caller.source === 'plugin' && caller.pluginId ? caller.pluginId : undefined,
      caller: callerIdentity
    }
  }
}

/**
 * 开发者模式下把一次插件 AI 调用上报给网络日志桥。
 * AI 调用不对应单个 HTTP 请求（SDK 内部可能多跳 + 流式），故记录语义层信息
 * （model / messages 数 / usage / 耗时），仅在调用方是插件时上报。
 */
function reportAiNetwork(
  caller: IpcCallerInfo,
  option: AiOption,
  method: 'call' | 'stream',
  result: AiMessage | undefined,
  error: unknown,
  startedAt: number
): void {
  if (!pluginNetworkChannel.enabled) return
  if (caller.source !== 'plugin' || !caller.pluginId) return
  const opt = option as AiOption & { model?: string; messages?: unknown[] }
  const usage = (result as (AiMessage & { usage?: unknown }) | undefined)?.usage
  pluginNetworkChannel.report(caller.pluginId, {
    source: 'mulby.ai',
    method,
    url: opt?.model ? `model:${opt.model}` : `ai:${method}`,
    ok: !error,
    durationMs: Date.now() - startedAt,
    startedAt,
    error: error ? (error instanceof Error ? error.message : String(error)) : undefined,
    meta: {
      model: opt?.model,
      messages: Array.isArray(opt?.messages) ? opt.messages.length : undefined,
      usage
    }
  })
}

/**
 * 上报插件可调用的其它 mulby.ai 网络操作（图像生成/编辑、附件上传到 provider）。
 * 与 reportAiNetwork 同样仅在插件调用方 + 开发者模式下上报。
 */
function reportAiOp(
  event: IpcMainInvokeEvent,
  opName: string,
  input: unknown,
  result: unknown,
  error: unknown,
  startedAt: number
): void {
  if (!pluginNetworkChannel.enabled) return
  const caller = resolveIpcCallerSource(event.sender)
  if (caller.source !== 'plugin' || !caller.pluginId) return
  const inp = (input || {}) as { model?: string; size?: string; n?: number; count?: number }
  const res = (result || undefined) as { images?: unknown[]; tokens?: unknown } | undefined
  pluginNetworkChannel.report(caller.pluginId, {
    source: 'mulby.ai',
    method: opName,
    url: inp.model ? `model:${inp.model}` : `ai:${opName}`,
    ok: !error,
    durationMs: Date.now() - startedAt,
    startedAt,
    error: error ? (error instanceof Error ? error.message : String(error)) : undefined,
    meta: {
      model: inp.model,
      size: inp.size,
      count: inp.n ?? inp.count,
      images: Array.isArray(res?.images) ? res.images.length : undefined,
      tokens: res?.tokens
    }
  })
}

function ensureAiSystemWindowCaller(event: IpcMainInvokeEvent, channel: string): void {
  const caller = resolveIpcCallerSource(event.sender)
  if (caller.source !== 'app') {
    throw new Error(`[AI] Access denied: '${channel}' is a system-only API`)
  }
}

/** 插件窗口可读的 MCP 服务器视图：仅暴露发现所需的安全字段，剔除 env/headers/baseUrl/command/args 等可能含密钥或本地路径的字段 */
function sanitizeMcpServerForPlugin(s: AiMcpServer): Partial<AiMcpServer> {
  return {
    id: s.id,
    name: s.name,
    type: s.type,
    isActive: s.isActive,
    description: s.description,
    timeoutSec: s.timeoutSec,
    longRunning: s.longRunning,
    disabledTools: s.disabledTools,
    disabledAutoApproveTools: s.disabledAutoApproveTools,
    installSource: s.installSource,
    isTrusted: s.isTrusted,
    trustedAt: s.trustedAt,
    installedAt: s.installedAt
  }
}

function ensureAiAttachmentUploadAllowed(event: IpcMainInvokeEvent, input: { filePath?: string }): void {
  if (!String(input?.filePath || '').trim()) return
  ensureAiSystemWindowCaller(event, 'ai:attachments:upload')
}

function resolveImageOwnerContext(
  event: IpcMainInvokeEvent
): AttachmentOwnerContext {
  return {
    ownerPluginId: resolveImageOwner(
      resolveIpcCallerSource(event.sender)
    )
  }
}

export function registerAiHandlers(hooks?: AiHandlersHooks) {
  registerImageTaskHandlers({
    ipc: ipcMain,
    resolveCaller: (sender) =>
      resolveIpcCallerSource(sender as Electron.WebContents),
    getPlatform: getImagePlatform,
    showExportSaveDialog: async (sender, defaultFileName) =>
      await withIgnoringBlur(async () => {
        const parent = windowFromWebContents(
          sender as Electron.WebContents
        ) ?? undefined
        const options: Electron.SaveDialogOptions = {
          title: '导出 AI 图片任务记录',
          defaultPath: join(app.getPath('downloads'), defaultFileName),
          buttonLabel: '导出 ZIP',
          filters: [{ name: 'ZIP Archive', extensions: ['zip'] }]
        }
        const result = parent
          ? await dialog.showSaveDialog(parent, options)
          : await dialog.showSaveDialog(options)
        return result.canceled ? null : result.filePath || null
      })
  })

  ipcMain.handle('ai:call', async (event: IpcMainInvokeEvent, option: AiOption) => {
    const caller = resolveIpcCallerSource(event.sender)
    const startedAt = Date.now()
    try {
      const result = await aiService.call(optionWithCallerIdentity(option, caller))
      reportAiNetwork(caller, option, 'call', result, undefined, startedAt)
      return result
    } catch (error) {
      reportAiNetwork(caller, option, 'call', undefined, error, startedAt)
      throw error
    }
  })

  ipcMain.handle('ai:stream', async (event: IpcMainInvokeEvent, option: AiOption) => {
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    let scopedOption: AiOption
    let caller: IpcCallerInfo
    try {
      caller = resolveIpcCallerSource(event.sender)
      scopedOption = optionWithCallerIdentity(option, caller)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error || 'AI stream rejected')
      throw new Error(message)
    }

    const startedAt = Date.now()

    // 避免在 renderer 监听器挂载前发送首个 chunk/end，导致 Promise 永久等待。
    setTimeout(() => {
      let settled = false
      aiService
        .stream(scopedOption, {
          onChunk: (chunk: AiMessage) => {
            event.sender.send('ai:stream:chunk', requestId, chunk)
          },
          onEnd: (message: AiMessage) => {
            settled = true
            event.sender.send('ai:stream:end', requestId, message)
            reportAiNetwork(caller, option, 'stream', message, undefined, startedAt)
          },
          onError: (error: Error) => {
            settled = true
            event.sender.send('ai:stream:error', requestId, error.message)
            reportAiNetwork(caller, option, 'stream', undefined, error, startedAt)
          }
        }, requestId)
        .catch((error) => {
          // 双重兜底：若异常发生在 aiService.stream 的 onError 触发之前，也要回传给 renderer。
          if (settled) return
          const message = error instanceof Error ? error.message : String(error || 'AI stream failed')
          event.sender.send('ai:stream:error', requestId, message)
          reportAiNetwork(caller, option, 'stream', undefined, error, startedAt)
        })
    }, 0)

    return { requestId }
  })

  ipcMain.handle('ai:abort', async (event: IpcMainInvokeEvent, requestId: string) => {
    console.info('[AI] IPC ai:abort received', { requestId })
    await aiService.abort(requestId, resolveImageOwnerContext(event))
  })

  ipcMain.handle('ai:models:all', async (_event, filter?: unknown) => {
    return aiService.allModels(filter as Parameters<typeof aiService.allModels>[0])
  })


  ipcMain.handle('ai:models:fetch', async (event: IpcMainInvokeEvent, input) => {
    ensureAiSystemWindowCaller(event, 'ai:models:fetch')
    return await aiService.fetchModels(input)
  })

  ipcMain.handle('ai:test', async (event: IpcMainInvokeEvent, input) => {
    ensureAiSystemWindowCaller(event, 'ai:test')
    return await aiService.testConnection(input)
  })

  ipcMain.handle('ai:test:stream', async (event, input) => {
    ensureAiSystemWindowCaller(event, 'ai:test:stream')
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    setTimeout(() => {
      aiService
        .testConnectionStream(input, (chunk) => {
          event.sender.send('ai:test:chunk', requestId, chunk)
        })
        .then((result) => {
          event.sender.send('ai:test:end', requestId, result)
        })
        .catch((err: Error) => {
          event.sender.send('ai:test:error', requestId, err.message)
        })
    }, 0)
    return { requestId }
  })

  ipcMain.handle('ai:settings:get', async (event: IpcMainInvokeEvent) => {
    ensureAiSystemWindowCaller(event, 'ai:settings:get')
    return getAiSettings()
  })

  ipcMain.handle('ai:settings:update', async (event: IpcMainInvokeEvent, partial) => {
    ensureAiSystemWindowCaller(event, 'ai:settings:update')
    const next = updateAiSettings(partial)
    resetProviderRegistry()
    return next
  })

  ipcMain.handle('ai:mcp:servers:list', async (event: IpcMainInvokeEvent) => {
    const servers = aiMcpService.listServers()
    // 系统窗口拿到完整配置（设置 UI 需要 env/headers 等）；插件窗口只拿脱敏视图，避免泄露密钥
    if (resolveIpcCallerSource(event.sender).source === 'app') return servers
    return servers.map(sanitizeMcpServerForPlugin)
  })

  ipcMain.handle('ai:mcp:servers:get', async (event: IpcMainInvokeEvent, serverId: string) => {
    ensureAiSystemWindowCaller(event, 'ai:mcp:servers:get')
    return aiMcpService.getServer(serverId)
  })

  ipcMain.handle('ai:mcp:servers:upsert', async (event: IpcMainInvokeEvent, server: AiMcpServer) => {
    ensureAiSystemWindowCaller(event, 'ai:mcp:servers:upsert')
    return aiMcpService.upsertServer(server)
  })

  ipcMain.handle('ai:mcp:servers:remove', async (event: IpcMainInvokeEvent, serverId: string) => {
    ensureAiSystemWindowCaller(event, 'ai:mcp:servers:remove')
    await aiMcpService.removeServer(serverId)
  })

  ipcMain.handle('ai:mcp:servers:activate', async (event: IpcMainInvokeEvent, serverId: string) => {
    ensureAiSystemWindowCaller(event, 'ai:mcp:servers:activate')
    return await aiMcpService.activateServer(serverId)
  })

  ipcMain.handle('ai:mcp:servers:deactivate', async (event: IpcMainInvokeEvent, serverId: string) => {
    ensureAiSystemWindowCaller(event, 'ai:mcp:servers:deactivate')
    return await aiMcpService.deactivateServer(serverId)
  })

  ipcMain.handle('ai:mcp:servers:restart', async (event: IpcMainInvokeEvent, serverId: string) => {
    ensureAiSystemWindowCaller(event, 'ai:mcp:servers:restart')
    return await aiMcpService.restartServer(serverId)
  })

  ipcMain.handle('ai:mcp:servers:check', async (event: IpcMainInvokeEvent, serverId: string) => {
    ensureAiSystemWindowCaller(event, 'ai:mcp:servers:check')
    return await aiMcpService.checkServerConnectivity(serverId)
  })

  ipcMain.handle('ai:mcp:tools:list', async (_event: IpcMainInvokeEvent, serverId: string) => {
    return await aiMcpService.listTools(serverId)
  })

  ipcMain.handle('ai:mcp:abort', async (event: IpcMainInvokeEvent, callId: string) => {
    ensureAiSystemWindowCaller(event, 'ai:mcp:abort')
    return aiMcpService.abortTool(callId)
  })

  ipcMain.handle('ai:mcp:logs:get', async (event: IpcMainInvokeEvent, serverId: string) => {
    ensureAiSystemWindowCaller(event, 'ai:mcp:logs:get')
    return aiMcpService.getLogs(serverId)
  })

  ipcMain.handle('ai:skills:list', async (_event: IpcMainInvokeEvent) => {
    await aiSkillService.ensureCatalogLoaded()
    return aiSkillService.list()
  })

  ipcMain.handle('ai:skills:refresh', async (event: IpcMainInvokeEvent) => {
    ensureAiSystemWindowCaller(event, 'ai:skills:refresh')
    return await aiSkillService.refreshCatalog()
  })

  ipcMain.handle('ai:skills:list-enabled', async (_event: IpcMainInvokeEvent) => {
    await aiSkillService.ensureCatalogLoaded()
    return aiSkillService.listEnabled()
  })

  ipcMain.handle('ai:skills:get', async (_event: IpcMainInvokeEvent, skillId: string) => {
    await aiSkillService.ensureCatalogLoaded()
    return aiSkillService.get(skillId)
  })

  ipcMain.handle('ai:skills:install', async (event: IpcMainInvokeEvent, input) => {
    ensureAiSystemWindowCaller(event, 'ai:skills:install')
    const installed = await aiSkillService.install(input)
    await aiSkillService.refreshCatalog()
    return installed
  })

  ipcMain.handle('ai:skills:remove', async (event: IpcMainInvokeEvent, skillId: string) => {
    ensureAiSystemWindowCaller(event, 'ai:skills:remove')
    await aiSkillService.ensureCatalogLoaded()
    await aiSkillService.remove(skillId)
    await aiSkillService.refreshCatalog()
  })

  ipcMain.handle('ai:skills:enable', async (event: IpcMainInvokeEvent, skillId: string) => {
    ensureAiSystemWindowCaller(event, 'ai:skills:enable')
    await aiSkillService.ensureCatalogLoaded()
    return await aiSkillService.enable(skillId)
  })

  ipcMain.handle('ai:skills:disable', async (event: IpcMainInvokeEvent, skillId: string) => {
    ensureAiSystemWindowCaller(event, 'ai:skills:disable')
    await aiSkillService.ensureCatalogLoaded()
    return await aiSkillService.disable(skillId)
  })

  ipcMain.handle('ai:skills:preview', async (_event: IpcMainInvokeEvent, input) => {
    await aiSkillService.ensureCatalogLoaded()
    return aiSkillService.preview(input)
  })

  ipcMain.handle('ai:skills:resolve', async (_event: IpcMainInvokeEvent, option: AiOption) => {
    await aiSkillService.ensureCatalogLoaded()
    return aiSkillService.resolveForAiCall(option)
  })

  ipcMain.handle('ai:attachments:upload', async (event: IpcMainInvokeEvent, input) => {
    ensureAiAttachmentUploadAllowed(event, input)
    const owner = resolveImageOwnerContext(event)
    return await aiService.uploadAttachment(input, owner)
  })

  ipcMain.handle('ai:attachments:get', async (event: IpcMainInvokeEvent, attachmentId: string) => {
    const owner = resolveImageOwnerContext(event)
    return await aiService.getAttachment(attachmentId, owner)
  })

  ipcMain.handle('ai:attachments:delete', async (event: IpcMainInvokeEvent, attachmentId: string) => {
    const owner = resolveImageOwnerContext(event)
    return await aiService.deleteAttachment(attachmentId, owner)
  })

  ipcMain.handle('ai:attachments:upload-provider', async (event, input) => {
    const startedAt = Date.now()
    try {
      const owner = resolveImageOwnerContext(event)
      const result = await aiService.uploadAttachmentToProvider(input, owner)
      reportAiOp(event, 'attachments.uploadToProvider', input, result, undefined, startedAt)
      return result
    } catch (error) {
      reportAiOp(event, 'attachments.uploadToProvider', input, undefined, error, startedAt)
      throw error
    }
  })

  ipcMain.handle('ai:tokens:estimate', async (_event, input) => {
    return await aiService.estimateTokens(input)
  })

  ipcMain.handle('ai:images:generate', async (event, input) => {
    const startedAt = Date.now()
    try {
      const owner = resolveImageOwnerContext(event)
      const result = await aiService.generateImages(input, owner)
      reportAiOp(event, 'images.generate', input, result, undefined, startedAt)
      return { ok: true, value: result } satisfies ImageInvokeResult<typeof result>
    } catch (error) {
      reportAiOp(event, 'images.generate', input, undefined, error, startedAt)
      return { ok: false, error: serializeImageOperationError(error) } satisfies ImageInvokeResult<never>
    }
  })

  ipcMain.handle('ai:images:generate:stream', async (event, input) => {
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const startedAt = Date.now()
    const owner = resolveImageOwnerContext(event)
    setTimeout(() => {
      aiService
        .generateImagesStream(
          input,
          (chunk: AiImageGenerateProgressChunk) => {
            console.info('[AI] image:stream:chunk', {
              requestId,
              type: chunk.type,
              stage: chunk.stage,
              received: chunk.received,
              total: chunk.total,
              hasImage: Boolean(chunk.image)
            })
            event.sender.send('ai:images:chunk', requestId, chunk)
          },
          requestId,
          owner
        )
        .then((result) => {
          event.sender.send('ai:images:end', requestId, result)
          reportAiOp(event, 'images.generateStream', input, result, undefined, startedAt)
        })
        .catch((err: unknown) => {
          event.sender.send(
            'ai:images:error',
            requestId,
            serializeImageOperationError(err)
          )
          reportAiOp(event, 'images.generateStream', input, undefined, err, startedAt)
        })
    }, 0)
    return { requestId }
  })

  ipcMain.handle('ai:images:edit', async (event, input) => {
    const startedAt = Date.now()
    try {
      const owner = resolveImageOwnerContext(event)
      const result = await aiService.editImage(input, owner)
      reportAiOp(event, 'images.edit', input, result, undefined, startedAt)
      return { ok: true, value: result } satisfies ImageInvokeResult<typeof result>
    } catch (error) {
      reportAiOp(event, 'images.edit', input, undefined, error, startedAt)
      return { ok: false, error: serializeImageOperationError(error) } satisfies ImageInvokeResult<never>
    }
  })

  // ---- AI 工具设置（webSearch）----

  ipcMain.handle('ai:tooling:webSearch:get', async (event: IpcMainInvokeEvent) => {
    ensureAiSystemWindowCaller(event, 'ai:tooling:webSearch:get')
    return appSettingsManager.getSettings().aiTooling.webSearch
  })

  ipcMain.handle('ai:tooling:webSearch:update', async (event: IpcMainInvokeEvent, partial: Partial<AiToolWebSearchSettings>) => {
    ensureAiSystemWindowCaller(event, 'ai:tooling:webSearch:update')
    const current = appSettingsManager.getSettings()
    const merged: AiToolWebSearchSettings = {
      ...current.aiTooling.webSearch,
      ...partial,
      providerKeys: {
        ...current.aiTooling.webSearch.providerKeys,
        ...(partial.providerKeys || {})
      }
    }
    const next = appSettingsManager.updateSettings({
      aiTooling: {
        ...current.aiTooling,
        webSearch: merged
      }
    })
    return next.aiTooling.webSearch
  })

  // 插件 API：获取结构化的搜索设置（含 provider 列表）
  ipcMain.handle('ai:tooling:webSearch:getSettings', async (_event: IpcMainInvokeEvent) => {
    const settings = appSettingsManager.getSettings().aiTooling.webSearch
    const providers: Array<{ id: string; name: string; type: 'local' | 'api' | 'custom' }> = []

    // 本地引擎
    for (const engine of settings.localEngines || []) {
      providers.push({ id: engine.id, name: engine.name, type: 'local' })
    }
    // 内置 API Provider — 无论 key 是否已配置都列出，用户可先选 provider 再填 key
    providers.push({ id: 'tavily', name: 'Tavily', type: 'api' })
    providers.push({ id: 'jina', name: 'Jina', type: 'api' })
    // 自定义 API
    for (const api of settings.customApis || []) {
      providers.push({ id: `custom-${api.id}`, name: api.name, type: 'custom' })
    }

    return {
      activeProvider: settings.activeProvider,
      providers
    }
  })

  // 插件 API：切换搜索 provider
  ipcMain.handle('ai:tooling:webSearch:setActiveProvider', async (_event: IpcMainInvokeEvent, providerId: string) => {
    const current = appSettingsManager.getSettings()
    const webSearch = current.aiTooling.webSearch

    // 校验 providerId 是否合法 — tavily/jina 始终有效
    const allProviderIds = new Set([
      ...(webSearch.localEngines || []).map((e) => e.id),
      'tavily',
      'jina',
      ...(webSearch.customApis || []).map((a) => `custom-${a.id}`)
    ])
    const normalizedId = String(providerId || '').trim()
    if (!normalizedId || !allProviderIds.has(normalizedId)) {
      return { success: false, activeProvider: webSearch.activeProvider }
    }

    const next = appSettingsManager.updateSettings({
      aiTooling: {
        ...current.aiTooling,
        webSearch: {
          ...webSearch,
          activeProvider: normalizedId
        }
      }
    })
    return { success: true, activeProvider: next.aiTooling.webSearch.activeProvider }
  })

  // ---- 插件工具禁用管理 ----

  ipcMain.handle('ai:tooling:pluginTools:getDisabled', async (_event: IpcMainInvokeEvent) => {
    return appSettingsManager.getSettings().aiTooling.disabledPluginTools || []
  })

  ipcMain.handle('ai:tooling:pluginTools:setDisabled', async (event: IpcMainInvokeEvent, disabledList: string[]) => {
    ensureAiSystemWindowCaller(event, 'ai:tooling:pluginTools:setDisabled')
    const current = appSettingsManager.getSettings()
    const next = appSettingsManager.updateSettings({
      aiTooling: {
        ...current.aiTooling,
        disabledPluginTools: disabledList
      }
    })
    // 通知外部（MCP Server 等）工具可见性变更
    hooks?.onDisabledPluginToolsChanged?.()
    return next.aiTooling.disabledPluginTools || []
  })
}
