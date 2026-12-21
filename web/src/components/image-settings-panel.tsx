import { type ReactNode, useState } from "react";
import { ConfigProvider, Switch } from "antd";
import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";

import i18n from "@/i18n";
import { GenerationQuantity, SettingOption } from "@/components/generation-settings-controls";
import { getGenerationCount, MAX_GENERATION_COUNT } from "@/lib/generation-count";
import { type CanvasTheme } from "@/lib/canvas-theme";
import { inferMediaRatio, inferMediaScale, mediaRatioOptions, mediaScaleOptions, parseAspectRatio, parsePixelSize, selectImageSize } from "@/lib/media-size";
import { nativeImageAspectRatio, resolveGeminiImageConfig, resolveImageRequestSize } from "@/lib/image-request-size";
import { isOneYesSunburst } from "@/services/api/image-stream";
import { modelOptionName, resolveModelChannel, resolveModelScript, usesNativeGemini, type AiConfig } from "@/stores/use-config-store";

const qualityOptions = [
    { value: "auto", labelKey: "auto" },
    { value: "low", labelKey: "low" },
    { value: "medium", labelKey: "medium" },
    { value: "high", labelKey: "high" },
    { value: "xhigh", labelKey: "xhigh" },
    { value: "max", labelKey: "max" },
];
const DIMENSION_STEP = 16;

export const imageQualityOptions = qualityOptions.map((item) => ({ value: item.value, get label() { return i18n.t(`settingsPanels.common.${item.labelKey}`); } }));
export const imageAspectOptions = mediaRatioOptions.map((item) => ({ value: item.value, label: item.value === "auto" ? i18n.t("settingsPanels.common.auto") : item.value }));
export const imageScaleOptions = mediaScaleOptions.map((value) => ({ value, label: value === "auto" ? i18n.t("settingsPanels.common.auto") : value }));

type ImageSettingsPanelProps = {
    config: AiConfig;
    onConfigChange: (key: "quality" | "size" | "count" | "background", value: string) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    className?: string;
    maxCount?: number;
    quickCount?: number;
    sizeOnly?: boolean;
    compact?: boolean;
};

