import { generateImage } from 'ai'
import type { AiImageEditTransport, AiImageGenerateProgressChunk, AiImageSizeFormat, AiProviderConfig } from '../../../shared/types/ai'
import { classifyAiImageError } from '../../../shared/ai/imageDiagnostics'
import {
  extractImageResponsePayload,
  extractOpenAIImageStreamPayload,
  formatAsyncTaskStatus,
  getErrorMessageForLog,
  getImageModelIdFromModelKey,
  isAsyncTaskFailureStatus,
  isAsyncTaskSuccessStatus,
  isImageBase64DecodeError,
  isImageCompatImagesResult,
  isImageCompatTaskResult,
  parseJsonPayloadFromText,
  sleep,
  truncateText,
  type ImageCompatTaskDescriptor
} from './utils'
import {
  getImageFallbackMessage as getImageFallbackMessageHelper,
  getImageStrategyCacheKey as getImageStrategyCacheKeyHelper,
  getImageStrategyOrder as getImageStrategyOrderHelper,
  markImageStrategySupported as markImageStrategySupportedHelper,
  markImageStrategyUnsupported as markImageStrategyUnsupportedHelper,
  normalizeRawGeneratedImages as normalizeRawGeneratedImagesHelper,
  resolveImageCompatTransport as resolveImageCompatTransportHelper,
  toDirectImageFile as toDirectImageFileHelper,
  toDirectImagePrompt as toDirectImagePromptHelper,
  type ImageStrategyCapabilityState,
  type ImageCompatTransportContext
} from './image-helpers'
import log from 'electron-log'

interface ImagePipelineContext {
  imageStrategyCapabilities: Map<string, ImageStrategyCapabilityState>
  resolveCompatBaseURL: (explicitBaseURL?: string, providerType?: string) => string
}

type UnknownRecord = Record<string, unknown>

function asRecord(value: unknown): UnknownRecord | undefined {
  return value && typeof value === 'object' ? value as UnknownRecord : undefined
}

export async function executeImageWithRetry<T>(
  stage: 'generateImages' | 'editImage',
  execute: () => Promise<T>,
  context: Record<string, unknown>,
  abortSignal?: AbortSignal
): Promise<T> {
  const maxAttempts = 2
  let attempt = 0
  while (attempt < maxAttempts) {
    if (abortSignal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    attempt += 1
    try {
      return await execute()
    } catch (error) {
      // 中止引发的失败不再重试（双保险：classifyAiImageError 也会把 abort 归为不可重试）
      if (abortSignal?.aborted) {
        throw error
      }
      const classified = classifyAiImageError(error)
      const finalAttempt = attempt >= maxAttempts
      if (!classified.retryable || finalAttempt) {
        if (classified.retryable && finalAttempt) {
          log.warn('[AI] image:retry:exhausted', {
            stage,
            attempt,
            maxAttempts,
            code: classified.code,
            statusCode: classified.statusCode,
            message: classified.message,
            ...context
          })
        }
        throw error
      }

      const delayMs = attempt * 800
      log.warn('[AI] image:retry', {
        stage,
        attempt,
        maxAttempts,
        delayMs,
        code: classified.code,
        statusCode: classified.statusCode,
        message: classified.message,
        ...context
      })
      await sleep(delayMs)
    }
  }

  throw new Error('Unexpected image retry state')
}

/**
 * 把 'WxH' 形式的 size 归约为 'W:H' 最简比例（如 '1024x1536' → '2:3'）。
 * Gemini 系 provider 的 doGenerate 只认 aspectRatio 不认 size，借此让 size 对其生效。
 */
export function sizeToAspectRatio(size?: string): `${number}:${number}` | undefined {
  const m = /^(\d+)x(\d+)$/.exec(size || '')
  if (!m) return undefined
  const w = Number(m[1])
  const h = Number(m[2])
  if (!w || !h) return undefined
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b))
  const g = gcd(w, h)
  return `${w / g}:${h / g}` as `${number}:${number}`
}

/**
 * 解析图像尺寸格式：模型级 > 供应商级 > 按协议方言推导（gemini → 比例，其余 → 像素）。
 * 某些 OpenAI 兼容网关（如 new-api 二开）只接受比例格式，像素 size 会在计费/渠道层被 400 拒绝。
 */
export function resolveImageSizeFormat(input: {
  modelFormat?: AiImageSizeFormat
  providerFormat?: AiImageSizeFormat
  routedProviderType?: string
}): AiImageSizeFormat {
  if (input.modelFormat) return input.modelFormat
  if (input.providerFormat) return input.providerFormat
  return input.routedProviderType === 'gemini' ? 'ratio' : 'pixels'
}

