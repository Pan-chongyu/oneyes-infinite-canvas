import { useEffect, type ReactNode } from "react";
import { Slider } from "antd";
import { useTranslation } from "react-i18next";

import i18n from "@/i18n";
import { ImageSettingsTheme } from "@/components/image-settings-panel";
import { type CanvasTheme } from "@/lib/canvas-theme";
import { clampVideoSeconds, computeVideoSize, inferVideoRatio, parseAspectRatio, parseVideoResolution, readVideoDimensions, VIDEO_SECONDS_MAX, VIDEO_SECONDS_MIN, videoRatioOptions } from "@/lib/media-size";
import { getVideoModelInfo, hasExtensionSource, videoModelConfigError, videoModelDuration, videoReferenceTasks } from "@/lib/video-model-info";
import { useVideoCatalogStore } from '@/stores/use-video-catalog-store';
import { useModelCatalogStore } from '@/stores/use-model-catalog-store';
import { videoModelState } from '@/lib/video-model-status';
import { videoReferenceFileLimit, videoReferenceFormatName } from '@/lib/video-material-policy';
import { formatBytes } from '@/lib/image-utils';
import { type AiConfig } from "@/stores/use-config-store";
import type { VideoAdvancedOptions } from "@/lib/video-model-defaults";
import { emptyVideoReferences, isMiniMaxVideoModel, isSupportedMiniMaxVideoResolution, usesGrokVideoReferences, videoResolutionOptionsForModel, type VideoReferenceSummary } from "@/lib/video-capabilities";
const videoModeOptions = [
    { value: "frames", labelKey: "frames" },
    { value: "reference", labelKey: "reference" },
];
const taskLabels = { auto: "自动", reference: "参考生成", edit: "编辑视频", extend: "延长视频", extend_source: "续写原片" } as const;

export const videoResolutionOptions = videoResolutionOptionsForModel("");
export const videoSizeOptions = videoRatioOptions.map((item) => ({ value: item.value, get label() { return item.value === "auto" ? i18n.t("settingsPanels.common.auto") : item.value; } }));
export const videoSecondsRange = { min: VIDEO_SECONDS_MIN, max: VIDEO_SECONDS_MAX };

type VideoSettingsPanelProps = {
    config: AiConfig;
    model?: string;
    inputs?: VideoReferenceSummary;
    onConfigChange: (key: "vquality" | "size" | "videoSeconds" | "videoGenerateAudio" | "videoWatermark" | "videoMode" | keyof VideoAdvancedOptions, value: string) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    showModelSummary?: boolean;
    showModelDetails?: boolean;
    visible?: boolean;
    validateReferences?: boolean;
    compact?: boolean;
    className?: string;
};

