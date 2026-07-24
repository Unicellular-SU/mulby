import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import sharp from 'sharp'
import type {
  AttachmentOwnerContext,
  AttachmentStoreLike
} from '../attachments'
import type { AiImageArtifact } from '../../../shared/types/ai'
import type { ImageTaskStore } from './task-store'
import { permanentImageDownloadError } from './errors'
import {
  assertImageUrlAllowed,
  fetchImageUrl,
  type ImageUrlGuardOptions
} from './url-guard'

const ALLOWED_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp'
])
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024

export type ImageArtifactWriteResult = AiImageArtifact

export interface ImageArtifactDependencies {
  taskId: string
  ownerPluginId: string
  attachmentStore: AttachmentStoreLike
  taskStore: ImageTaskStore
  randomId?: () => string
  now?: () => number
}

export interface DownloadImageArtifactInput
  extends ImageArtifactDependencies {
  url: string
  tempDir: string
  signal?: AbortSignal
  maxBytes?: number
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>
  guard?: (
    url: string,
    options?: ImageUrlGuardOptions
  ) => Promise<void>
  guardOptions?: ImageUrlGuardOptions
}

export interface PersistInlineImageArtifactInput
  extends ImageArtifactDependencies {
  base64: string
  mimeType?: string
  maxBytes?: number
}

function abortError(): DOMException {
  return new DOMException('Image artifact download aborted', 'AbortError')
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError()
}

function normalizeMimeType(value?: string | null): string | undefined {
  const mimeType = value?.split(';', 1)[0]?.trim().toLowerCase()
  return mimeType || undefined
}

function mimeTypeForFormat(format?: string): string | undefined {
  if (format === 'png') return 'image/png'
  if (format === 'jpeg') return 'image/jpeg'
  if (format === 'webp') return 'image/webp'
  return undefined
}

async function inspectImage(
  input: string | Buffer,
  declaredMimeType?: string
): Promise<{ mimeType: string; width?: number; height?: number }> {
  let metadata: Awaited<ReturnType<ReturnType<typeof sharp>['metadata']>>
  try {
    metadata = await sharp(input).metadata()
  } catch {
    throw permanentImageDownloadError(
      'Image artifact content is not a valid supported image'
    )
  }
  const mimeType = mimeTypeForFormat(metadata.format)
  if (!mimeType || !ALLOWED_MIME_TYPES.has(mimeType)) {
    throw permanentImageDownloadError(
      'Image artifact must be PNG, JPEG, or WebP'
    )
  }
  const declared = normalizeMimeType(declaredMimeType)
  if (declared && (!ALLOWED_MIME_TYPES.has(declared) || declared !== mimeType)) {
    throw permanentImageDownloadError(
      'Image artifact content does not match its MIME type'
    )
  }
  return {
    mimeType,
    width: metadata.width,
    height: metadata.height
  }
}

function assertTaskOwner(input: ImageArtifactDependencies): void {
  if (!input.taskStore.getForOwner(input.taskId, input.ownerPluginId)) {
    throw new Error(`Image task not found: ${input.taskId}`)
  }
}

async function persistArtifact(
  input: ImageArtifactDependencies & {
    source: { filePath: string } | { buffer: ArrayBuffer }
    mimeType: string
    size: number
    sha256: string
    width?: number
    height?: number
  }
): Promise<ImageArtifactWriteResult> {
  assertTaskOwner(input)
  const owner: AttachmentOwnerContext = {
    ownerPluginId: input.ownerPluginId
  }
  const attachment = await input.attachmentStore.upload(
    {
      ...input.source,
      mimeType: input.mimeType,
      purpose: 'ai-image-artifact'
    },
    owner
  )
  const artifactId = (input.randomId || randomUUID)()
  const createdAt = new Date((input.now || Date.now)()).toISOString()
  const artifact: ImageArtifactWriteResult = {
    artifactId,
    attachmentId: attachment.attachmentId,
    mimeType: input.mimeType,
    size: input.size,
    width: input.width,
    height: input.height,
    sha256: input.sha256,
    createdAt
  }
  try {
    const attachmentPath = input.attachmentStore.getPath(
      attachment.attachmentId,
      owner
    )
    if (!attachmentPath) {
      throw new Error('Persisted image attachment has no storage path')
    }
    input.taskStore.addArtifact({
      ...artifact,
      taskId: input.taskId,
      relativePath: basename(attachmentPath)
    })
    return artifact
  } catch (error) {
    await input.attachmentStore.delete(attachment.attachmentId, owner)
    throw error
  }
}