/**
 * 按格式归一 (size, aspectRatio)：
 * - pixels：原样透传（默认路径，与历史行为逐字节一致）
 * - ratio：size 为 'WxH' 时用 sizeToAspectRatio 归约（1024x1536 → 2:3）；已是比例形式或其它形态原样透传；
 *   aspectRatio 保留调用方值，调用方未传且本次归约出了比例时回填归约结果（保证 Gemini 系 doGenerate 仍能拿到比例）
 * - omit：不下发 size；aspectRatio 保留
 */
export function applyImageSizeFormat(input: {
  size?: string
  aspectRatio?: string
  format: AiImageSizeFormat
}): { size?: string; aspectRatio?: string } {
  if (input.format === 'omit') {
    return { size: undefined, aspectRatio: input.aspectRatio }
  }
  if (input.format === 'ratio') {
    const reduced = sizeToAspectRatio(input.size)
    return { size: reduced ?? input.size, aspectRatio: input.aspectRatio ?? reduced }
  }
  return { size: input.size, aspectRatio: input.aspectRatio }
}

/**
 * 解析图像编辑（参考图）传输方式：模型级 > 供应商级 > multipart（OpenAI 标准，现状默认）。
 */
export function resolveImageEditTransport(input: {
  modelTransport?: AiImageEditTransport
  providerTransport?: AiImageEditTransport
}): AiImageEditTransport {
  return input.modelTransport ?? input.providerTransport ?? 'multipart'
}

/**
 * 任务制网关学习：确认网关返回任务对象（任务制）后，同步 schema（sdk-direct）与
 * SSE（stream-sse）对该网关永不成立，且每次探测 POST 都会创建一个计费任务——
 * 标记为不支持，让后续调用（含其他并发资产）直接跳过这两个烧钱路径。
 */
function markTaskBasedGatewayStrategies(
  imageStrategyCapabilities: Map<string, ImageStrategyCapabilityState>,
  cacheKey: string
): void {
  markImageStrategyUnsupportedHelper(imageStrategyCapabilities, cacheKey, 'sdk-direct')
  markImageStrategyUnsupportedHelper(imageStrategyCapabilities, cacheKey, 'stream-sse')
}

/**
 * 标记 unsupported 的门槛：只有"协议兼容性事实"才允许写入能力缓存——
 * HTTP 404（路径不存在）、HTTP 400（请求形态不被接受）以及显式格式信号
 * （'Invalid JSON response'：路由存在但返回非 JSON，等价于该端点不存在）。
 * 账户/瞬时错误（401/403 quota/429/5xx/网络/超时）永不标记，只按普通失败降级；
 * 判不准时宁可不标记（保守），避免把配额耗尽这类瞬时状态固化进 7 天能力缓存。
 */
function isProtocolCompatibilityFailure(error: unknown): boolean {
  const classified = classifyAiImageError(error)
  if (classified.statusCode !== undefined) {
    return classified.statusCode === 404 || classified.statusCode === 400
  }
  return classified.message.includes('Invalid JSON response')
}