export function ImageSettingsPanel({ config, onConfigChange, theme, showTitle = true, className = "w-[320px] space-y-4 rounded-2xl px-1 py-0.5", maxCount = MAX_GENERATION_COUNT, quickCount = 10, sizeOnly = false, compact = false }: ImageSettingsPanelProps) {
    const { t, i18n } = useTranslation();
    const [snapDimensionToStep, setSnapDimensionToStep] = useState(false);
    const [customSizeOpen, setCustomSizeOpen] = useState(() => Boolean(parsePixelSize(config.size)));
    const quality = config.quality || "auto";
    const count = getGenerationCount(config.count, maxCount);
    const activeSize = config.size || "auto";
    const transparentBackground = config.background === "transparent";
    const model = config.model || config.imageModel;
    const channel = resolveModelChannel(config, model);
    const gemini = usesNativeGemini(config, model);
    const showAppearance = !sizeOnly && !gemini;
    const optionClass = compact ? "min-h-8 px-1 text-xs! leading-tight!" : "min-h-9 !rounded-full px-2 !text-sm";
    const sectionClass = compact ? "space-y-1.5" : "space-y-2.5";
    const sunburst = !gemini && isOneYesSunburst(modelOptionName(model), channel.baseUrl) && !resolveModelScript(config, model);
    // A legacy ratio by itself is still an explicit request at the 1K preset.
    const selectedScale = sunburst && parseAspectRatio(activeSize) ? "1k" : inferMediaScale(activeSize);
    const usesNativeSize = sunburst && selectedScale === "auto";
    const selectedRatio = inferMediaRatio(activeSize);
    const requestedSize = resolveImageRequestSize(activeSize);
    const dimensions = !gemini && !usesNativeSize && requestedSize ? parsePixelSize(requestedSize) : null;
    const showDimensions = dimensions && (!compact || customSizeOpen);
    const applySize = (scale: string, ratio: string) => onConfigChange("size", selectImageSize(scale, ratio));
    const selectScale = (scale: string) => applySize(scale, selectedRatio);
    const selectRatio = (ratio: string) => applySize(selectedScale, ratio);
    const geminiSize = gemini ? resolveGeminiImageConfig(config).imageConfig : undefined;
    const autoHint = selectedScale === "auto" ? t("settingsPanels.image.autoSize")
        : t("settingsPanels.image.autoRatioSize", { scale: selectedScale.toUpperCase() });
    const sizeHint = usesNativeSize ? t("settingsPanels.image.nativeSizeWithRatio", { ratio: nativeImageAspectRatio(activeSize) || t("settingsPanels.common.auto") })
        : selectedRatio === "auto" ? autoHint
        : gemini ? [geminiSize?.imageSize, geminiSize?.aspectRatio].filter(Boolean).join(" · ")
        : requestedSize?.replace(/^(\d+)x(\d+)$/i, "$1 × $2");
    const updateDimension = (key: "width" | "height", value: number | null) => {
        if (!dimensions) return;
        const next = Math.max(1, Math.floor(value || dimensions[key] || 1024));
        const width = key === "width" ? next : dimensions.width;
        const height = key === "height" ? next : dimensions.height;
        onConfigChange("size", `${alignDimension(width, snapDimensionToStep)}x${alignDimension(height, snapDimensionToStep)}`);
    };

    const quantity = !sizeOnly && (
        <div className="space-y-2">
            <GenerationQuantity label={t("settingsPanels.image.count")} value={count} max={maxCount} theme={theme} onChange={value => onConfigChange("count", String(value))} />
            <div className={compact ? "grid grid-cols-5 gap-1 @min-[276px]:grid-cols-10" : "grid grid-cols-5 gap-2"}>
                {Array.from({ length: Math.min(quickCount, maxCount) }, (_, index) => index + 1).map(value => (
                    <SettingOption key={value} selected={count === value} theme={theme} label={t("settingsPanels.image.images", { count: value })}
                        className={compact ? "min-h-7 text-xs! tabular-nums" : "min-h-9 text-xs!"}
                        onClick={() => onConfigChange("count", String(value))}>
                        {compact ? value : t("settingsPanels.image.images", { count: value })}
                    </SettingOption>
                ))}
            </div>
        </div>
    );

    return (
        <ImageSettingsTheme theme={theme}>
            <div
                className={className}
                style={{ color: theme.node.text }}
                onMouseDown={(event) => {
                    event.stopPropagation();
                    if (event.defaultPrevented || event.target instanceof HTMLInputElement) return;
                    if (document.activeElement instanceof HTMLInputElement && event.currentTarget.contains(document.activeElement)) document.activeElement.blur();
                }}
            >
                {showTitle ? <div className="text-lg font-semibold">{t("settingsPanels.image.title")}</div> : null}
                {compact && quantity}
                {showAppearance && <div className={sectionClass}>
                    <SettingTitle color={theme.node.muted}>{t("settingsPanels.image.quality")}</SettingTitle>
                    <div className={!compact ? "grid grid-cols-3 gap-2.5" : i18n.language.startsWith("zh") ? "grid grid-cols-6 gap-1" : "grid grid-cols-3 gap-1.5"}>
                        {qualityOptions.map((item) => (
                            <SettingOption className={optionClass} key={item.value} selected={quality === item.value} theme={theme} onClick={() => onConfigChange("quality", item.value)}>
                                {t(`settingsPanels.common.${item.labelKey}`)}
                            </SettingOption>
                        ))}
                    </div>
                </div>}
                <div className={sectionClass}>
                    {compact && dimensions && (
                        <button type="button" data-custom-image-size aria-expanded={customSizeOpen}
                            className="flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-lg border px-2.5 text-xs! hover:bg-black/5 dark:hover:bg-white/10"
                            style={{ borderColor: theme.node.stroke }} onClick={() => setCustomSizeOpen(open => !open)}>
                            <span className="flex-1 text-left">{t("settingsPanels.image.customSize")}</span>
                            <span data-image-size-hint className="tabular-nums">{sizeHint}</span>
                            <ChevronDown className={`size-3.5 transition-transform motion-reduce:transition-none ${customSizeOpen ? "rotate-180" : ""}`} />
                        </button>
                    )}
                    {(!compact || !dimensions || showDimensions) && <div className="flex items-center justify-between gap-3">
                        <SettingTitle color={theme.node.muted}>{t("settingsPanels.image.size")}</SettingTitle>
                        {dimensions && <div className="flex items-center gap-2">
                            <span className="text-xs font-medium" style={{ color: theme.node.muted }}>
                                {t("settingsPanels.image.align16")}
                            </span>
                            <span title={t("settingsPanels.image.align16Hint")} onMouseDown={(event) => event.stopPropagation()}>
                                <Switch size="small" aria-label={t("settingsPanels.image.align16")} checked={snapDimensionToStep} onChange={setSnapDimensionToStep} />
                            </span>
                        </div>}
                    </div>}
                    {showDimensions && <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2.5">
                        <DimensionInput prefix="W" value={dimensions.width} theme={theme} alignToStep={snapDimensionToStep} onChange={(value) => updateDimension("width", value)} />
                        <span className="text-lg opacity-45">↔</span>
                        <DimensionInput prefix="H" value={dimensions.height} theme={theme} alignToStep={snapDimensionToStep} onChange={(value) => updateDimension("height", value)} />
                    </div>}
                    {sizeHint && (!compact || !dimensions) && <p data-image-size-hint className="mb-0! text-xs leading-5" style={{ color: theme.node.muted }}>{sizeHint}</p>}
                </div>
                <div className={sectionClass}>
                    <SettingTitle color={theme.node.muted}>{t("settingsPanels.image.resolution")}</SettingTitle>
                    <div className={compact ? "grid grid-cols-4 gap-1.5" : "grid grid-cols-4 gap-2.5"}>
                        {mediaScaleOptions.map((value) => (
                            <SettingOption className={optionClass} key={value} selected={selectedScale === value} theme={theme} onClick={() => selectScale(value)}>
                                {value === "auto" ? t(sunburst ? "settingsPanels.image.nativeSize" : "settingsPanels.common.auto") : value}
                            </SettingOption>
                        ))}
                    </div>
                    {sunburst && !usesNativeSize && <p className="mb-0! text-xs leading-5" style={{ color: theme.node.muted }}>{t("settingsPanels.image.sunburstSizeHint")}</p>}
                    {dimensions && selectedScale === "4k" && <p className="mb-0! text-xs leading-5" style={{ color: theme.node.muted }}>{t("settingsPanels.image.fourKHint")}</p>}
                </div>
                <div className={sectionClass}>
                    <SettingTitle color={theme.node.muted}>{t("settingsPanels.image.aspectRatio")}</SettingTitle>
                    <div className={compact ? "grid grid-cols-5 gap-1.5" : "grid grid-cols-4 gap-2.5"}>
                        {mediaRatioOptions.map((item) => (
                            <SettingOption key={item.value} selected={selectedRatio === item.value} theme={theme}
                                className={compact ? "flex h-12 flex-col items-center justify-center gap-1 text-xs!" : "flex h-[72px] flex-col items-center justify-center gap-1.5 !rounded-xl !text-sm"}
                                onClick={() => selectRatio(item.value)}>
                                <AspectIcon compact={compact} width={item.width} height={item.height} color={theme.node.text} />
                                <span>{item.value === "auto" ? t("settingsPanels.common.auto") : item.value}</span>
                            </SettingOption>
                        ))}
                    </div>
                </div>
                {showAppearance && <div className="flex items-center justify-between gap-3">
                    <div className="space-y-0.5">
                        <SettingTitle color={theme.node.muted}>{t("settingsPanels.image.transparent")}</SettingTitle>
                        <div className="text-xs" style={{ color: theme.node.muted }}>
                            {t("settingsPanels.image.transparentHint")}
                        </div>
                    </div>
                    <span onMouseDown={(event) => event.stopPropagation()}>
                        <Switch size="small" aria-label={t("settingsPanels.image.transparent")} checked={transparentBackground} onChange={(checked) => onConfigChange("background", checked ? "transparent" : "")} />
                    </span>
                </div>}
                {!compact && quantity}
            </div>
        </ImageSettingsTheme>
    );
}

