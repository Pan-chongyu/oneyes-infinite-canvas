import { useTranslation } from "react-i18next";
import { GenerationQuantity } from "@/components/generation-settings-controls";
import { reasoningEffortLabel, TextSettingsPanel } from "@/components/text-settings-panel";
import { canvasThemes } from "@/lib/canvas-theme";
import { getGenerationCount, MAX_GENERATION_COUNT } from "@/lib/generation-count";
import { DEFAULT_VIDEO_FRAME_COUNT } from "@/services/director-video";
import { usesNativeGemini, type AiConfig, type ReasoningEffort } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { CanvasGenerationSettingsPopover, type GenerationSettingsTrigger } from "./canvas-generation-settings-popover";

type CanvasTextSettingsPopoverProps = GenerationSettingsTrigger & {
    config: AiConfig;
    onConfigChange: (key: "reasoningEffort", value: ReasoningEffort) => void;
    count?: number;
    onCountChange: (count: number) => void;
    videoFrameCount?: number;
    onVideoFrameCountChange?: (count: number) => void;
};

export function CanvasTextSettingsPopover({ config, onConfigChange, count, onCountChange, videoFrameCount, onVideoFrameCountChange, ...trigger }: CanvasTextSettingsPopoverProps) {
    const { t } = useTranslation();
    const theme = canvasThemes[useThemeStore(state => state.theme)];
    const reasoning = !usesNativeGemini(config, config.model || config.textModel);
    const generations = getGenerationCount(count);
    const frames = videoFrameCount ?? DEFAULT_VIDEO_FRAME_COUNT;
    const summary = [
        reasoning && t("canvas.controls.reasoning"),
        reasoning && reasoningEffortLabel(config.reasoningEffort || "auto"),
        t("canvas.controls.generations", { count: generations }),
        onVideoFrameCountChange && t("canvas.videoWorkflow.frames", { count: frames }),
    ].filter(Boolean).join(" · ");

    return (
        <CanvasGenerationSettingsPopover kind="text" summary={summary} {...trigger}>
            <div className="space-y-3.5">
                <GenerationQuantity label={t("settingsPanels.text.count")} value={generations} max={MAX_GENERATION_COUNT} theme={theme} onChange={onCountChange} />
                {reasoning && <TextSettingsPanel config={config} onConfigChange={onConfigChange} theme={theme} />}
                {onVideoFrameCountChange && (
                    <div className="space-y-2 border-t pt-3" style={{ borderColor: theme.node.stroke }}>
                        <GenerationQuantity label={t("canvas.videoWorkflow.frameCount")} value={frames} theme={theme} onChange={onVideoFrameCountChange} />
                        <p className="mb-0! text-xs leading-relaxed" style={{ color: theme.node.muted }}>{t("canvas.videoWorkflow.sampleHint")}</p>
                    </div>
                )}
            </div>
        </CanvasGenerationSettingsPopover>
    );
}
