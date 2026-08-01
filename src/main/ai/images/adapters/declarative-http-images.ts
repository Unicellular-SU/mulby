import type { AiImageOperation } from '../../../../shared/types/ai'
import type {
  AdapterHttpPlan,
  AdapterUploadResult,
  AiImageAdapter,
  ProviderTaskHandle
} from '../adapter'
import {
  buildDeclarativeRecover,
  buildDeclarativeSubmit,
  buildDeclarativeUpload
} from '../declarative-mapper'
import {
  extractDeclarativePoll,
  extractDeclarativeRecover,
  extractDeclarativeSubmit,
  extractDeclarativeUpload
} from '../declarative-response'
import type {
  AiImageProviderProfile,
  AiImageRequestMappingV2,
  AiImageUploadMapping
} from '../provider-profile'

// Catalog v2 profiles carry the declarative mapping in `request`; v1 profiles
// carry AiImageRequestMapping instead. The v2 shape is detected structurally
// so old pinned snapshots never need remote data to be recognized.
function declarativeRequestMapping(
  profile: AiImageProviderProfile
): AiImageRequestMappingV2 {
  const candidate = profile.request as unknown as AiImageRequestMappingV2
  if (
    candidate &&
    (candidate.encoding === 'json' || candidate.encoding === 'multipart') &&
    Array.isArray(candidate.fieldMappings)
  ) {
    return candidate
  }
  throw new Error(
    `Image profile has no declarative request mapping: ${profile.id}`
  )
}

function requiredUploadMapping(
  profile: AiImageProviderProfile
): AiImageUploadMapping {
  const upload = declarativeRequestMapping(profile).upload
  if (!upload) {
    throw new Error(
      `Image profile has no declarative upload mapping: ${profile.id}`
    )
  }
  return upload
}

function submitEndpoint(
  profile: AiImageProviderProfile,
  operation: AiImageOperation
): string {
  const endpoint =
    operation === 'generate'
      ? profile.endpoints.generate
      : operation === 'variation'
        ? profile.endpoints.variation ||
          profile.endpoints.edit ||
          profile.endpoints.generate
        : profile.endpoints.edit || profile.endpoints.generate
  if (!endpoint) {
    throw new Error(`Image profile has no ${operation} endpoint`)
  }
  return endpoint
}

function handlePlan(url: string, method: 'GET' | 'POST'): AdapterHttpPlan {
  return {
    kind: 'http',
    url,
    method,
    headers: {},
    responseMode: 'json'
  }
}

export function createDeclarativeHttpImagesAdapter(): AiImageAdapter {
  return {
    id: 'declarative-http-images',
    version: '1',
    buildSubmit(context) {
      if (!context.taskId) {
        throw new Error(
          'Declarative image submit requires a stable task id'
        )
      }
      return buildDeclarativeSubmit({
        taskId: context.taskId,
        endpoint: submitEndpoint(
          context.profile,
          context.request.operation
        ),
        context,
        mapping: declarativeRequestMapping(context.profile)
      })
    },
    parseSubmit(response, profile, context) {
      return extractDeclarativeSubmit({
        status: response.status,
        body: response.body,
        profile,
        providerBaseURL: context?.provider.baseURL,
        bindingId: context?.bindingId
      })
    },
    buildPoll(handle) {
      return handlePlan(handle.statusUrl, 'GET')
    },
    parsePoll(response, profile, handle) {
      return extractDeclarativePoll({
        status: response.status,
        body: response.body,
        profile,
        handle
      })
    },
    buildRecover(context) {
      return buildDeclarativeRecover(context)
    },
    parseRecover(response, profile, context) {
      return extractDeclarativeRecover({
        status: response.status,
        body: response.body,
        profile,
        elapsedMs: context.elapsedMs,
        context,
        bindingId: context.bindingId
      })
    },
    buildCancel(handle: ProviderTaskHandle) {
      if (!handle.cancelUrl) {
        throw new Error('Image provider task has no cancel URL')
      }
      return handlePlan(handle.cancelUrl, 'POST')
    },
    buildUpload(context) {
      return buildDeclarativeUpload({
        endpoint: context.endpoint,
        prepared: context.prepared,
        mapping: requiredUploadMapping(context.profile)
      })
    },
    parseUpload(response, profile): AdapterUploadResult {
      return extractDeclarativeUpload({
        status: response.status,
        body: response.body,
        mapping: requiredUploadMapping(profile).response,
        now: Date.now(),
        profileId: profile.id
      })
    }
  }
}