export async function generateImageWithProgress(input: ImagePipelineContext & {
  modelKey: unknown
  prompt: string | { text?: string; images?: unknown[]; mask?: unknown }
  size?: string
  aspectRatio?: string
  n?: number
  providerType?: string
  providerConfig?: AiProviderConfig
  abortSignal?: AbortSignal
  onChunk?: (chunk: AiImageGenerateProgressChunk) => void
}): Promise<{ images: string[] }> {
  const modelId = getImageModelIdFromModelKey(input.modelKey)
  const prompt = typeof input.prompt === 'string' ? input.prompt : input.prompt.text || ''
  const cacheKey = getImageStrategyCacheKeyHelper({
    providerType: input.providerType,
    providerConfig: input.providerConfig,
    modelId
  })
  const transport = resolveImageCompatTransportHelper({
    providerType: input.providerType,
    providerConfig: input.providerConfig,
    resolveCompatBaseURL: input.resolveCompatBaseURL
  })
  const order = getImageStrategyOrderHelper(input.imageStrategyCapabilities, cacheKey)
  let lastError: unknown
  let attemptedCount = 0

  console.info('[AI] image:strategy:order', {
    modelId,
    providerType: input.providerType,
    cacheKey,
    order
  })

  for (const strategy of order) {
    attemptedCount += 1
    if (input.abortSignal?.aborted) {
      throw new Error('Image generation aborted')
    }

    if (attemptedCount > 1) {
      const fallbackMessage = getImageFallbackMessageHelper(strategy)
      if (fallbackMessage) {
        input.onChunk?.({
          type: 'status',
          stage: 'fallback',
          message: fallbackMessage
        })
      }
    }

    console.info('[AI] image:strategy:try', {
      strategy,
      modelId,
      size: input.size,
      count: input.n
    })

    try {
      if (strategy === 'stream-sse') {
        const streamed = await streamOpenAIImageGeneration({
          ...input,
          modelId,
          prompt
        })
        if (streamed && 'task' in streamed) {
          // 探测回收：任务制网关把任务直返给 SSE 探测，直接轮询消费它，不再重复 POST 创建新任务
          if (transport) {
            const polled = await pollAsyncImageTask({
              taskId: streamed.task.taskId,
              taskStatus: streamed.task.taskStatus,
              transport,
              abortSignal: input.abortSignal,
              onChunk: input.onChunk,
              n: input.n
            })
            markImageStrategySupportedHelper(input.imageStrategyCapabilities, cacheKey, 'sync-json', 'async-job')
            markImageStrategySupportedHelper(input.imageStrategyCapabilities, cacheKey, 'async-job')
            return { images: polled.images }
          }
          markImageStrategyUnsupportedHelper(input.imageStrategyCapabilities, cacheKey, 'stream-sse')
          continue
        }
        if (streamed && streamed.images.length > 0) {
          markImageStrategySupportedHelper(input.imageStrategyCapabilities, cacheKey, 'stream-sse')
          return { images: streamed.images }
        }
        markImageStrategyUnsupportedHelper(input.imageStrategyCapabilities, cacheKey, 'stream-sse')
        continue
      }

      if (strategy === 'sync-json') {
        const direct = await generateImageViaCompatJson({
          modelId,
          prompt,
          size: input.size,
          n: input.n,
          transport,
          abortSignal: input.abortSignal
        })
        if (isImageCompatImagesResult(direct) && direct.images.length > 0) {
          markImageStrategySupportedHelper(input.imageStrategyCapabilities, cacheKey, 'sync-json')
          return { images: direct.images }
        }
        if (isImageCompatTaskResult(direct) && transport) {
          markTaskBasedGatewayStrategies(input.imageStrategyCapabilities, cacheKey)
          markImageStrategySupportedHelper(input.imageStrategyCapabilities, cacheKey, 'sync-json', 'async-job')
          const polled = await pollAsyncImageTask({
            taskId: direct.taskId,
            taskStatus: direct.taskStatus,
            transport,
            abortSignal: input.abortSignal,
            onChunk: input.onChunk,
            n: input.n
          })
          markImageStrategySupportedHelper(input.imageStrategyCapabilities, cacheKey, 'async-job')
          return { images: polled.images }
        }
        markImageStrategyUnsupportedHelper(input.imageStrategyCapabilities, cacheKey, 'sync-json')
        continue
      }

      if (strategy === 'async-job') {
        const asyncStart = await startAsyncImageTask({
          modelId,
          prompt,
          size: input.size,
          n: input.n,
          transport,
          abortSignal: input.abortSignal
        })
        if (isImageCompatImagesResult(asyncStart) && asyncStart.images.length > 0) {
          markImageStrategySupportedHelper(input.imageStrategyCapabilities, cacheKey, 'async-job')
          return { images: asyncStart.images }
        }
        if (isImageCompatTaskResult(asyncStart) && transport) {
          markTaskBasedGatewayStrategies(input.imageStrategyCapabilities, cacheKey)
          const polled = await pollAsyncImageTask({
            taskId: asyncStart.taskId,
            taskStatus: asyncStart.taskStatus,
            transport,
            abortSignal: input.abortSignal,
            onChunk: input.onChunk,
            n: input.n
          })
          markImageStrategySupportedHelper(input.imageStrategyCapabilities, cacheKey, 'async-job')
          return { images: polled.images }
        }
        markImageStrategyUnsupportedHelper(input.imageStrategyCapabilities, cacheKey, 'async-job')
        continue
      }

      const fallback = await generateImageWithDecodeFallback(input)
      markImageStrategySupportedHelper(input.imageStrategyCapabilities, cacheKey, 'sdk-direct')
      return fallback
    } catch (error) {
      if (input.abortSignal?.aborted) {
        throw error
      }
      lastError = error
      log.warn('[AI] image:strategy:failed', {
        strategy,
        message: getErrorMessageForLog(error),
        size: input.size,
        count: input.n
      })
      if (strategy === 'stream-sse') {
        log.warn('[AI] image:stream:unavailable', {
          message: getErrorMessageForLog(error),
          size: input.size,
          count: input.n
        })
      }
      // 只有协议兼容性事实才写入能力缓存；账户/瞬时错误（403 quota、429、5xx、网络）仅降级不标记
      if (isProtocolCompatibilityFailure(error)) {
        markImageStrategyUnsupportedHelper(input.imageStrategyCapabilities, cacheKey, strategy)
      }
    }
  }

  if (lastError) {
    throw lastError
  }
  return await generateImageWithDecodeFallback(input)
}

