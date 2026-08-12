import { ProviderSettingsSection } from './ai-settings/ProviderSettingsSection'
import AiSettingsHeader from './ai-settings/AiSettingsHeader'
import AiSettingsStatusPanels from './ai-settings/AiSettingsStatusPanels'
import AiSettingsModalsHost from './ai-settings/AiSettingsModalsHost'
import { SettingsLikePageShell } from './SettingsLikePageChrome'
import { useAiSettingsViewModel } from './ai-settings/useAiSettingsViewModel'

interface AiSettingsViewProps {
  onBack: () => void
  onOpenMcpSettings?: () => void
  onOpenToolsSettings?: () => void
  onOpenSkillsSettings?: () => void
  onOpenImageTasks: () => void
}

export default function AiSettingsView({ onBack, onOpenMcpSettings, onOpenToolsSettings, onOpenSkillsSettings, onOpenImageTasks }: AiSettingsViewProps) {
  const {
    headerProps,
    statusProps,
    providerSectionProps,
    modalsHostProps
  } = useAiSettingsViewModel({
    onBack,
    onOpenMcpSettings,
    onOpenToolsSettings,
    onOpenSkillsSettings,
    onOpenImageTasks
  })

  return (
    <SettingsLikePageShell>
      <AiSettingsHeader {...headerProps} />

      <div className="flex min-h-0 flex-1 no-drag">
        <div className="mx-auto flex min-h-0 w-full max-w-7xl flex-1 flex-col px-4 pb-5 pt-5 md:px-6">
          <AiSettingsStatusPanels {...statusProps} />

          <div className="min-h-0 flex-1">
            <ProviderSettingsSection {...providerSectionProps} />
          </div>
        </div>
      </div>

      <AiSettingsModalsHost {...modalsHostProps} />
    </SettingsLikePageShell>
  )
}
