import type { AiImageRequest } from '../../../shared/types/ai'

export interface LegacyImageGenerateInput {
  prompt: string
  model: string
  size?: string
  aspectRatio?: string
  count?: number
}

export interface LegacyImageEditInput {
  imageAttachmentId: string
  prompt: string
  model: string
  referenceAttachmentIds?: string[]
  size?: string
  aspectRatio?: string
  maskAttachmentId?: string
  requestId?: string
}

export function parseExactSize(
  value?: string
): { width: number; height: number } | undefined {
  const match = /^([1-9]\d*)x([1-9]\d*)$/i.exec(String(value || '').trim())
  return match
    ? { width: Number(match[1]), height: Number(match[2]) }
    : undefined
}

function normalizeOutput(
  output: AiImageRequest['output']
): NonNullable<AiImageRequest['output']> {
  const selectors = [
    output?.exactSize,
    output?.aspectRatio,
    output?.resolution
  ].filter((value) => value !== undefined)
  if (selectors.length > 1) {
    throw new Error(
      'Image output accepts only one of exactSize, aspectRatio, or resolution'
    )
  }

  if (output?.exactSize) {
    const { width, height } = output.exactSize
    if (
      !Number.isInteger(width) ||
      width <= 0 ||
      !Number.isInteger(height) ||
      height <= 0
    ) {
      throw new Error('Image exactSize width and height must be positive integers')
    }
  }

  const aspectRatio = output?.aspectRatio?.trim()
  if (aspectRatio && !/^[1-9]\d*(?:\.\d+)?:[1-9]\d*(?:\.\d+)?$/.test(aspectRatio)) {
    throw new Error('Image aspectRatio must use a positive width:height format')
  }

  const count = output?.count ?? 1
  if (!Number.isInteger(count) || count <= 0) {
    throw new Error('Image output count must be a positive integer')
  }

  return {
    ...output,
    ...(aspectRatio ? { aspectRatio } : {}),
    count
  }
}

export function normalizeImageRequest(input: AiImageRequest): AiImageRequest {
  const model = input.model.trim()
  const prompt = input.prompt.trim()
  if (!model) throw new Error('Image model is required')
  if (!prompt) throw new Error('Image prompt is required')

  const inputs = input.inputs?.map((item) => {
    const attachmentId = item.attachmentId.trim()
    if (!attachmentId) throw new Error('Image attachmentId is required')
    return { attachmentId, role: item.role }
  })
  const clientTag = input.clientTag?.trim()

  return {
    operation: input.operation,
    model,
    prompt,
    ...(clientTag ? { clientTag } : {}),
    ...(inputs ? { inputs } : {}),
    output: normalizeOutput(input.output),
    ...(input.providerOptions
      ? { providerOptions: { ...input.providerOptions } }
      : {})
  }
}

function normalizeLegacyOutput(input: {
  size?: string
  aspectRatio?: string
  count?: number
}): AiImageRequest['output'] {
  const aspectRatio = input.aspectRatio?.trim()
  if (aspectRatio) {
    return { aspectRatio, ...(input.count === undefined ? {} : { count: input.count }) }
  }

  const size = input.size?.trim()
  if (size) {
    const exactSize = parseExactSize(size)
    if (!exactSize) {
      throw new Error(`Invalid legacy image size: ${input.size}`)
    }
    return { exactSize, ...(input.count === undefined ? {} : { count: input.count }) }
  }

  return input.count === undefined ? undefined : { count: input.count }
}

export function normalizeLegacyGenerateInput(
  input: LegacyImageGenerateInput
): AiImageRequest {
  return normalizeImageRequest({
    operation: 'generate',
    model: input.model,
    prompt: input.prompt,
    output: normalizeLegacyOutput(input)
  })
}

export function normalizeLegacyEditInput(
  input: LegacyImageEditInput
): AiImageRequest {
  const inputs: NonNullable<AiImageRequest['inputs']> = [
    { attachmentId: input.imageAttachmentId, role: 'source' },
    ...(input.referenceAttachmentIds || []).map((attachmentId) => ({
      attachmentId,
      role: 'reference' as const
    })),
    ...(input.maskAttachmentId
      ? [{ attachmentId: input.maskAttachmentId, role: 'mask' as const }]
      : [])
  ]

  return normalizeImageRequest({
    operation: input.maskAttachmentId ? 'inpaint' : 'edit',
    model: input.model,
    prompt: input.prompt,
    inputs,
    output: normalizeLegacyOutput(input)
  })
}