export async function generateImageWithDecodeFallback(input: {
  modelKey: unknown
  prompt: string | { text?: string; images?: unknown[]; mask?: unknown }
  size?: string
  aspectRatio?: string
  n?: number
  abortSignal?: AbortSignal
}): Promise<{ images: string[] }> {
  const directStart = Date.now()
  try {
    const images = await generateImageByDirectModelCall(input)
    console.info('[AI] image:generate:result', {
      stage: 'direct',
      count: images.length,
      firstPreview: images[0] ? String(images[0]).slice(0, 24) : '',
      durationMs: Date.now() - directStart
    })
    return { images }
  } catch (error) {
    log.warn('[AI] image:direct:failed', {
      message: getErrorMessageForLog(error),
      size: input.size,
      count: input.n
    })

    const sdkStart = Date.now()
    try {
      const result = await callGenerateImageSdk({
        model: input.modelKey,
        prompt: input.prompt,
        // AI SDK 对 size/aspectRatio 双传会告警：有 size 传 size，否则传 aspectRatio
        size: input.size,
        aspectRatio: input.size ? undefined : input.aspectRatio,
        n: input.n,
        abortSignal: input.abortSignal
      })
      const images = extractSdkGeneratedImages(result)
      console.info('[AI] image:generate:result', {
        stage: 'sdk',
        count: images.length,
        firstPreview: images[0] ? String(images[0]).slice(0, 24) : '',
        durationMs: Date.now() - sdkStart
      })
      return { images }
    } catch (sdkError) {
      if (!isImageBase64DecodeError(sdkError)) {
        throw sdkError
      }
      log.warn('[AI] image:decode:fallback', {
        message: getErrorMessageForLog(sdkError),
        size: input.size,
        count: input.n
      })
      const images = await generateImageByDirectModelCall(input)
      console.info('[AI] image:generate:result', {
        stage: 'fallback',
        count: images.length,
        firstPreview: images[0] ? String(images[0]).slice(0, 24) : '',
        durationMs: Date.now() - sdkStart
      })
      return { images }
    }
  }
}

async function generateImageViaCompatJson(input: {
  modelId?: string
  prompt: string
  size?: string
  n?: number
  transport: ImageCompatTransportContext | null
  abortSignal?: AbortSignal
}): Promise<{ images: string[] } | ImageCompatTaskDescriptor | null> {
  if (!input.modelId || !input.prompt || !input.transport) return null

  const payload = await requestImageJson({
    method: 'POST',
    url: `${input.transport.baseURL}/images/generations`,
    headers: input.transport.headers,
    body: {
      model: input.modelId,
      prompt: input.prompt,
      n: Math.max(1, Number(input.n || 1)),
      size: input.size
    },
    abortSignal: input.abortSignal
  })

  const extracted = extractImageResponsePayload(payload)
  if (extracted.images.length > 0) {
    const images = await normalizeRawGeneratedImagesHelper(extracted.images, input.abortSignal)
    return { images }
  }
  if (extracted.taskId) {
    return { taskId: extracted.taskId, taskStatus: extracted.taskStatus }
  }
  return null
}

async function startAsyncImageTask(input: {
  modelId?: string
  prompt: string
  size?: string
  n?: number
  transport: ImageCompatTransportContext | null
  abortSignal?: AbortSignal
}): Promise<{ images: string[] } | ImageCompatTaskDescriptor | null> {
  if (!input.modelId || !input.prompt || !input.transport) return null

  const payload = await requestImageJson({
    method: 'POST',
    url: `${input.transport.baseURL}/async/images/generations`,
    headers: input.transport.headers,
    body: {
      model: input.modelId,
      prompt: input.prompt,
      n: Math.max(1, Number(input.n || 1)),
      size: input.size
    },
    abortSignal: input.abortSignal
  })

  const extracted = extractImageResponsePayload(payload)
  if (extracted.images.length > 0) {
    const images = await normalizeRawGeneratedImagesHelper(extracted.images, input.abortSignal)
    return { images }
  }
  if (extracted.taskId) {
    return { taskId: extracted.taskId, taskStatus: extracted.taskStatus }
  }
  return null
}

/**
 * 轮询端点候选：首选历史约定的 /async-result/{taskId}；部分任务制网关按 REST 同集合
 * 约定暴露 GET /images/generations/{taskId}。首选端点 404 / 非 JSON（该网关无此路由）时
 * 一次性切换并记住有效端点，不做每次轮询双发。
 */
