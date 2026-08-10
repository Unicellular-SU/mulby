import type {
  AiImageCapabilities,
  AiImageRequest,
  AiImageValidationIssue,
  AiImageValidationResult
} from '../../../shared/types/ai'
import { normalizeImageRequest } from './request-normalizer'

function issue(
  code: AiImageValidationIssue['code'],
  message: string,
  path?: string
): AiImageValidationIssue {
  return { code, message, ...(path ? { path } : {}) }
}

function includesSize(
  sizes: Array<{ width: number; height: number }> | undefined,
  value: { width: number; height: number }
): boolean {
  return (
    !sizes ||
    sizes.some(
      (candidate) =>
        candidate.width === value.width && candidate.height === value.height
    )
  )
}

export function validateImageRequest(
  request: AiImageRequest,
  capabilities: AiImageCapabilities
): AiImageValidationResult {
  let normalized: AiImageRequest
  try {
    normalized = normalizeImageRequest(request)
  } catch (error) {
    return {
      valid: false,
      errors: [
        issue(
          'invalid_request',
          error instanceof Error ? error.message : String(error)
        )
      ],
      warnings: []
    }
  }

  const errors: AiImageValidationIssue[] = []
  const operation = normalized.operation
  const inputs = normalized.inputs || []
  const sources = inputs.filter((input) => input.role === 'source')
  const references = inputs.filter((input) => input.role === 'reference')
  const masks = inputs.filter((input) => input.role === 'mask')

  if (!capabilities.operations.includes(operation)) {
    errors.push(
      issue(
        'unsupported_operation',
        `Image operation "${operation}" is not supported`,
        'operation'
      )
    )
  }

  if (operation === 'generate' && inputs.length > 0) {
    errors.push(
      issue(
        'invalid_request',
        'Image generation does not accept input images',
        'inputs'
      )
    )
  }
  if (
    (operation === 'edit' ||
      operation === 'inpaint' ||
      operation === 'variation') &&
    sources.length === 0
  ) {
    errors.push(
      issue(
        'invalid_request',
        `Image ${operation} requires a source image`,
        'inputs'
      )
    )
  }
  if (operation === 'inpaint' && sources.length !== 1) {
    errors.push(
      issue(
        'invalid_request',
        'Image inpaint requires exactly one source image',
        'inputs'
      )
    )
  }
  if (operation === 'inpaint' && masks.length !== 1) {
    errors.push(
      issue(
        'invalid_request',
        'Image inpaint requires exactly one mask image',
        'inputs'
      )
    )
  }
  if (masks.length > 0 && !capabilities.input.supportsMask) {
    errors.push(
      issue(
        'unsupported_parameter',
        'The selected image profile does not support masks',
        'inputs'
      )
    )
  }
  if (masks.length > 1) {
    errors.push(
      issue('invalid_request', 'Only one image mask is allowed', 'inputs')
    )
  }
  if (sources.length > capabilities.input.maxSourceImages) {
    errors.push(
      issue(
        'unsupported_parameter',
        `At most ${capabilities.input.maxSourceImages} source images are supported`,
        'inputs'
      )
    )
  }
  if (references.length > capabilities.input.maxReferenceImages) {
    errors.push(
      issue(
        'unsupported_parameter',
        `At most ${capabilities.input.maxReferenceImages} reference images are supported`,
        'inputs'
      )
    )
  }

  const output = normalized.output || { count: 1 }
  const sizeMode = capabilities.output.sizeMode
  if (output.exactSize && sizeMode !== 'exact') {
    errors.push(
      issue(
        'unsupported_parameter',
        `The selected image profile uses ${sizeMode} output sizing`,
        'output.exactSize'
      )
    )
  } else if (
    output.exactSize &&
    !includesSize(capabilities.output.exactSizes, output.exactSize)
  ) {
    errors.push(
      issue(
        'unsupported_parameter',
        'The requested exact image size is not supported',
        'output.exactSize'
      )
    )
  }
  if (output.aspectRatio && sizeMode !== 'ratio') {
    errors.push(
      issue(
        'unsupported_parameter',
        `The selected image profile uses ${sizeMode} output sizing`,
        'output.aspectRatio'
      )
    )
  } else if (
    output.aspectRatio &&
    capabilities.output.aspectRatios &&
    !capabilities.output.aspectRatios.includes(output.aspectRatio)
  ) {
    errors.push(
      issue(
        'unsupported_parameter',
        'The requested image aspect ratio is not supported',
        'output.aspectRatio'
      )
    )
  }
  if (
    output.resolution &&
    sizeMode !== 'resolution' &&
    !capabilities.output.resolutions
  ) {
    errors.push(
      issue(
        'unsupported_parameter',
        `The selected image profile uses ${sizeMode} output sizing`,
        'output.resolution'
      )
    )
  } else if (
    output.resolution &&
    capabilities.output.resolutions &&
    !capabilities.output.resolutions.includes(output.resolution)
  ) {
    errors.push(
      issue(
        'unsupported_parameter',
        'The requested image resolution is not supported',
        'output.resolution'
      )
    )
  }
  if ((output.count || 1) > capabilities.output.maxCount) {
    errors.push(
      issue(
        'unsupported_parameter',
        `At most ${capabilities.output.maxCount} output images are supported`,
        'output.count'
      )
    )
  }

  const outputFields = [
    ['format', output.format, capabilities.output.formats],
    ['quality', output.quality, capabilities.output.qualities],
    ['background', output.background, capabilities.output.backgrounds]
  ] as const
  for (const [name, value, allowed] of outputFields) {
    if (value && (!allowed || !allowed.includes(value as never))) {
      errors.push(
        issue(
          'unsupported_parameter',
          `The requested image ${name} is not supported`,
          `output.${name}`
        )
      )
    }
  }

  for (const [name, value] of Object.entries(
    normalized.providerOptions || {}
  )) {
    const schema = capabilities.providerOptions?.[name]
    if (!schema) {
      errors.push(
        issue(
          'unsupported_parameter',
          `Unknown image provider option "${name}"`,
          `providerOptions.${name}`
        )
      )
      continue
    }
    if (typeof value !== schema.type) {
      errors.push(
        issue(
          'invalid_request',
          `Image provider option "${name}" must be a ${schema.type}`,
          `providerOptions.${name}`
        )
      )
      continue
    }
    if (schema.enum && !schema.enum.includes(value as never)) {
      errors.push(
        issue(
          'unsupported_parameter',
          `Image provider option "${name}" has an unsupported value`,
          `providerOptions.${name}`
        )
      )
    }
    if (
      typeof value === 'number' &&
      ((schema.minimum !== undefined && value < schema.minimum) ||
        (schema.maximum !== undefined && value > schema.maximum))
    ) {
      errors.push(
        issue(
          'invalid_request',
          `Image provider option "${name}" is outside the allowed range`,
          `providerOptions.${name}`
        )
      )
    }
  }

  return {
    valid: errors.length === 0,
    normalized,
    errors,
    warnings: []
  }
}
