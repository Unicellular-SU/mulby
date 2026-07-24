import type {
  AiImageCapabilities,
  AiImageTaskErrorCode,
  AiImageTaskState
} from '../../../shared/types/ai'

export interface AiImageEndpointSet {
  generate?: string
  edit?: string
  variation?: string
  upload?: string
  poll?: string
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
  statusUrlPath?: string
  resultUrlPath?: string
  cancelUrlPath?: string
}

export interface AiImageErrorRule {
  status?: number
  providerCode?: string
  code: AiImageTaskErrorCode
  retryable: boolean
}

export interface AiImageProviderProfile {
  id: string
  version: string
  adapter: string
  capabilities: AiImageCapabilities
  endpoints: AiImageEndpointSet
  request: AiImageRequestMapping
  response: AiImageResponseExtraction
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
