import { buildProviderIdCounts } from '../../../shared/ai/providerValidation'
import { getProviderProtocolCapabilityRule } from '../../../shared/ai/providerCapabilityGovernance'
import type {
  AiImageGenerateProgressChunk,
  AiImageSizeFormat,
  AiProviderConfig,
  AiTokenBreakdown
} from '../../../shared/types/ai'
import type { ProviderMethodAdapter } from '../providerMethodAdapters'
import { getProviderMethodAdapter } from '../providerMethodAdapters'
import { applyImageSizeFormat, resolveImageSizeFormat } from './image-pipeline'

type RetryStage = 'generateImages' | 'editImage'

interface ResolveImageProviderInput {
  stage: 'generateImages' | 'generateImagesStream' | 'editImage'
  model: string
  providers: AiProviderConfig[]
  resolveExecutionProviderContext: (input: {
    modelId: string
  }) => { providerType: string; providerConfig?: AiProviderConfig }
}

interface ResolvedImageProvider {
  providerType: string
  providerConfig?: AiProviderConfig
  methodAdapter: ProviderMethodAdapter
}

export function resolveImageProvider(input: ResolveImageProviderInput): ResolvedImageProvider {
  const { providerType, providerConfig } = input.resolveExecutionProviderContext({ modelId: input.model })
  const providerForCapability: AiProviderConfig = providerConfig || {
    id: providerType,
    type: providerType,
    enabled: true
  }
  const providerIdCounts = buildProviderIdCounts(input.providers)
  const imageCapability = getProviderProtocolCapabilityRule(providerForCapability, 'image', providerIdCounts)
  console.info('[AI] capability:protocol', {
    stage: input.stage,
    providerType,
    model: input.model,
    capability: imageCapability.capability,
    enabled: imageCapability.enabled,
    source: imageCapability.source,
    reason: imageCapability.reason
  })
  if (!imageCapability.enabled) {
    throw new Error(imageCapability.reason)
  }
  return {
    providerType,
    providerConfig,
    methodAdapter: getProviderMethodAdapter(providerType)
  }
}

export async function executeGenerateImagesOrchestration(input: {
  model: string
  prompt: string
  size?: string
  aspectRatio?: string
  count?: number
  /** 模型级图像尺寸格式覆盖（优先级最高）；缺省走供应商级 / 协议方言推导 */
  modelImageSizeFormat?: AiImageSizeFormat
  providerType: string
  providerConfig?: AiProviderConfig
  methodAdapter: ProviderMethodAdapter
  resolveImageModel: (modelId?: string) => { model: string; modelKey: unknown }
  executeImageWithRetry: <T>(
    stage: RetryStage,
    execute: () => Promise<T>,
    context: Record<string, unknown>,
    abortSignal?: AbortSignal
  ) => Promise<T>
  generateImageWithProgress: (input: {
    modelKey: unknown
    prompt: string
    size?: string
    aspectRatio?: string
    n?: number
    providerType?: string
    providerConfig?: AiProviderConfig
  }) => Promise<{ images: string[] }>
  estimateTokens: (input: {
    model?: string
    messages: unknown[]
  }) => Promise<AiTokenBreakdown>
}): Promise<{ images: string[]; tokens: AiTokenBreakdown }> {
  return await input.methodAdapter.generateImages({
    executeSdkGenerate: async () => {
      const { modelKey, model } = input.resolveImageModel(input.model)
      const imageSize = applyImageSizeFormat({
        size: input.size,
        aspectRatio: input.aspectRatio,
        format: resolveImageSizeFormat({
          modelFormat: input.modelImageSizeFormat,
          providerFormat: input.providerConfig?.imageSizeFormat,
          routedProviderType: input.providerType
        })
      })
      console.info('[AI] generateImages:start', {
        modelInput: input.model,
        resolvedModel: model,
        size: input.size,
        count: input.count
      })
      const result = await input.executeImageWithRetry(
        'generateImages',
        async () =>
          await input.generateImageWithProgress({
            modelKey,
            prompt: input.prompt,
            size: imageSize.size,
            aspectRatio: imageSize.aspectRatio,
            n: input.count,
            providerType: input.providerType,
            providerConfig: input.providerConfig
          }),
        {
          modelInput: input.model,
          resolvedModel: model,
          size: input.size,
          count: input.count
        }
      )

      const images = result.images || []
      const tokens = await input.estimateTokens({ model: input.model, messages: [] })
      return { images, tokens }
    },
    executeSdkEdit: async () => {
      throw new Error('Unsupported path')
    }
  })
}

