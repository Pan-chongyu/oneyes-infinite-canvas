import { useTranslation } from "react-i18next";
import { ImageSettingsPanel, imageQualityLabel, imageSizeLabel } from "@/components/image-settings-panel";
import { canvasThemes } from "@/lib/canvas-theme";
import { getGenerationCount } from "@/lib/generation-count";
import { useThemeStore } from "@/stores/use-theme-store";
import { usesNativeGemini, type AiConfig } from "@/stores/use-config-store";
import { CanvasGenerationSettingsPopover, type GenerationSettingsTrigger } from "./canvas-generation-settings-popover";

export function CanvasImageSettingsPopover({ config, onConfigChange, ...trigger }: GenerationSettingsTrigger & {
    config: AiConfig;
    onConfigChange: (key: keyof AiConfig, value: string) => void;
}) {
    const { t } = useTranslation();
    const theme = canvasThemes[useThemeStore(state => state.theme)];
    const summary = [
        !usesNativeGemini(config, config.model || config.imageModel) && imageQualityLabel(config.quality || "auto"),
        imageSizeLabel(config.size || "auto"),
        t("canvas.controls.images", { count: getGenerationCount(config.count) }),
    ].filter(Boolean).join(" · ");
    return (
        <CanvasGenerationSettingsPopover kind="image" summary={summary} {...trigger}>
            <ImageSettingsPanel config={config} onConfigChange={onConfigChange} theme={theme} compact showTitle={false} className="space-y-3.5" />
        </CanvasGenerationSettingsPopover>
    );
}
