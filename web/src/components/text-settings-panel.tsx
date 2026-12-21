import { useTranslation } from "react-i18next";

import i18n from "@/i18n";
import { SettingOption } from "@/components/generation-settings-controls";
import { type CanvasTheme } from "@/lib/canvas-theme";
import type { AiConfig, ReasoningEffort } from "@/stores/use-config-store";

const reasoningEffortOptions: ReasoningEffort[] = ["auto", "low", "medium", "high", "xhigh"];

type TextSettingsPanelProps = {
    config: AiConfig;
    onConfigChange: (key: "reasoningEffort", value: ReasoningEffort) => void;
    theme: CanvasTheme;
};

export function TextSettingsPanel({ config, onConfigChange, theme }: TextSettingsPanelProps) {
    const { t } = useTranslation();
    return (
        <div className="space-y-2">
            <div className="text-xs font-medium">{t("settingsPanels.text.reasoning")}</div>
            <div className="grid grid-cols-5 items-stretch gap-1.5">
                {reasoningEffortOptions.map(value => (
                    <SettingOption key={value} selected={(config.reasoningEffort || "auto") === value} theme={theme}
                        emphasize className="min-h-8 break-words px-0.5 py-1 text-xs! leading-tight!"
                        onClick={() => onConfigChange("reasoningEffort", value)}>
                        {t(`settingsPanels.common.${value}`)}
                    </SettingOption>
                ))}
            </div>
        </div>
    );
}

export function reasoningEffortLabel(value: ReasoningEffort) {
    return reasoningEffortOptions.includes(value) ? i18n.t(`settingsPanels.common.${value}`) : value;
}