export async function executeGenerateImagesStreamOrchestration(input: {
  model: string
  prompt: string
  size?: string
  aspectRatio?: string
  count?: number
  /** 模型级图像尺寸格式覆盖（优先级最高）；缺省走供应商级 / 协议方言推导 */
  modelImageSizeFormat?: AiImageSizeFormat
  providerType: string
  providerConfig?: AiProviderConfig
  methodAdapter: ProviderMethodAdapter
  abortSignal: AbortSignal
  onChunk: (chunk: AiImageGenerateProgressChunk) => void
  resolveImageModel: (modelId?: string) => { model: string; modelKey: unknown }
  executeImageWithRetry: <T>(
    stage: RetryStage,
    execute: () => Promise<T>,
    context: Record<string, unknown>,
    abortSignal?: AbortSignal
  ) => Promise<T>
  generateImageWithProgress: (input: {
    modelKey: unknown
    prompt: string
    size?: string
    aspectRatio?: string
    n?: number
    providerType?: string
    providerConfig?: AiProviderConfig
    abortSignal?: AbortSignal
    onChunk?: (chunk: AiImageGenerateProgressChunk) => void
  }) => Promise<{ images: string[] }>
  estimateTokens: (input: {
    model?: string
    messages: unknown[]
  }) => Promise<AiTokenBreakdown>
}): Promise<{ images: string[]; tokens: AiTokenBreakdown }> {
  return await input.methodAdapter.generateImages({
    executeSdkGenerate: async () => {
      const { modelKey, model } = input.resolveImageModel(input.model)
      const imageSize = applyImageSizeFormat({
        size: input.size,
        aspectRatio: input.aspectRatio,
        format: resolveImageSizeFormat({
          modelFormat: input.modelImageSizeFormat,
          providerFormat: input.providerConfig?.imageSizeFormat,
          routedProviderType: input.providerType
        })
      })
      console.info('[AI] generateImagesStream:start', {
        modelInput: input.model,
        resolvedModel: model,
        size: input.size,
        count: input.count
      })
      input.onChunk({
        type: 'status',
        stage: 'start',
        message: '开始生成图片...'
      })

      const result = await input.executeImageWithRetry(
        'generateImages',
        async () =>
          await input.generateImageWithProgress({
            modelKey,
            prompt: input.prompt,
            size: imageSize.size,
            aspectRatio: imageSize.aspectRatio,
            n: input.count,
            providerType: input.providerType,
            providerConfig: input.providerConfig,
            abortSignal: input.abortSignal,
            onChunk: input.onChunk
          }),
        {
          modelInput: input.model,
          resolvedModel: model,
          size: input.size,
          count: input.count
        },
        input.abortSignal
      )

      const tokens = await input.estimateTokens({ model: input.model, messages: [] })
      input.onChunk({
        type: 'status',
        stage: 'completed',
        message: `生成完成，返回 ${result.images.length} 张`,
        received: result.images.length,
        total: input.count || result.images.length
      })
      return { images: result.images, tokens }
    },
    executeSdkEdit: async () => {
      throw new Error('Unsupported path')
    }
  })
}

