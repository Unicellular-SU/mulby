import {
  SettingsLikePageHeader,
  SettingsLikePageShell
} from './SettingsLikePageChrome'
import { systemPageTitle } from '../../shared/system-page-route'
import { useAiImageTasksViewModel } from './ai-image-tasks/useAiImageTasksViewModel'

interface AiImageTasksViewProps {
  onBack: () => void
}

export default function AiImageTasksView({ onBack }: AiImageTasksViewProps) {
  useAiImageTasksViewModel()

  return (
    <SettingsLikePageShell>
      <SettingsLikePageHeader
        eyebrow="AI Image Tasks"
        title={systemPageTitle('ai-image-tasks')}
        onBack={onBack}
      />
    </SettingsLikePageShell>
  )
}