export function ImageSettingsTheme({ theme, children }: { theme: CanvasTheme; children: ReactNode }) {
    return (
        <ConfigProvider
            theme={{
                token: { colorBgContainer: theme.toolbar.panel, colorBgElevated: theme.toolbar.panel, colorBorder: theme.node.stroke, colorPrimary: theme.node.activeStroke, colorText: theme.node.text, colorTextLightSolid: theme.node.panel },
                components: {
                    Button: { defaultBg: theme.toolbar.panel, defaultBorderColor: theme.node.stroke, defaultColor: theme.node.text },
                    Slider: { railBg: theme.node.stroke, railHoverBg: theme.node.stroke, trackBg: theme.node.activeStroke, handleColor: theme.node.text, handleActiveColor: theme.node.text },
                },
            }}
        >
            {children}
        </ConfigProvider>
    );
}

export function imageQualityLabel(value: string) {
    return qualityOptions.some((item) => item.value === value) ? i18n.t(`settingsPanels.common.${value}`) : value;
}

export function imageSizeLabel(size: string) {
    const scale = inferMediaScale(size);
    const ratio = inferMediaRatio(size);
    const pixels = parsePixelSize(size);
    if (pixels) return `${pixels.width}×${pixels.height}`;
    if (ratio === "auto") return scale === "auto" ? i18n.t("settingsPanels.common.auto") : `${scale} · ${i18n.t("settingsPanels.common.auto")}`;
    if (scale === "auto") return ratio;
    return `${scale} · ${ratio}`;
}