export async function executeEditImageOrchestration(input: {
  model: string
  prompt: string
  imageAttachmentId: string
  referenceAttachmentIds?: string[]
  size?: string
  aspectRatio?: string
  /** 局部重绘遮罩附件：透明（alpha=0）区域=待重绘区；读取失败仅降级为无遮罩，不阻断主流程 */
  maskAttachmentId?: string
  /** 模型级图像尺寸格式覆盖（优先级最高）；缺省走供应商级 / 协议方言推导 */
  modelImageSizeFormat?: AiImageSizeFormat
  providerType: string
  providerConfig?: AiProviderConfig
  methodAdapter: ProviderMethodAdapter
  abortSignal?: AbortSignal
  resolveImageModel: (modelId?: string) => { model: string; modelKey: unknown }
  readAttachment: (attachmentId: string) => Promise<unknown>
  executeImageWithRetry: <T>(
    stage: RetryStage,
    execute: () => Promise<T>,
    context: Record<string, unknown>,
    abortSignal?: AbortSignal
  ) => Promise<T>
  generateImageWithDecodeFallback: (input: {
    modelKey: unknown
    prompt: { text?: string; images?: unknown[]; mask?: unknown }
    size?: string
    aspectRatio?: string
    abortSignal?: AbortSignal
  }) => Promise<{ images: string[] }>
  estimateTokens: (input: {
    model?: string
    messages: unknown[]
  }) => Promise<AiTokenBreakdown>
}): Promise<{ images: string[]; tokens: AiTokenBreakdown }> {
  return await input.methodAdapter.editImage({
    executeSdkGenerate: async () => {
      throw new Error('Unsupported path')
    },
    executeSdkEdit: async () => {
      const { modelKey, model } = input.resolveImageModel(input.model)
      const imageSize = applyImageSizeFormat({
        size: input.size,
        aspectRatio: input.aspectRatio,
        format: resolveImageSizeFormat({
          modelFormat: input.modelImageSizeFormat,
          providerFormat: input.providerConfig?.imageSizeFormat,
          routedProviderType: input.providerType
        })
      })
      console.info('[AI] editImage:start', {
        modelInput: input.model,
        resolvedModel: model,
        imageAttachmentId: input.imageAttachmentId,
        hasMask: !!input.maskAttachmentId
      })
      const image = await input.readAttachment(input.imageAttachmentId)
      // 额外参考图（按参考图条件生成 / 多图一致性）：附在主图之后，一并交给模型（如 Gemini 多图）
      const refImages: unknown[] = []
      for (const refId of input.referenceAttachmentIds || []) {
        if (!refId) continue
        try {
          refImages.push(await input.readAttachment(refId))
        } catch {
          // 单张参考图读取失败不影响主流程
        }
      }
      // 局部重绘遮罩（OpenAI edits 约定：透明区=待重绘区）；读取失败降级为无遮罩
      let mask: unknown
      if (input.maskAttachmentId) {
        try {
          mask = await input.readAttachment(input.maskAttachmentId)
        } catch (maskError) {
          console.warn('[AI] editImage:mask:read:failed', {
            maskAttachmentId: input.maskAttachmentId,
            message: maskError instanceof Error ? maskError.message : String(maskError)
          })
        }
      }

      const result = await input.executeImageWithRetry(
        'editImage',
        async () =>
          await input.generateImageWithDecodeFallback({
            modelKey,
            prompt: {
              text: input.prompt,
              images: [image, ...refImages],
              mask
            },
            size: imageSize.size,
            aspectRatio: imageSize.aspectRatio,
            abortSignal: input.abortSignal
          }),
        {
          modelInput: input.model,
          resolvedModel: model,
          imageAttachmentId: input.imageAttachmentId,
          size: input.size,
          hasMask: mask !== undefined
        },
        input.abortSignal
      )

      const images = result.images || []
      const tokens = await input.estimateTokens({ model: input.model, messages: [] })
      return { images, tokens }
    }
  })
}
