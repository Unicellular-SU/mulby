import {
  SettingsLikePageHeader,
  SettingsLikePageShell
} from './SettingsLikePageChrome'
import { systemPageTitle } from '../../shared/system-page-route'

interface AiImageTasksViewProps {
  onBack: () => void
}

export default function AiImageTasksView({ onBack }: AiImageTasksViewProps) {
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