function DimensionInput({ prefix, value, theme, alignToStep, onChange }: { prefix: string; value: number; theme: CanvasTheme; alignToStep: boolean; onChange: (value: number | null) => void }) {
    const commit = (input: HTMLInputElement) => {
        if (input.value === String(value)) return;
        const next = alignDimension(Math.max(1, Math.floor(Number(input.value) || value || 1024)), alignToStep);
        input.value = String(next);
        onChange(next);
    };

    return (
        <label className="flex h-9 overflow-hidden rounded-xl text-sm" style={{ background: theme.node.fill, color: theme.node.text }}>
            <span className="grid w-9 place-items-center" style={{ color: theme.node.muted }}>
                {prefix}
            </span>
            <input
                type="number"
                min={1}
                aria-label={prefix}
                className="min-w-0 flex-1 bg-transparent px-2 outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                defaultValue={value || ""}
                key={`${prefix}-${value}`}
                onBlur={(event) => commit(event.currentTarget)}
                onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                }}
                onMouseDown={(event) => event.stopPropagation()}
            />
        </label>
    );
}

function AspectIcon({ width, height, color, compact }: { width: number; height: number; color: string; compact: boolean }) {
    if (!width || !height) return null;
    const ratio = width / height;
    const side = compact ? 16 : 24;
    const boxWidth = ratio >= 1 ? side : side * ratio;
    const boxHeight = ratio >= 1 ? side / ratio : side;
    return (
        <span className={compact ? "grid h-4 place-items-center" : "grid h-7 w-9 place-items-center"}>
            <span className={compact ? "rounded-[2px] border" : "border-2"} style={{ width: boxWidth, height: boxHeight, borderColor: color }} />
        </span>
    );
}

function SettingTitle({ children, color }: { children: string; color: string }) {
    return (
        <div className="text-xs font-medium" style={{ color }}>
            {children}
        </div>
    );
}

function alignDimension(value: number, enabled: boolean) {
    return enabled ? Math.ceil(value / DIMENSION_STEP) * DIMENSION_STEP : value;
}
