import { useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Settings2 } from "lucide-react";
import { Button } from "antd";
import { useTranslation } from "react-i18next";

import { AudioSettingsPanel, type AudioSettingKey } from "@/components/audio-settings-panel";
import { audioFormatLabel, audioSpeedLabel, audioVoiceLabel } from "@/lib/audio-generation";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import type { AiConfig } from "@/stores/use-config-store";
import { audioLanguage, audioOperation, speechFormat, speechVoice, speechVoiceName, speechVoiceOptions, transcriptionFormat } from "@/lib/oneyes-audio";

type CanvasAudioSettingsPopoverProps = {
    config: AiConfig;
    onConfigChange: (key: AudioSettingKey, value: string) => void;
    buttonClassName?: string;
    disabled?: boolean;
    voiceOnNode?: boolean;
    placement?: "topLeft" | "top" | "topRight" | "bottomLeft" | "bottom" | "bottomRight";
};

export function CanvasAudioSettingsPopover({ config, onConfigChange, buttonClassName, placement = "topLeft", disabled, voiceOnNode }: CanvasAudioSettingsPopoverProps) {
    const { t } = useTranslation();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const buttonRef = useRef<HTMLSpanElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(false);
    const [buttonRect, setButtonRect] = useState<DOMRect | null>(null);

    useEffect(() => { setOpen(false); }, [disabled, config.model]);

    useEffect(() => {
        if (!open) return;
        const syncPosition = () => setButtonRect(buttonRef.current?.getBoundingClientRect() || null);
        const closeOnOutsidePointer = (event: PointerEvent) => {
            const target = event.target;
            if (!(target instanceof Node)) return;
            if (buttonRef.current?.contains(target) || panelRef.current?.contains(target)) return;
            setOpen(false);
        };

        syncPosition();
        window.addEventListener("resize", syncPosition);
        window.addEventListener("scroll", syncPosition, true);
        window.addEventListener("pointerdown", closeOnOutsidePointer, true);
        return () => {
            window.removeEventListener("resize", syncPosition);
            window.removeEventListener("scroll", syncPosition, true);
            window.removeEventListener("pointerdown", closeOnOutsidePointer, true);
        };
    }, [open]);

    const close = () => {
        setOpen(false);
        buttonRef.current?.querySelector("button")?.focus({ preventScroll: true });
    };
    const panel = open && !disabled && buttonRect ? <AudioSettingsPortal buttonRect={buttonRect} panelRef={panelRef} placement={placement} theme={theme} config={config} onConfigChange={onConfigChange} onClose={close} voiceOnNode={voiceOnNode} /> : null;
    const operation = audioOperation(config.model);
    const language = operation && t(`oneyesAudio.languages.${audioLanguage(config.audioLanguage, operation)}`);
    const voiceControl = voiceOnNode && operation === "speech";
    const summary = operation === "speech" ? `${voiceControl ? "" : speechVoiceName(config.audioVoice) + " · "}${language} · ${speechFormat(config.audioFormat).toUpperCase()}`
        : operation === "transcription" ? `${language} · ${t(`oneyesAudio.outputLabels.${transcriptionFormat(config.audioTranscriptFormat)}`)}`
            : `${audioVoiceLabel(config.audioVoice)} · ${audioFormatLabel(config.audioFormat)} · ${audioSpeedLabel(config.audioSpeed)}`;

    return (
        <>
            <span className={voiceControl ? "grid min-w-0 grid-cols-2 items-center gap-1.5" : "inline-flex min-w-0"}>
                {voiceControl && <label className="relative flex h-8 min-w-0 items-center gap-1.5 rounded-md border px-2 text-xs focus-within:ring-2 focus-within:ring-ring" style={{ borderColor: theme.node.stroke, background: theme.node.fill }}>
                    <span className="shrink-0" style={{ color: theme.node.muted }}>{t("settingsPanels.audio.voice")}</span>
                    <strong className="min-w-0 flex-1 truncate font-medium">{speechVoiceName(config.audioVoice)}</strong>
                    <ChevronDown aria-hidden className="size-3.5 shrink-0" />
                    <select data-speech-voice aria-label={t("settingsPanels.audio.voice")} disabled={disabled}
                        className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
                        value={speechVoice(config.audioVoice)} onKeyDown={event => event.stopPropagation()}
                        onChange={event => onConfigChange("audioVoice", event.target.value)}>
                        {speechVoiceOptions(t).map(({ value, label }) => <option key={value} value={value} style={{ background: theme.node.panel, color: theme.node.text }}>{label}</option>)}
                    </select>
                </label>}
                <span ref={buttonRef} className="inline-flex min-w-0 flex-1">
                    <Button size="small" type="text" disabled={disabled} title={summary}
                        onKeyDown={event => { if (open && event.key === "Escape") { event.stopPropagation(); close(); } }}
                        className={buttonClassName || "!h-8 !max-w-[170px] !justify-start !rounded-full !px-2.5"} style={{ color: theme.node.text }}
                        icon={<Settings2 className="size-3.5" />} aria-expanded={open} aria-label={t("settingsPanels.audio.title")} onClick={() => setOpen((current) => !current)}>
                        <span className="truncate">{summary}</span>
                    </Button>
                </span>
            </span>
            {panel}
        </>
    );
}

function AudioSettingsPortal({
    buttonRect,
    panelRef,
    placement,
    theme,
    config,
    onConfigChange,
    voiceOnNode,
    onClose,
}: {
    buttonRect: DOMRect;
    panelRef: RefObject<HTMLDivElement | null>;
    placement: CanvasAudioSettingsPopoverProps["placement"];
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    config: AiConfig;
    onConfigChange: (key: AudioSettingKey, value: string) => void;
    voiceOnNode?: boolean;
    onClose: () => void;
}) {
    const width = Math.min(356, window.innerWidth - 24);
    const gap = 8;
    const margin = 12;
    const alignRight = placement?.endsWith("Right");
    const alignCenter = placement === "top" || placement === "bottom";
    const left = alignCenter ? buttonRect.left + buttonRect.width / 2 - width / 2 : alignRight ? buttonRect.right - width : buttonRect.left;
    const roomAbove = buttonRect.top - margin - gap;
    const roomBelow = window.innerHeight - buttonRect.bottom - margin - gap;
    const topPlacement = placement?.startsWith("top") ? roomAbove >= 260 || roomAbove >= roomBelow : roomBelow < 260 && roomAbove > roomBelow;
    const style = {
        position: "fixed",
        zIndex: 1200,
        width,
        left: Math.max(margin, Math.min(window.innerWidth - width - margin, left)),
        ...(topPlacement ? { bottom: window.innerHeight - buttonRect.top + gap, maxHeight: roomAbove } : { top: buttonRect.bottom + gap, maxHeight: roomBelow }),
        background: theme.toolbar.panel,
        borderRadius: 18,
        boxShadow: "0 18px 54px rgba(28, 25, 23, 0.16)",
        padding: 18,
        overflowY: "auto",
        color: theme.node.text,
    } as const;

    return createPortal(
        <div
            ref={panelRef}
            className="canvas-image-settings-popover"
            style={style}
            onPointerDown={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
            onKeyDown={event => {
                event.stopPropagation();
                if (event.key === "Escape") onClose();
            }}
        >
            <AudioSettingsPanel config={config} voiceOnNode={voiceOnNode} onConfigChange={onConfigChange} theme={theme} className="space-y-4" />
        </div>,
        document.body,
    );
}
