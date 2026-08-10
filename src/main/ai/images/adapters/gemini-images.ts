import type {
  AdapterImageOutput,
  AdapterSubmitResult,
  AiImageAdapter
} from '../adapter'

function geminiOutputs(result: unknown): AdapterImageOutput[] {
  const root =
    result && typeof result === 'object'
      ? (result as Record<string, unknown>)
      : undefined
  const images = Array.isArray(root?.images) ? root.images : []
  return images.reduce<AdapterImageOutput[]>((outputs, image) => {
    if (typeof image === 'string') {
      outputs.push({ base64: image })
      return outputs
    }
    if (!image || typeof image !== 'object') return outputs
    const value = image as Record<string, unknown>
    const base64 =
      typeof value.base64 === 'string'
        ? value.base64
        : typeof value.data === 'string'
          ? value.data
          : undefined
    const url = typeof value.url === 'string' ? value.url : undefined
    const mimeType =
      typeof value.mimeType === 'string' ? value.mimeType : undefined
    if (base64 || url) outputs.push({ base64, url, mimeType })
    return outputs
  }, [])
}

export function createGeminiImagesAdapter(): AiImageAdapter {
  return {
    id: 'gemini-images',
    version: '1',
    buildSubmit(context) {
      const images = context.inputs
        .filter((input) => input.role !== 'mask')
        .map((input) => ({
          data: input.data,
          mediaType: input.mimeType,
          role: input.role
        }))
      const mask = context.inputs.find((input) => input.role === 'mask')
      return {
        kind: 'sdk',
        modelId: context.request.model,
        prompt:
          images.length > 0 || mask
            ? {
                text: context.request.prompt,
                images,
                ...(mask
                  ? {
                      mask: {
                        data: mask.data,
                        mediaType: mask.mimeType
                      }
                    }
                  : {})
              }
            : context.request.prompt,
        size: context.request.output?.exactSize
          ? `${context.request.output.exactSize.width}x${context.request.output.exactSize.height}`
          : undefined,
        aspectRatio: context.request.output?.aspectRatio,
        count: context.request.output?.count || 1
      }
    },
    parseSubmit() {
      throw new Error('Gemini image adapter uses SDK result parsing')
    },
    parseSdkResult(result): AdapterSubmitResult {
      const outputs = geminiOutputs(result)
      if (outputs.length === 0) {
        throw new Error('Gemini image result did not contain any outputs')
      }
      return { kind: 'completed', outputs }
    }
  }
}
