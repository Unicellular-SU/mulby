import type { AiProviderConfig } from '../../../shared/types/ai'
import { createHash } from 'node:crypto'
import { getRotatedApiKey, hasApiKey } from '../../../shared/ai/apiKeyPool'
import {
  attachmentStore,
  type AttachmentOwnerContext
} from '../attachments'
import { FileServiceManager } from '../fileServices/FileServiceManager'
import { getProviderType } from '../providers'
import { buildApiKeyScope } from './utils'
import log from 'electron-log'

export function getUploadPurpose(modelId?: string): string | undefined {
  if (!modelId) return undefined
  const normalized = modelId.toLowerCase()
  if (normalized.includes('qwen-long') || normalized.includes('qwen-doc')) {
    return 'file-extract'
  }
  return 'assistants'
}

export async function uploadAttachmentToProviderInternal(
  input: { attachmentId: string; filename: string; mimeType: string; purpose?: string },
  providerConfig?: AiProviderConfig,
  owner?: AttachmentOwnerContext
): Promise<{ fileId: string; uri?: string } | null> {
  if (!providerConfig) return null
  if (!hasApiKey(providerConfig.apiKey) || !providerConfig.baseURL) {
    log.warn('[AI] uploadAttachmentToProvider:missing_credentials', {
      providerId: providerConfig.id,
      hasApiKey: hasApiKey(providerConfig.apiKey),
      hasBaseURL: Boolean(providerConfig.baseURL)
    })
    return null
  }
  const requestApiKey = getRotatedApiKey(
    providerConfig.apiKey,
    buildApiKeyScope({
      providerId: String(providerConfig.id),
      providerType: getProviderType(providerConfig),
      baseURL: providerConfig.baseURL
    })
  )
  if (!requestApiKey) return null
  const remoteScope = {
    providerId: String(providerConfig.id),
    profileId:
      providerConfig.images?.profileId ||
      `file-service:${getProviderType(providerConfig)}`,
    profileVersion: providerConfig.images?.profileVersion || '1',
    uploadEndpoint: providerConfig.baseURL.replace(/\/+$/, ''),
    credentialGeneration: createHash('sha256')
      .update(requestApiKey)
      .digest('hex'),
    purpose: input.purpose
  }
  const cached = attachmentStore.getRemote(
    input.attachmentId,
    { ...remoteScope },
    owner
  )
  if (cached?.fileId) {
    return { fileId: cached.fileId, uri: cached.uri }
  }

  try {
    const providerWithRequestKey: AiProviderConfig = {
      ...providerConfig,
      apiKey: requestApiKey
    }
    const service = FileServiceManager.getInstance().getService(providerWithRequestKey)
    const buffer = await attachmentStore.read(
      input.attachmentId,
      owner
    )
    const result = await service.uploadFile({
      buffer,
      filename: input.filename,
      mimeType: input.mimeType,
      purpose: input.purpose
    })
    if (result?.fileId) {
      try {
        attachmentStore.setRemote(
          input.attachmentId,
          {
            ...remoteScope,
            fileId: result.fileId,
            uri: result.uri,
            expiresAt: Date.now() + 60 * 60 * 1000
          },
          owner
        )
      } catch (error) {
        log.warn('[AI] uploadAttachmentToProvider:cache_fail', {
          providerId: providerConfig.id,
          attachmentId: input.attachmentId,
          error: error instanceof Error ? error.message : String(error)
        })
      }
      return { fileId: result.fileId, uri: result.uri }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.warn('[AI] uploadAttachmentToProvider:service_fail', {
      providerId: providerConfig.id,
      attachmentId: input.attachmentId,
      error: message
    })
  }

  return null
}