function buildAsyncTaskPollUrls(baseURL: string, taskId: string): string[] {
  const encodedTaskId = encodeURIComponent(taskId)
  return [
    `${baseURL}/async-result/${encodedTaskId}`,
    `${baseURL}/images/generations/${encodedTaskId}`
  ]
}

function isAsyncTaskPollEndpointMiss(error: unknown): boolean {
  const message = getErrorMessageForLog(error)
  return message.startsWith('HTTP 404') || message.includes('Invalid JSON response')
}

/**
 * 轮询瞬时错误：401/403（鉴权/配额抖动）、429、5xx、网络错误。
 * 任务已创建即已计费，这类错误不当轮失败——log 后继续按 interval 轮询直到 timeout。
 */
function isAsyncTaskPollTransientError(error: unknown): boolean {
  const classified = classifyAiImageError(error)
  if (classified.code === 'AI_IMAGE_NETWORK' || classified.code === 'AI_IMAGE_HTTP_5XX') return true
  if (classified.code === 'AI_IMAGE_HTTP_4XX') {
    return classified.statusCode === 401 || classified.statusCode === 403 || classified.statusCode === 429
  }
  return false
}

export async function pollAsyncImageTask(input: {
  taskId: string
  taskStatus?: string
  transport: ImageCompatTransportContext
  abortSignal?: AbortSignal
  onChunk?: (chunk: AiImageGenerateProgressChunk) => void
  n?: number
  /** 测试用覆盖项；默认 1800ms / 180000ms */
  intervalMs?: number
  timeoutMs?: number
}): Promise<{ images: string[] }> {
  const intervalMs = input.intervalMs ?? 1800
  const timeoutMs = input.timeoutMs ?? 180000
  const startedAt = Date.now()
  let latestStatus = input.taskStatus
  const pollUrls = buildAsyncTaskPollUrls(input.transport.baseURL, input.taskId)
  let pollUrlIndex = 0

  while (Date.now() - startedAt < timeoutMs) {
    if (input.abortSignal?.aborted) {
      throw new Error('Image generation aborted')
    }

    const elapsedSeconds = Math.max(1, Math.floor((Date.now() - startedAt) / 1000))
    input.onChunk?.({
      type: 'status',
      stage: 'partial',
      message: `异步任务处理中（${formatAsyncTaskStatus(latestStatus)}）... ${elapsedSeconds}s`
    })

    let payload: unknown
    try {
      payload = await requestImageJson({
        method: 'GET',
        url: pollUrls[pollUrlIndex],
        headers: input.transport.headers,
        abortSignal: input.abortSignal
      })
    } catch (error) {
      if (input.abortSignal?.aborted) {
        throw error
      }
      if (pollUrlIndex === 0 && isAsyncTaskPollEndpointMiss(error)) {
        pollUrlIndex = 1
        log.warn('[AI] image:poll:endpoint:fallback', {
          taskId: input.taskId,
          url: pollUrls[pollUrlIndex],
          message: getErrorMessageForLog(error)
        })
        continue
      }
      // 瞬时错误（401/403/429/5xx/网络）不当轮失败：任务已创建即已计费，放弃 = 白扔钱
      if (isAsyncTaskPollTransientError(error)) {
        log.warn('[AI] image:poll:transient', {
          taskId: input.taskId,
          message: getErrorMessageForLog(error),
          retryInMs: intervalMs
        })
        await sleep(intervalMs)
        continue
      }
      throw error
    }
    const extracted = extractImageResponsePayload(payload)
    latestStatus = extracted.taskStatus || latestStatus

    if (extracted.images.length > 0) {
      input.onChunk?.({
        type: 'status',
        stage: 'finalizing',
        message: '异步任务完成，正在整理图片...'
      })
      const normalized = await normalizeRawGeneratedImagesHelper(extracted.images, input.abortSignal)
      if (normalized.length > 0) {
        return { images: normalized }
      }
    }

    if (isAsyncTaskFailureStatus(latestStatus)) {
      throw new Error(`Image async task failed: ${latestStatus}`)
    }

    if (isAsyncTaskSuccessStatus(latestStatus)) {
      throw new Error('Image async task completed but no images were returned')
    }

    await sleep(intervalMs)
  }

  throw new Error(`Image async task timeout after ${Math.floor(timeoutMs / 1000)}s`)
}

