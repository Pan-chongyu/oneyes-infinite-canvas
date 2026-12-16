import { type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { ImageSettingsTheme } from "@/components/image-settings-panel";
import { audioFormatOptions, audioSpeedLabel, audioVoiceOptions, normalizeAudioFormatValue, normalizeAudioSpeedValue, normalizeAudioVoiceValue } from "@/lib/audio-generation";
import { type CanvasTheme } from "@/lib/canvas-theme";
import type { AiConfig } from "@/stores/use-config-store";
import { audioLanguage, audioLanguages, audioOperation, speechFormat, speechFormats, speechVoice, speechVoiceOptions, transcriptionFormat, transcriptionFormats } from "@/lib/oneyes-audio";

const speedOptions = ["0.75", "1", "1.25", "1.5"];

export type AudioSettingKey = "audioVoice" | "audioFormat" | "audioSpeed" | "audioInstructions" | "audioLanguage" | "audioTranscriptFormat";

type AudioSettingsPanelProps = {
    config: AiConfig;
    onConfigChange: (key: AudioSettingKey, value: string) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    voiceOnNode?: boolean;
    className?: string;
};

export function AudioSettingsPanel({ config, onConfigChange, theme, showTitle = true, voiceOnNode = false, className = "w-[320px] space-y-4 rounded-2xl px-1 py-0.5" }: AudioSettingsPanelProps) {
    const { t } = useTranslation();
    const voice = normalizeAudioVoiceValue(config.audioVoice);
    const format = normalizeAudioFormatValue(config.audioFormat);
    const speed = normalizeAudioSpeedValue(config.audioSpeed);
    const operation = audioOperation(config.model || config.audioModel);
    if (operation) return (
        <ImageSettingsTheme theme={theme}>
            <div className={className} style={{ color: theme.node.text }} onMouseDown={event => event.stopPropagation()}>
                {showTitle && <div className="text-sm font-semibold">{t(`oneyesAudio.${operation}`)}</div>}
                <div className="grid gap-3">
                    {operation === "speech" && !voiceOnNode && <AudioSelect label={t("settingsPanels.audio.voice")} value={speechVoice(config.audioVoice)}
                        theme={theme} options={speechVoiceOptions(t)} onChange={value => onConfigChange("audioVoice", value)} />}
                    <AudioSelect label={t("oneyesAudio.language")} value={audioLanguage(config.audioLanguage, operation)} theme={theme}
                        options={audioLanguages.map(value => ({ value, label: t(`oneyesAudio.languages.${value}`) }))}
                        onChange={value => onConfigChange("audioLanguage", value)} />
                    {operation === "speech" ? <AudioSelect label={t("settingsPanels.audio.format")} value={speechFormat(config.audioFormat)} theme={theme}
                        options={speechFormats.map(value => ({ value, label: value.toUpperCase() }))}
                        onChange={value => onConfigChange("audioFormat", value)} />
                        : <AudioSelect label={t("oneyesAudio.response")} value={transcriptionFormat(config.audioTranscriptFormat)} theme={theme}
                            options={transcriptionFormats.map(value => ({ value, label: t(`oneyesAudio.formats.${value}`) }))}
                            onChange={value => onConfigChange("audioTranscriptFormat", value)} />}
                    {operation === "speech" && !["wav", "mp3"].includes(speechFormat(config.audioFormat)) &&
                        <p className="m-0 text-xs leading-5" style={{ color: theme.node.muted }}>{t("oneyesAudio.rawDownload")}</p>}
                    <p className="m-0 text-xs leading-5" style={{ color: theme.node.muted }}>{t("oneyesAudio.billing")}</p>
                </div>
            </div>
        </ImageSettingsTheme>
    );

    return (
        <ImageSettingsTheme theme={theme}>
            <div className={className} style={{ color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()}>
                {showTitle ? <div className="text-lg font-semibold">{t("settingsPanels.audio.title")}</div> : null}
                <SettingGroup title={t("settingsPanels.audio.voice")} color={theme.node.muted}>
                    <div className="grid grid-cols-3 gap-2.5">
                        {audioVoiceOptions.map((item) => (
                            <OptionPill key={item.value} selected={voice === item.value} theme={theme} onClick={() => onConfigChange("audioVoice", item.value)}>
                                {item.label}
                            </OptionPill>
                        ))}
                    </div>
                </SettingGroup>
                <SettingGroup title={t("settingsPanels.audio.format")} color={theme.node.muted}>
                    <div className="grid grid-cols-3 gap-2.5">
                        {audioFormatOptions.map((item) => (
                            <OptionPill key={item.value} selected={format === item.value} theme={theme} onClick={() => onConfigChange("audioFormat", item.value)}>
                                {item.label}
                            </OptionPill>
                        ))}
                    </div>
                </SettingGroup>
                <SettingGroup title={t("settingsPanels.audio.speed")} color={theme.node.muted}>
                    <div className="grid grid-cols-4 gap-2.5">
                        {speedOptions.map((value) => (
                            <OptionPill key={value} selected={speed === value} theme={theme} onClick={() => onConfigChange("audioSpeed", value)}>
                                {audioSpeedLabel(value)}
                            </OptionPill>
                        ))}
                    </div>
                    <input
                        type="number"
                        min={0.25}
                        max={4}
                        step={0.05}
                        className="h-9 w-full rounded-full border bg-transparent px-3 text-center text-sm outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                        style={{ borderColor: theme.node.stroke, color: theme.node.text, WebkitTextFillColor: theme.node.text }}
                        value={config.audioSpeed || "1"}
                        onChange={(event) => onConfigChange("audioSpeed", event.target.value)}
                        onBlur={(event) => onConfigChange("audioSpeed", normalizeAudioSpeedValue(event.target.value))}
                        onMouseDown={(event) => event.stopPropagation()}
                    />
                </SettingGroup>
                <SettingGroup title={t("settingsPanels.audio.instructions")} color={theme.node.muted}>
                    <textarea
                        value={config.audioInstructions || ""}
                        placeholder={t("settingsPanels.audio.instructionsPlaceholder")}
                        className="thin-scrollbar h-20 w-full resize-none rounded-xl border bg-transparent px-3 py-2 text-sm leading-5 outline-none"
                        style={{ borderColor: theme.node.stroke, color: theme.node.text }}
                        onChange={(event) => onConfigChange("audioInstructions", event.target.value)}
                        onMouseDown={(event) => event.stopPropagation()}
                    />
                </SettingGroup>
            </div>
        </ImageSettingsTheme>
    );
}

function AudioSelect({ label, value, options, theme, onChange }: { label: string; value: string; options: { value: string; label: string }[]; theme: CanvasTheme; onChange: (value: string) => void }) {
    return <label className="grid min-w-0 gap-1.5 text-xs font-medium">
        <span style={{ color: theme.node.muted }}>{label}</span>
        <select className="h-9 w-full min-w-0 rounded-lg border px-2.5 text-sm focus-visible:outline-2" style={{ background: theme.node.panel, borderColor: theme.node.stroke, color: theme.node.text }}
            value={value} onChange={event => onChange(event.target.value)}>
            {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
    </label>;
}

function OptionPill({ selected, theme, onClick, children }: { selected: boolean; theme: CanvasTheme; onClick: () => void; children: ReactNode }) {
    return (
        <button type="button" className="h-9 cursor-pointer rounded-full border px-2 text-sm transition hover:opacity-80" style={{ background: "transparent", borderColor: selected ? theme.node.text : theme.node.stroke, color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()} onClick={onClick}>
            {children}
        </button>
    );
}

function SettingGroup({ title, color, children }: { title: string; color: string; children: ReactNode }) {
    return (
        <div className="space-y-2.5">
            <div className="text-xs font-medium" style={{ color }}>
                {title}
            </div>
            {children}
        </div>
    );
}