export function VideoSettingsPanel({ config, model, inputs = emptyVideoReferences, onConfigChange, theme, showTitle = true, showModelSummary = true, showModelDetails = true, visible = true, validateReferences = true, compact = false, className = "w-[320px] space-y-4 rounded-2xl px-1 py-0.5" }: VideoSettingsPanelProps) {
    const { t } = useTranslation();
    const catalog = useVideoCatalogStore(state => state.catalog);
    useModelCatalogStore(state => state.discoveryVersion);
    useEffect(() => { if (visible) void useModelCatalogStore.getState().sync(); }, [visible]);
    const selectedModel = model || config.model || config.videoModel;
    const info = getVideoModelInfo(config, selectedModel, catalog);
    const controlsInfo = info;
    const parameters = info?.parameters;
    const tasks = videoReferenceTasks(info);
    const extension = hasExtensionSource(info, config);
    const sourceOnly = parameters?.duration_follows_input;
    const unavailable = selectedModel && videoModelState(config, selectedModel, catalog).disabled;
    const configError = unavailable ? '该模型暂不可用，请选择其他模型。已有任务可继续取回。' : videoModelConfigError(config, selectedModel, validateReferences ? inputs : undefined);
    const referenceLimited = !controlsInfo && usesGrokVideoReferences({ ...config, model: selectedModel }, inputs);
    const miniMaxModel = isMiniMaxVideoModel(selectedModel);
    const resolutionOptions = controlsInfo ? controlsInfo.resolutions.map((value) => ({ value, label: videoResolutionLabel(value) })) : videoResolutionOptionsForModel(selectedModel);
    const seconds = info ? Number(config.videoSeconds) : Number(clampVideoSeconds(config.videoSeconds || "6"));
    const videoMode = info ? config.videoMode : normalizeVideoModeValue(config.videoMode);
    const resolution = controlsInfo ? String(config.vquality || "").replace(/p$/i, "").toLowerCase() : parseVideoResolution(config.vquality);
    const selectedRatio = info?.ratios.find((ratio) => ratio === config.size) || inferVideoRatio(config.size || "auto");
    const dimensions = readVideoDimensions(config.size || "auto", resolution, selectedRatio);
    const ratios = controlsInfo ? controlsInfo.ratios.map((value) => ({ value, ...(parseAspectRatio(value) || { width: 0, height: 0 }) })) : videoRatioOptions;
    const modes = controlsInfo ? videoModeOptions.filter((item) => controlsInfo.modes.includes(item.value as "frames" | "reference")) : videoModeOptions;
    const duration = info ? videoModelDuration(info, resolution) : videoSecondsRange;
    const durationValues = info ? videoModelDuration(info, resolution).values : undefined;
    const discreteSeconds = durationValues?.some((value, index) => index > 0 && value !== durationValues[index - 1] + 1) ? durationValues : undefined;
    const secondsValid = Number.isInteger(seconds) && seconds >= duration.min && seconds <= duration.max && (!discreteSeconds || discreteSeconds.includes(seconds));
    const applySize = (nextResolution: string, ratio: string) => {
        if (referenceLimited && parseVideoResolution(nextResolution) === "1080") return;
        onConfigChange("vquality", nextResolution);
        onConfigChange("size", controlsInfo ? ratio : computeVideoSize(nextResolution, ratio));
    };
    const selectResolution = (nextResolution: string) => {
        if (referenceLimited && parseVideoResolution(nextResolution) === "1080") return;
        if (selectedRatio === "auto") onConfigChange("vquality", nextResolution);
        else applySize(nextResolution, selectedRatio);
        const nextDuration = info && videoModelDuration(info, nextResolution);
        if (info?.parameters && nextDuration && !(seconds === -1 && info.parameters.duration_automatic) &&
            !sourceOnly && !nextDuration.values?.includes(seconds)) onConfigChange('videoSeconds', String(nextDuration.values?.includes(info.defaultSeconds) || info.defaultSeconds === -1 ? info.defaultSeconds : nextDuration.min));
    };

    return (
        <ImageSettingsTheme theme={theme}>
            <div data-video-settings className={className} style={{ color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()}>
                {showTitle ? <div className="text-lg font-semibold">{t("settingsPanels.video.title")}</div> : null}
                {info && showModelSummary && showModelDetails ? (
                    <div className="space-y-1 text-xs leading-relaxed" aria-label="当前视频模型">
                        <div className="font-medium break-words">{info.id}</div>
                        <div style={{ color: theme.node.muted }}>{info.summary}</div>
                    </div>
                ) : null}
                {configError ? <p role="alert" className="border-l-2 pl-3 text-xs font-medium leading-5" style={{ color: theme.node.text, borderColor: theme.node.text }}>{configError}</p> : null}
                {info?.id.startsWith('grok-imagine-video') && !info.capabilities ? <p role="status" className="text-xs leading-5" style={{ color: theme.node.muted }}>支持文字和参考图片生成，不支持参考视频、视频编辑或上传参考音频。</p> : null}
                <SettingGroup title={t("settingsPanels.video.quality")} color={theme.node.muted}>
                    <div className={compact ? "grid grid-cols-3 gap-2" : "grid grid-cols-4 gap-2.5"}>
                        {resolutionOptions.map((item) => (
                            <OptionPill key={item.value} selected={resolution.toLowerCase() === item.value.toLowerCase()} disabled={referenceLimited && item.value === "1080"} theme={theme} onClick={() => selectResolution(item.value)}>
                                {item.label}
                            </OptionPill>
                        ))}
                        {!controlsInfo ? <ResolutionInput value={resolution} allowNamedTier={miniMaxModel} theme={theme} onChange={selectResolution} /> : null}
                    </div>
                    {info && (!compact || showModelSummary || configError) ? <div className="text-xs" style={{ color: theme.node.muted }}>当前分辨率：{config.vquality || "未设置"}</div> : null}
                    {!controlsInfo && miniMaxModel && !isSupportedMiniMaxVideoResolution(config.vquality) ? <p role="alert" className="text-xs leading-5" style={{ color: theme.node.muted }}>该模型仅支持 768P、1080P、2K，请先选择支持的分辨率。</p> : null}
                    {referenceLimited ? <p role="status" className="text-xs leading-5" style={{ color: theme.node.muted }}>{t("apiErrors.grokVideoReferenceResolutionHint")}</p> : null}
                </SettingGroup>
                {!controlsInfo ? <SettingGroup title={t("settingsPanels.video.size")} color={theme.node.muted}>
                    <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2.5">
                        <DimensionInput prefix="W" value={dimensions.width} disabled={selectedRatio === "auto"} theme={theme} onChange={(value) => updateDimension("width", value, dimensions, onConfigChange)} />
                        <span className="text-lg opacity-45">↔</span>
                        <DimensionInput prefix="H" value={dimensions.height} disabled={selectedRatio === "auto"} theme={theme} onChange={(value) => updateDimension("height", value, dimensions, onConfigChange)} />
                    </div>
                </SettingGroup> : null}
                {!sourceOnly && <SettingGroup title={t("settingsPanels.video.ratio")} color={theme.node.muted}>
                    <div className="grid grid-cols-4 gap-2.5">
                        {ratios.map((item) => (
                            <button
                                key={item.value}
                                type="button"
                                aria-pressed={selectedRatio === item.value}
                                className={`flex cursor-pointer items-center justify-center rounded-xl border bg-transparent text-sm transition hover:opacity-80 motion-reduce:transition-none ${compact ? 'h-9 gap-2' : 'h-[72px] flex-col gap-1.5'}`}
                                style={{ borderColor: selectedRatio === item.value ? theme.node.text : theme.node.stroke, color: theme.node.text }}
                                onMouseDown={(event) => event.stopPropagation()}
                                onClick={() => applySize(resolution, item.value)}
                            >
                                <SizePreview width={item.width} height={item.height} color={theme.node.text} compact={compact} />
                                <span>{item.value === "auto" ? t("settingsPanels.common.auto") : item.value}</span>
                            </button>
                        ))}
                    </div>
                    {info && (!compact || showModelSummary || configError) ? <div className="text-xs" style={{ color: theme.node.muted }}>当前输出尺寸：{config.size || "未设置"}</div> : null}
                </SettingGroup>}
                {sourceOnly ? <p className="text-xs" style={{ color: theme.node.muted }}>成片时长和画幅跟随源视频。</p> :
                <SettingGroup title={t("settingsPanels.video.seconds")} color={theme.node.muted}>
                    {info?.parameters?.duration_automatic && <OptionPill selected={seconds === -1} theme={theme} onClick={() => onConfigChange("videoSeconds", "-1")}>智能时长</OptionPill>}
                    {discreteSeconds || duration.min === duration.max ? (
                        <div className="grid grid-cols-4 gap-2.5">
                            {(discreteSeconds || [duration.min]).map((value) => (
                                <OptionPill key={value} selected={seconds === value} theme={theme} onClick={() => onConfigChange("videoSeconds", String(value))}>{value}s</OptionPill>
                            ))}
                        </div>
                    ) : (
                        <div className="flex items-center gap-3" onMouseDown={(event) => event.stopPropagation()}>
                            {secondsValid || seconds === -1 && parameters?.duration_automatic ? <Slider className="min-w-0 flex-1" min={duration.min} max={duration.max} step={1} value={secondsValid ? seconds : duration.min} onChange={(value) => onConfigChange("videoSeconds", String(Array.isArray(value) ? value[0] : value))} /> : <span className="min-w-0 flex-1 text-xs" style={{ color: theme.node.muted }}>请调整为支持的时长</span>}
                            <SecondsInput value={info ? config.videoSeconds : seconds} min={duration.min} max={duration.max} preserveInvalid={Boolean(info)} theme={theme} onCommit={(value) => onConfigChange("videoSeconds", value)} />
                            <span className="shrink-0 text-sm" style={{ color: theme.node.muted }}>s</span>
                        </div>
                    )}
                    {info ? <div className="text-xs" style={{ color: theme.node.muted }}>当前 {seconds === -1 && info.parameters?.duration_automatic ? "智能时长" : `${config.videoSeconds || "未设置"} 秒`} · {discreteSeconds ? `支持 ${discreteSeconds.join(" / ")} 秒` : duration.min === duration.max ? `固定 ${duration.min} 秒` : `支持 ${duration.min}–${duration.max} 秒`}</div> : null}
                </SettingGroup>}
                {!sourceOnly && <SettingGroup title={t("settingsPanels.video.mode")} color={theme.node.muted}>
                    <div className="grid grid-cols-2 gap-2.5">
                        {modes.map((item) => (
                            <OptionPill key={item.value} selected={videoMode === item.value} theme={theme} onClick={() => onConfigChange("videoMode", item.value)}>
                                {item.value === "frames" && info?.parameters?.last_frame_supported === false ? "首帧" : t(`settingsPanels.video.modes.${item.labelKey}`)}
                            </OptionPill>
                        ))}
                    </div>
                </SettingGroup>}
                {videoMode === "frames" && parameters?.tail_frame_without_first && inputs.imageCount < 2 && (
                    <SettingGroup title="单张图片用作" color={theme.node.muted}>
                        <div className="grid grid-cols-2 gap-2.5">
                            <OptionPill selected={config.videoFrameRole !== "last"} theme={theme} onClick={() => onConfigChange("videoFrameRole", "first")}>首帧</OptionPill>
                            <OptionPill selected={config.videoFrameRole === "last"} theme={theme} onClick={() => onConfigChange("videoFrameRole", "last")}>尾帧</OptionPill>
                        </div>
                    </SettingGroup>
                )}
                {videoMode === "reference" && parameters && tasks && (
                    <SettingGroup title="参考视频用法" color={theme.node.muted}>
                        <div className="grid grid-cols-2 gap-2.5">
                            {tasks.map(value => (
                                <OptionPill key={value} selected={value === (tasks.includes(config.videoReferenceTask || "") ? config.videoReferenceTask : tasks[0])}
                                    theme={theme} onClick={() => {
                                        onConfigChange("videoReferenceTask", value);
                                        if ((value === "edit" || value === "extend") && parameters.duration_automatic && parameters.aspect_ratios.includes("adaptive")) {
                                            onConfigChange("size", "auto");
                                            if (value === "edit") onConfigChange("videoSeconds", "-1");
                                        }
                                    }}>{taskLabels[value as keyof typeof taskLabels] || value}</OptionPill>
                            ))}
                        </div>
                        {extension && <p data-video-extension className="text-xs leading-relaxed" style={{ color: theme.node.muted }}>
                            第 1 段视频作为续写原片{parameters.extend_video_min_seconds && parameters.extend_video_max_seconds
                                ? `（${parameters.extend_video_min_seconds}–${parameters.extend_video_max_seconds} 秒）` : ""}，不计入参考视频总时长。设置的秒数为新增片段时长。
                        </p>}
                    </SettingGroup>
                )}
                {parameters?.output_formats && parameters.output_formats.length > 1 && (
                    <SettingGroup title="成片格式" color={theme.node.muted}>
                        <div className="grid grid-cols-2 gap-2.5">
                            {parameters.output_formats.map(value => (
                                <OptionPill key={value} selected={value === (config.videoOutputFormat || parameters.output_formats?.[0])}
                                    theme={theme} onClick={() => onConfigChange("videoOutputFormat", value)}>{value.toUpperCase()}</OptionPill>
                            ))}
                        </div>
                    </SettingGroup>
                )}
                {info?.audio === "optional" ? (
                    <SettingGroup title="生成音频" color={theme.node.muted}>
                        <div className="grid grid-cols-2 gap-2.5">
                            <OptionPill selected={config.videoGenerateAudio !== "false"} theme={theme} onClick={() => onConfigChange("videoGenerateAudio", "true")}>开启</OptionPill>
                            <OptionPill selected={config.videoGenerateAudio === "false"} theme={theme} onClick={() => onConfigChange("videoGenerateAudio", "false")}>关闭</OptionPill>
                        </div>
                    </SettingGroup>
                ) : info?.audio === "required" ? <SettingGroup title="生成音频" color={theme.node.muted}>
                    {parameters?.generate_audio ? <span className="text-xs" data-video-fixed-audio>固定开启</span> :
                        <OptionPill selected={config.videoGenerateAudio !== "false"} theme={theme} onClick={() => onConfigChange("videoGenerateAudio", "true")}>固定开启</OptionPill>}
                </SettingGroup> : info?.audio ? <div className="text-xs" style={{ color: theme.node.muted }}>不支持生成音频开关</div> : null}
                {info?.watermark === "optional" ? (
                    <SettingGroup title="视频水印" color={theme.node.muted}>
                        <div className="grid grid-cols-2 gap-2.5">
                            <OptionPill selected={config.videoWatermark === "true"} theme={theme} onClick={() => onConfigChange("videoWatermark", "true")}>开启</OptionPill>
                            <OptionPill selected={config.videoWatermark !== "true"} theme={theme} onClick={() => onConfigChange("videoWatermark", "false")}>关闭</OptionPill>
                        </div>
                    </SettingGroup>
                ) : null}
                {info && showModelDetails ? (
                    <div className="space-y-3 border-t pt-3 text-xs leading-relaxed" style={{ borderColor: theme.node.stroke }}>
                        {info.priceLines.length > 0 && <SettingGroup title="本站售价" color={theme.node.muted}>
                            <ul className="space-y-1">{info.priceLines.map((line) => <li key={line} className="break-words">{line}</li>)}</ul>
                            <p style={{ color: theme.node.muted }}>{info.priceDescription || '最终按任务实际用量结算。'}</p>
                        </SettingGroup>}
                        <SettingGroup title="参考素材与限制" color={theme.node.muted}>
                            <div style={{ color: theme.node.muted }}>
                                {([
                                    ["images", "图片"], ["videos", "视频"], ["audios", "音频"], ["total", "素材总数"],
                                ] as const).filter(([key]) => info.referenceLimits[key] !== undefined).map(([key, label]) => `${label}：${info.referenceLimits[key] === 0 ? "不支持" : `最多 ${info.referenceLimits[key]} 个`}`).join(" · ")}
                            </div>
                            {info.promptMax !== undefined && <div data-video-prompt-limits>提示词 {info.promptMin ? `${info.promptMin}–${info.promptMax}` : `最多 ${info.promptMax}`} 个字符</div>}
                            {info.parameters?.audio_requires_image && <div>参考音频需搭配至少一张参考图片。</div>}
                            {info.parameters && <ul className="space-y-1" data-video-file-limits>{(['image', 'video', 'audio'] as const).map((kind, index) => {
                                const limit = videoReferenceFileLimit(info, kind);
                                const label = ['图片', '视频', '音频'][index];
                                if (limit === 0 || info.referenceLimits[`${kind}s`] === 0) return <li key={kind}>不支持参考{label}</li>;
                                const rule = parameters?.reference_constraints?.[kind];
                                const total = kind === "video" ? parameters?.reference_video_total_max_seconds : kind === "audio" ? parameters?.reference_audio_total_max_seconds : undefined;
                                const details = [
                                    rule?.allowed_mime_types?.map(mime => videoReferenceFormatName(mime)).join(" / "),
                                    limit && `单个文件最多 ${formatBytes(limit)}`,
                                    rule?.min_width && rule?.min_height && `最小 ${rule.min_width} × ${rule.min_height} 像素`,
                                    rule?.min_aspect_ratio && `宽高比 ≥ ${rule.min_aspect_ratio}`,
                                    rule?.min_duration_seconds && `单段至少 ${rule.min_duration_seconds} 秒`,
                                    total && `合计最多 ${total} 秒`,
                                ].filter(Boolean);
                                return details.length ? <li key={kind}>参考{label} {details.join(" · ")}</li> : null;
                            })}</ul>}
                            {info.capabilities && <p style={{ color: theme.node.muted }}>{info.capabilities}</p>}
                            <ul className="space-y-1" style={{ color: theme.node.muted }}>{info.notes.map((line) => <li key={line} className="break-words">{line}</li>)}</ul>
                        </SettingGroup>
                    </div>
                ) : null}
            </div>
        </ImageSettingsTheme>
    );
}

export function videoResolutionLabel(value: string) {
    if (/^[1-9]\d*k$/i.test(value)) return value.toUpperCase();
    const normalized = parseVideoResolution(value);
    return normalized === "2K" ? "2K" : `${normalized}p`;
}

export function videoSizeLabel(value: string) {
    const ratio = inferVideoRatio(value);
    return ratio === "auto" ? i18n.t("settingsPanels.video.adaptive") : ratio;
}

export function videoSecondsLabel(value: string) {
    if (String(value).trim() === "-1") return i18n.t("settingsPanels.video.smart");
    return `${value || "6"}s`;
}

export function videoModeLabel(value: string) {
    return i18n.t(`settingsPanels.video.modes.${normalizeVideoModeValue(value)}`);
}

export function normalizeVideoModeValue(value: string | undefined) {
    return value === "reference" ? "reference" : "frames";
}

export function normalizeVideoSizeValue(value: string, resolution = "720") {
    if (value === "auto") return "auto";
    if (/^\d+x\d+$/.test(value || "")) return value;
    const ratio = inferVideoRatio(value);
    return ratio === "auto" ? "auto" : computeVideoSize(resolution, ratio);
}

export function normalizeVideoResolutionValue(value: string) {
    return parseVideoResolution(value);
}

function updateDimension(key: "width" | "height", value: number | null, dimensions: { width: number; height: number }, onConfigChange: VideoSettingsPanelProps["onConfigChange"]) {
    const next = Math.max(1, Math.floor(value || dimensions[key] || 720));
    onConfigChange("size", `${key === "width" ? next : dimensions.width}x${key === "height" ? next : dimensions.height}`);
}

function OptionPill({ selected, disabled = false, theme, onClick, children }: { selected: boolean; disabled?: boolean; theme: CanvasTheme; onClick: () => void; children: ReactNode }) {
    return (
        <button type="button" disabled={disabled} aria-pressed={selected} className="h-9 cursor-pointer rounded-full border px-2 text-sm transition hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-35" style={{ background: "transparent", borderColor: selected ? theme.node.text : theme.node.stroke, color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()} onClick={onClick}>
            {children}
        </button>
    );
}

function SettingGroup({ title, color, children }: { title: string; color: string; children: ReactNode }) {
    return (
        <div data-video-group className="space-y-2.5">
            <div className="text-xs font-medium" style={{ color }}>
                {title}
            </div>
            {children}
        </div>
    );
}

function ResolutionInput({ value, allowNamedTier = false, theme, onChange }: { value: string; allowNamedTier?: boolean; theme: CanvasTheme; onChange: (value: string) => void }) {
    return (
        <label className="flex h-9 overflow-hidden rounded-full border text-sm" style={{ borderColor: theme.node.stroke, color: theme.node.text }}>
            <input type={allowNamedTier ? "text" : "number"} min={1} className="min-w-0 flex-1 bg-transparent px-3 text-center uppercase outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none" value={value} onChange={(event) => onChange(event.target.value)} onMouseDown={(event) => event.stopPropagation()} />
            <span className="grid w-7 place-items-center pr-1" style={{ color: theme.node.muted }}>
                {allowNamedTier && value === "2K" ? "" : "p"}
            </span>
        </label>
    );
}

function SecondsInput({ value, min, max, preserveInvalid, theme, onCommit }: { value: string | number; min: number; max: number; preserveInvalid: boolean; theme: CanvasTheme; onCommit: (value: string) => void }) {
    const commit = (input: HTMLInputElement) => {
        const next = preserveInvalid ? input.value : clampVideoSeconds(input.value);
        input.value = next;
        onCommit(next);
    };

    return (
        <label className="flex h-9 w-[68px] shrink-0 overflow-hidden rounded-xl text-sm" style={{ background: theme.node.fill, color: theme.node.text }}>
            <input
                type="number"
                aria-label="视频时长（秒）"
                min={min}
                max={max}
                className="min-w-0 flex-1 bg-transparent px-2 text-center outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                defaultValue={value}
                key={value}
                onBlur={(event) => commit(event.currentTarget)}
                onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                }}
                onMouseDown={(event) => event.stopPropagation()}
            />
        </label>
    );
}