/**
 * uploads 参考图传输（适配 multipart /images/edits 实现损坏的任务制网关）：
 * 1) 逐张 multipart POST 图床接口（字段名 file，Bearer 认证）换图床 URL：默认 {baseURL}/uploads/images，
 *    供应商配了 imageUploadsURL 时作为完整地址原样使用（覆盖上传与生成不同网关的场景）；
 *    会话级 uploadUrlCache 按 attachmentId 去重，避免同批参考图被重复上传；
 * 2) JSON POST {baseURL}/images/generations（{model, prompt, image_urls, size, n:1}，
 *    JSON 里 n 是真 number，天然绕开 multipart 字符串 n 的坑）；
 * 3) 同步图直接归一化返回；任务制复用 pollAsyncImageTask（双轮询约定已支持）。
 * 失败直接抛错，不静默切回 multipart（显式能力配置语义）。
 */
export async function generateImageEditViaUploads(input: {
  modelKey: unknown
  prompt: string
  imageAttachments: Array<{ attachmentId: string; data: unknown }>
  size?: string
  providerType?: string
  providerConfig?: AiProviderConfig
  abortSignal?: AbortSignal
  uploadUrlCache: Map<string, string>
  resolveCompatBaseURL: (explicitBaseURL?: string, providerType?: string) => string
}): Promise<{ images: string[] }> {
  const modelId = getImageModelIdFromModelKey(input.modelKey)
  const transport = resolveImageCompatTransportHelper({
    providerType: input.providerType,
    providerConfig: input.providerConfig,
    resolveCompatBaseURL: input.resolveCompatBaseURL
  })
  if (!modelId || !transport) {
    throw new Error('Image edit via uploads requires a compatible gateway transport and a resolved model id')
  }

  const uploadsURL = input.providerConfig?.imageUploadsURL?.trim() || `${transport.baseURL}/uploads/images`
  const imageUrls: string[] = []
  for (const [index, attachment] of input.imageAttachments.entries()) {
    if (input.abortSignal?.aborted) {
      throw new Error('Image generation aborted')
    }
    imageUrls.push(await uploadImageEditReference({
      transport,
      uploadsURL,
      attachmentId: attachment.attachmentId,
      data: attachment.data,
      index,
      uploadUrlCache: input.uploadUrlCache,
      abortSignal: input.abortSignal
    }))
  }

  console.info('[AI] image:edit:uploads:generate', {
    modelId,
    uploadedCount: imageUrls.length,
    size: input.size
  })

  const payload = await requestImageJson({
    method: 'POST',
    url: `${transport.baseURL}/images/generations`,
    headers: transport.headers,
    body: {
      model: modelId,
      prompt: input.prompt,
      image_urls: imageUrls,
      n: 1,
      size: input.size
    },
    abortSignal: input.abortSignal
  })

  const extracted = extractImageResponsePayload(payload)
  if (extracted.images.length > 0) {
    const images = await normalizeRawGeneratedImagesHelper(extracted.images, input.abortSignal)
    return { images }
  }
  if (extracted.taskId) {
    const polled = await pollAsyncImageTask({
      taskId: extracted.taskId,
      taskStatus: extracted.taskStatus,
      transport,
      abortSignal: input.abortSignal,
      n: 1
    })
    return { images: polled.images }
  }
  throw new Error('Image edit via uploads returned neither images nor a task id')
}