async function fetchWithRedirects(
  input: DownloadImageArtifactInput
): Promise<Response> {
  const fetchImpl =
    input.fetchImpl
  const guard = input.guard || assertImageUrlAllowed
  let currentUrl = input.url

  for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
    throwIfAborted(input.signal)
    const requestInit: RequestInit = {
      method: 'GET',
      redirect: 'manual',
      signal: input.signal
    }
    let response: Response
    if (fetchImpl) {
      await guard(currentUrl, input.guardOptions)
      response = await fetchImpl(currentUrl, requestInit)
    } else {
      response = await fetchImageUrl(
        currentUrl,
        requestInit,
        input.guardOptions
      )
    }
    if (response.status < 300 || response.status >= 400) return response
    const location = response.headers.get('location')
    if (!location) {
      throw permanentImageDownloadError(
        'Image redirect response has no location'
      )
    }
    if (redirectCount === 5) {
      throw permanentImageDownloadError(
        'Image artifact exceeded five redirects'
      )
    }
    await response.body?.cancel().catch(() => undefined)
    try {
      currentUrl = new URL(location, currentUrl).toString()
    } catch {
      throw permanentImageDownloadError(
        'Image redirect response contains an invalid location'
      )
    }
  }
  throw permanentImageDownloadError(
    'Image artifact redirect handling failed'
  )
}

export async function downloadImageArtifact(
  input: DownloadImageArtifactInput
): Promise<ImageArtifactWriteResult> {
  await mkdir(input.tempDir, { recursive: true })
  throwIfAborted(input.signal)
  const response = await fetchWithRedirects(input)
  if (!response.ok) {
    throw Object.assign(
      new Error(`Image artifact download returned HTTP ${response.status}`),
      { statusCode: response.status }
    )
  }
  if (!response.body) {
    throw permanentImageDownloadError(
      'Image artifact response has no body'
    )
  }

  const declaredMimeType = normalizeMimeType(
    response.headers.get('content-type')
  )
  if (
    declaredMimeType &&
    !ALLOWED_MIME_TYPES.has(declaredMimeType)
  ) {
    throw permanentImageDownloadError(
      'Image artifact response has an unsupported MIME type'
    )
  }
  const maxBytes = input.maxBytes || DEFAULT_MAX_BYTES
  const contentLength = Number(response.headers.get('content-length') || 0)
  if (contentLength > maxBytes) {
    throw permanentImageDownloadError(
      'Image artifact exceeds the maximum allowed size'
    )
  }

  const temporaryPath = join(
    input.tempDir,
    `.image-${randomUUID()}.download`
  )
  const hash = createHash('sha256')
  let size = 0
  const file = await open(temporaryPath, 'wx')
  try {
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<
        Uint8Array
      >) {
        throwIfAborted(input.signal)
        const bytes = Buffer.from(chunk)
        size += bytes.length
        if (size > maxBytes) {
          throw permanentImageDownloadError(
            'Image artifact exceeds the maximum allowed size'
          )
        }
        hash.update(bytes)
        await file.write(bytes)
      }
    } finally {
      await file.close()
    }

    throwIfAborted(input.signal)
    const metadata = await inspectImage(temporaryPath, declaredMimeType)
    return await persistArtifact({
      ...input,
      source: { filePath: temporaryPath },
      mimeType: metadata.mimeType,
      size,
      sha256: hash.digest('hex'),
      width: metadata.width,
      height: metadata.height
    })
  } finally {
    await file.close().catch(() => undefined)
    await unlink(temporaryPath).catch(() => undefined)
  }
}

export async function persistInlineImageArtifact(
  input: PersistInlineImageArtifactInput
): Promise<ImageArtifactWriteResult> {
  const dataUri =
    /^data:([^;,]+);base64,(.*)$/is.exec(input.base64.trim())
  const declaredMimeType =
    normalizeMimeType(input.mimeType) ||
    normalizeMimeType(dataUri?.[1])
  const encoded = dataUri?.[2] || input.base64
  const content = Buffer.from(encoded.replace(/\s+/g, ''), 'base64')
  if (content.length === 0 && encoded.length > 0) {
    throw permanentImageDownloadError(
      'Image artifact contains invalid Base64 data'
    )
  }
  if (content.length > (input.maxBytes || DEFAULT_MAX_BYTES)) {
    throw permanentImageDownloadError(
      'Image artifact exceeds the maximum allowed size'
    )
  }
  const metadata = await inspectImage(content, declaredMimeType)
  const arrayBuffer = content.buffer.slice(
    content.byteOffset,
    content.byteOffset + content.byteLength
  ) as ArrayBuffer
  return await persistArtifact({
    ...input,
    source: { buffer: arrayBuffer },
    mimeType: metadata.mimeType,
    size: content.length,
    sha256: createHash('sha256').update(content).digest('hex'),
    width: metadata.width,
    height: metadata.height
  })
}