function DimensionInput({ prefix, value, disabled, theme, onChange }: { prefix: string; value: number; disabled: boolean; theme: CanvasTheme; onChange: (value: number | null) => void }) {
    return (
        <label className="flex h-9 overflow-hidden rounded-xl text-sm" style={{ background: theme.node.fill, color: theme.node.text, opacity: disabled ? 0.55 : 1 }}>
            <span className="grid w-9 place-items-center" style={{ color: theme.node.muted }}>
                {prefix}
            </span>
            <input type="number" min={1} disabled={disabled} className="min-w-0 flex-1 bg-transparent px-2 outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none" value={value || ""} onChange={(event) => onChange(Number(event.target.value) || null)} onMouseDown={(event) => event.stopPropagation()} />
        </label>
    );
}

function SizePreview({ width, height, color, compact = false }: { width: number; height: number; color: string; compact?: boolean }) {
    if (!width || !height) return null;
    const longSide = Math.max(width, height);
    const previewWidth = Math.max(compact ? 6 : 10, Math.round((width / longSide) * (compact ? 16 : 26)));
    const previewHeight = Math.max(compact ? 6 : 10, Math.round((height / longSide) * (compact ? 16 : 26)));
    return <span aria-hidden="true" className={`shrink-0 rounded-[2px] ${compact ? 'border' : 'border-2'}`} style={{ width: previewWidth, height: previewHeight, borderColor: color }} />;
}