async function uploadImageEditReference(input: {
  transport: ImageCompatTransportContext
  /** 完整上传接口地址（自定义图床或默认推导），原样使用不再拼路径 */
  uploadsURL: string
  attachmentId: string
  data: unknown
  index: number
  uploadUrlCache: Map<string, string>
  abortSignal?: AbortSignal
}): Promise<string> {
  const cached = input.uploadUrlCache.get(input.attachmentId)
  if (cached) return cached

  // 已是 http(s) URL 的参考图无需再上传（attachmentStore.read 返回字节，正常不会走这里）
  const file = toDirectImageFileHelper(input.data)
  if (file.type === 'url') {
    input.uploadUrlCache.set(input.attachmentId, file.url)
    return file.url
  }

  // 复制一份全新 ArrayBuffer 背书的字节（BlobPart 不接受 SharedArrayBuffer 背书）
  const bytes = new Uint8Array(typeof file.data === 'string' ? Buffer.from(file.data, 'base64') : file.data)
  const extension = file.mediaType.split('/')[1]?.split('+')[0] || 'png'
  const form = new FormData()
  form.append('file', new Blob([bytes], { type: file.mediaType }), `ref-${input.index}.${extension}`)

  // multipart 的 Content-Type 由 fetch 按 boundary 自动生成，不能沿用 JSON 头
  const headers: Record<string, string> = { ...input.transport.headers }
  delete headers['Content-Type']
  delete headers['content-type']
  const response = await fetch(input.uploadsURL, {
    method: 'POST',
    headers,
    body: form,
    signal: input.abortSignal
  })
  const responseText = await response.text().catch(() => '')
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}${responseText ? ` - ${truncateText(responseText, 280)}` : ''}`)
  }
  const payload = asRecord(parseJsonPayloadFromText(responseText))
  const dataRecord = asRecord(payload?.data)
  const url = firstTrimmedString(dataRecord?.url) ?? firstTrimmedString(payload?.url)
  if (!url) {
    throw new Error('Image upload response is missing a url')
  }
  input.uploadUrlCache.set(input.attachmentId, url)
  return url
}

function firstTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text || undefined
}

async function requestImageJson(input: {
  method: 'GET' | 'POST'
  url: string
  headers: Record<string, string>
  body?: Record<string, unknown>
  abortSignal?: AbortSignal
}): Promise<unknown> {
  const requestHeaders: Record<string, string> = { ...input.headers }
  if (input.method === 'GET') {
    delete requestHeaders['Content-Type']
    delete requestHeaders['content-type']
  }
  const response = await fetch(input.url, {
    method: input.method,
    headers: requestHeaders,
    body: input.method === 'POST' ? JSON.stringify(input.body || {}) : undefined,
    signal: input.abortSignal
  })
  const responseText = await response.text().catch(() => '')

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}${responseText ? ` - ${truncateText(responseText, 280)}` : ''}`)
  }

  const payload = parseJsonPayloadFromText(responseText)
  if (!payload) {
    throw new Error('Invalid JSON response')
  }
  return payload
}

async function streamOpenAIImageGeneration(input: ImagePipelineContext & {
  modelId?: string
  prompt: string
  size?: string
  n?: number
  providerType?: string
  providerConfig?: AiProviderConfig
  abortSignal?: AbortSignal
  onChunk?: (chunk: AiImageGenerateProgressChunk) => void
}): Promise<{ images: string[] } | { task: ImageCompatTaskDescriptor } | null> {
  if (!input.modelId || !input.prompt) return null

  const transport = resolveImageCompatTransportHelper({
    providerType: input.providerType,
    providerConfig: input.providerConfig,
    resolveCompatBaseURL: input.resolveCompatBaseURL
  })
  if (!transport) return null
  const url = `${transport.baseURL}/images/generations`
  const headers = transport.headers

  const streamController = new AbortController()
  const relayAbort = () => streamController.abort(input.abortSignal?.reason)
  if (input.abortSignal) {
    if (input.abortSignal.aborted) {
      streamController.abort(input.abortSignal.reason)
    } else {
      input.abortSignal.addEventListener('abort', relayAbort, { once: true })
    }
  }

  const firstByteTimeoutMs = 12000
  let firstByteReceived = false
  const firstByteTimer = setTimeout(() => {
    if (!firstByteReceived) {
      streamController.abort(new Error(`AI_IMAGE_STREAM_FIRST_BYTE_TIMEOUT_${firstByteTimeoutMs}ms`))
    }
  }, firstByteTimeoutMs)

  const response = await fetch(url, {
    method: 'POST',
    headers,
    signal: streamController.signal,
    body: JSON.stringify({
      model: input.modelId,
      prompt: input.prompt,
      n: Math.max(1, Number(input.n || 1)),
      size: input.size,
      response_format: 'b64_json',
      stream: true,
      partial_images: 2
    })
  })

  if (!response.ok) {
    clearTimeout(firstByteTimer)
    if (input.abortSignal) input.abortSignal.removeEventListener('abort', relayAbort)
    const body = await response.text().catch(() => '')
    throw new Error(`HTTP ${response.status} ${response.statusText}${body ? ` - ${body}` : ''}`)
  }
  if (!response.body) {
    clearTimeout(firstByteTimer)
    if (input.abortSignal) input.abortSignal.removeEventListener('abort', relayAbort)
    return null
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const partialImages = new Map<number, string>()
  const finalRaw: string[] = []
  let buffer = ''
  let sawSseData = false
  const heartbeatStartAt = Date.now()
  const heartbeatTimer = setInterval(() => {
    input.onChunk?.({
      type: 'status',
      stage: 'partial',
      message: `生成中... ${Math.floor((Date.now() - heartbeatStartAt) / 1000)}s`
    })
  }, 3000)

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!firstByteReceived) {
        firstByteReceived = true
        clearTimeout(firstByteTimer)
        input.onChunk?.({
          type: 'status',
          stage: 'partial',
          message: '已建立流式连接，等待分片...'
        })
      }
      buffer += decoder.decode(value, { stream: true })

      let newlineIndex = buffer.indexOf('\n')
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim()
        buffer = buffer.slice(newlineIndex + 1)
        newlineIndex = buffer.indexOf('\n')

        if (!line || !line.startsWith('data:')) continue
        sawSseData = true
        const data = line.slice(5).trim()
        if (!data || data === '[DONE]') continue

        let payload: unknown
        try {
          payload = JSON.parse(data)
        } catch {
          continue
        }

        const parsed = extractOpenAIImageStreamPayload(payload)
        for (const partial of parsed.partials) {
          const index = partialImages.size
          partialImages.set(index, partial)
          input.onChunk?.({
            type: 'preview',
            stage: 'partial',
            image: partial,
            index,
            received: partialImages.size,
            total: input.n || 1
          })
        }
        for (const item of parsed.finals) {
          finalRaw.push(item)
        }
      }
    }

    if (!sawSseData) {
      const payloadText = buffer.trim()
      if (!payloadText) return null
      let payload: unknown
      try {
        payload = JSON.parse(payloadText)
      } catch {
        return null
      }
      // 任务制网关会把任务 JSON 直返给 SSE 探测（200 但非 SSE 流）：同步 schema 与 SSE
      // 对该网关永不成立且每次探测都计费，标记后让后续调用跳过 stream-sse / sdk-direct；
      // 同时把任务描述符交给调用方轮询消费，回收这颗已创建的计费任务
      const taskProbe = extractImageResponsePayload(payload)
      if (isImageCompatTaskResult(taskProbe)) {
        const cacheKey = getImageStrategyCacheKeyHelper({
          providerType: input.providerType,
          providerConfig: input.providerConfig,
          modelId: input.modelId
        })
        markTaskBasedGatewayStrategies(input.imageStrategyCapabilities, cacheKey)
        return { task: { taskId: taskProbe.taskId, taskStatus: taskProbe.taskStatus } }
      }
      const parsed = extractOpenAIImageStreamPayload(payload)
      finalRaw.push(...parsed.finals)
    }

    input.onChunk?.({
      type: 'status',
      stage: 'finalizing',
      message: '正在整理最终图片...'
    })

    const normalized = finalRaw.length > 0
      ? await normalizeRawGeneratedImagesHelper(finalRaw, input.abortSignal)
      : await normalizeRawGeneratedImagesHelper([...partialImages.values()], input.abortSignal)

    if (normalized.length === 0) return null
    return { images: normalized }
  } finally {
    clearTimeout(firstByteTimer)
    clearInterval(heartbeatTimer)
    if (input.abortSignal) input.abortSignal.removeEventListener('abort', relayAbort)
  }
}

