import type {
  AiImageCapabilities,
  AiImageCapabilityOverrides,
  AiImageTaskErrorCode,
  AiImageTaskState
} from '../../../shared/types/ai'

export type AiImageAdapterId =
  | 'openai-images'
  | 'gemini-images'
  | 'declarative-http-images'

export interface AiImageEndpointSet {
  generate?: string
  edit?: string
  variation?: string
  upload?: string
  poll?: string
  recover?: string
  cancel?: string
}

export interface AiImageRequestMapping {
  sizeMode: AiImageCapabilities['output']['sizeMode']
  editTransport: 'multipart' | 'uploads'
  responseMode?: 'json' | 'sse'
}

export interface AiImageResponseExtraction {
  lifecycle: AiImageCapabilities['lifecycle']['mode']
  outputsPaths?: string[]
  taskIdPath?: string
  statusPath?: string
  progressPath?: string
  statusUrlPath?: string
  resultUrlPath?: string
  cancelUrlPath?: string
  errorCodePath?: string
  errorMessagePath?: string
}

export type AiImageBindingResponseOverrides = Partial<
  Pick<AiImageResponseExtraction, 'errorCodePath' | 'errorMessagePath'>
>

export interface AiImageErrorRule {
  status?: number
  providerCode?: string
  code: AiImageTaskErrorCode
  retryable: boolean
}

export type AiImageMappingSource =
  | 'model'
  | 'prompt'
  | 'output.count'
  | 'output.exactSize'
  | 'output.aspectRatio'
  | 'output.resolution'
  | 'output.format'
  | 'output.quality'
  | 'output.background'
  | 'preparedInputs.urls'
  | 'task.id'
  | 'request.clientTag'

export interface AiImageFieldMapping {
  source?: AiImageMappingSource
  constant?: string | number | boolean
  target: string
  transport: 'json' | 'multipart'
  transform?:
    | 'identity'
    | 'string'
    | 'number'
    | 'boolean'
    | 'array'
    | 'size-wxh'
    | 'aspect-ratio'
  omitIfEmpty?: boolean
}

export interface AiImageUploadMapping {
  encoding: 'multipart'
  fileField: string
  fieldMappings?: AiImageFieldMapping[]
  response: {
    fileIdPath: string
    urlPath: string
    expiresAtPath?: string
  }
}

export interface AiImageReferenceImageMapping {
  mode: 'inline-multipart' | 'uploaded-urls'
  target: string
  maxCount?: number
}

export interface AiImageRequestMappingV2 {
  encoding: 'json' | 'multipart'
  responseMode: 'json' | 'sse'
  fieldMappings: AiImageFieldMapping[]
  referenceImages?: AiImageReferenceImageMapping
  upload?: AiImageUploadMapping
}

export type AiImageSubmissionSafety =
  | {
      mode: 'idempotency'
      location: 'header' | 'json'
      target: string
    }
  | {
      mode: 'lookup'
      requestTarget: string
      recoverEndpoint: string
      recoverIdSource: 'task.id' | 'request.clientTag'
      consistencyWindowMs: number
      authoritativeNotFound: boolean
    }
  | { mode: 'none' }

export interface AiImageProtocolBinding {
  id: string
  profileId: string
  profileVersion: string
  match: {
    origins?: string[]
    basePathPrefixes?: string[]
    modelsDevProviderIds?: string[]
    providerTypes?: string[]
    providerModelIds?: string[]
    exactProviderModelIds?: string[]
    canonicalModelIds?: string[]
    modelAliases?: string[]
    families?: string[]
    requiresInputModalities?: string[]
    requiresOutputModalities?: string[]
  }
  canonicalModelId?: string
  endpointOverrides?: Partial<AiImageEndpointSet>
  capabilityOverrides?: AiImageCapabilityOverrides
  requestOverrides?: Partial<AiImageRequestMappingV2>
  responseOverrides?: AiImageBindingResponseOverrides
}

export interface AiImageProviderProfile {
  id: string
  version: string
  adapter: string
  capabilities: AiImageCapabilities
  endpoints: AiImageEndpointSet
  request: AiImageRequestMapping
  response: AiImageResponseExtraction
  submissionSafety?: AiImageSubmissionSafety
  statusMapping?: Record<string, AiImageTaskState>
  errorRules?: AiImageErrorRule[]
  allowedControlOrigins?: string[]
}

export interface AiImageProviderProfileV2 {
  id: string
  version: string
  adapter: AiImageAdapterId
  capabilities: AiImageCapabilities
  endpoints: AiImageEndpointSet
  request: AiImageRequestMappingV2
  response: AiImageResponseExtraction
  submissionSafety?: AiImageSubmissionSafety
  statusMapping?: Record<string, AiImageTaskState>
  errorRules?: AiImageErrorRule[]
  allowedControlOrigins?: string[]
}

export interface ResolvedImageProfile {
  profile: AiImageProviderProfile
  capabilities: AiImageCapabilities
  capabilitySources: Record<string, 'profile' | 'provider' | 'model' | 'legacy'>
  requiresConfirmation: boolean
  warnings: string[]
}
