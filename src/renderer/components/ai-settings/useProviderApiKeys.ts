import { useMemo, useState } from 'react'
import type { AiProviderConfig } from '../../../shared/types/ai'
import { splitApiKeyString } from '../../../shared/ai/apiKeyPool'
import { serializeApiKeys } from './shared'

interface UseProviderApiKeysArgs {
  selectedProvider: AiProviderConfig | null
  selectedProviderIndex: number
  handleUpdateProvider: (index: number, patch: Partial<AiProviderConfig>) => void
  setAiError: (message: string | null) => void
  setAiInfo: (message: string | null) => void
}

export function useProviderApiKeys({
  selectedProvider,
  selectedProviderIndex,
  handleUpdateProvider,
  setAiError,
  setAiInfo
}: UseProviderApiKeysArgs) {
  const [showApiKeyManagerModal, setShowApiKeyManagerModal] = useState(false)
  const [newApiKeyInput, setNewApiKeyInput] = useState('')

  const selectedProviderApiKeys = useMemo(() => splitApiKeyString(selectedProvider?.apiKey), [selectedProvider?.apiKey])

  const updateSelectedProviderApiKeys = (keys: string[]) => {
    if (!selectedProvider) return
    handleUpdateProvider(selectedProviderIndex, { apiKey: serializeApiKeys(keys) })
  }

  const openApiKeyManager = () => {
    if (!selectedProvider) return
    setNewApiKeyInput('')
    setShowApiKeyManagerModal(true)
  }

  const handleAddApiKey = () => {
    const pendingKeys = splitApiKeyString(newApiKeyInput)
    if (!pendingKeys.length) {
      setAiError('请输入有效的 API Key')
      return
    }
    const keySet = new Set(selectedProviderApiKeys)
    pendingKeys.forEach((key) => keySet.add(key))
    updateSelectedProviderApiKeys(Array.from(keySet))
    setNewApiKeyInput('')
    setAiInfo(`已添加 ${pendingKeys.length} 个 API Key`)
    setAiError(null)
  }

  const handleRemoveApiKey = (targetIndex: number) => {
    if (targetIndex < 0 || targetIndex >= selectedProviderApiKeys.length) return
    const nextKeys = selectedProviderApiKeys.filter((_, index) => index !== targetIndex)
    updateSelectedProviderApiKeys(nextKeys)
  }

  return {
    selectedProviderApiKeys,
    showApiKeyManagerModal,
    newApiKeyInput,
    setShowApiKeyManagerModal,
    setNewApiKeyInput,
    openApiKeyManager,
    handleAddApiKey,
    handleRemoveApiKey
  }
}