async function generateImageByDirectModelCall(input: {
  modelKey: unknown
  prompt: string | { text?: string; images?: unknown[]; mask?: unknown }
  size?: string
  aspectRatio?: string
  n?: number
  abortSignal?: AbortSignal
}): Promise<string[]> {
  const model = input.modelKey as {
    doGenerate?: (options: Record<string, unknown>) => Promise<{ images?: unknown } | null | undefined>
  }
  if (!model || typeof model.doGenerate !== 'function') {
    throw new Error('Image model does not support direct doGenerate fallback')
  }

  const promptPayload = toDirectImagePromptHelper(input.prompt)
  const response = await model.doGenerate({
    prompt: promptPayload.prompt,
    files: promptPayload.files,
    mask: promptPayload.mask,
    n: Math.max(1, Number(input.n || 1)),
    size: input.size,
    // Gemini 系 provider 只认 aspectRatio：显式入参优先，否则由 size 推导
    aspectRatio: input.aspectRatio ?? sizeToAspectRatio(input.size),
    seed: undefined,
    providerOptions: {},
    headers: undefined,
    abortSignal: input.abortSignal
  })
  return await normalizeRawGeneratedImagesHelper(response?.images, input.abortSignal)
}

async function callGenerateImageSdk(input: {
  model: unknown
  prompt: unknown
  size?: string
  aspectRatio?: string
  n?: number
  abortSignal?: AbortSignal
}): Promise<unknown> {
  const callGenerateImage = generateImage as unknown as (options: {
    model: unknown
    prompt: unknown
    size?: string
    aspectRatio?: string
    n?: number
    abortSignal?: AbortSignal
  }) => Promise<unknown>
  return await callGenerateImage(input)
}

function extractSdkGeneratedImages(result: unknown): string[] {
  const images = asRecord(result)?.images
  if (!Array.isArray(images)) return []
  return images
    .map((item) => {
      if (typeof item === 'string') return item
      const record = asRecord(item)
      return typeof record?.base64 === 'string' ? record.base64 : ''
    })
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}
