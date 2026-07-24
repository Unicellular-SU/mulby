import { AiService } from './service'
import type { AiOption, AiSkillSelectionMeta, AiTool } from '../../shared/types/ai'
import type { PluginToolProgress } from '../../shared/types/plugin'
import type { AiToolCapabilityName } from './tools/capabilities'
import type { ImagePlatform } from './images/bootstrap'
import { LegacyImageFacade } from './images/legacy-facade'
import { attachmentStore } from './attachments'

export const aiService = new AiService()
let configuredImagePlatform: ImagePlatform | undefined

export function configureImagePlatform(
  platform: ImagePlatform
): void {
  configuredImagePlatform = platform
  aiService.setLegacyImageFacade(
    new LegacyImageFacade({
      tasks: platform.tasks,
      attachments: attachmentStore,
      worker: platform.worker
    })
  )
}

export function getImagePlatform(): ImagePlatform {
  if (!configuredImagePlatform) {
    throw new Error('AI image platform is not configured')
  }
  return configuredImagePlatform
}

export function setAiToolExecutor(
  executor?: (input: {
    name: string
    args: unknown
    context?: import('../../shared/types/ai').AiToolContext
    callId?: string
    abortSignal?: AbortSignal
    onProgress?: (progress: PluginToolProgress) => void
  }) => Promise<unknown>
) {
  aiService.setToolExecutor(executor)
}

export function setAiCapabilityPolicyResolver(
  resolver?: (input: {
    option: AiOption
    requestedCapabilities: AiToolCapabilityName[]
    selectedSkills?: AiSkillSelectionMeta[]
  }) => { allowedCapabilities: string[]; deniedCapabilities?: string[]; reasons?: string[] }
) {
  aiService.setCapabilityPolicyResolver(resolver)
}

export function setAiPluginToolResolver(resolver?: () => AiTool[]): void {
  aiService.setPluginToolResolver(resolver)
}

export function setAiSkillActivationScopeManager(manager?: {
  create: (requestId: string) => void
  cleanup: (requestId: string) => void
}): void {
  aiService.setSkillActivationScopeManager(manager)
}
