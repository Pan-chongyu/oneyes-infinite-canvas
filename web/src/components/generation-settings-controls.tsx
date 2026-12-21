import { useState, type ReactNode } from "react";
import { Minus, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { CanvasTheme } from "@/lib/canvas-theme";
import { getGenerationCount } from "@/lib/generation-count";

type QuantityProps = {
    label: string;
    value: number;
    max?: number;
    theme: CanvasTheme;
    onChange: (value: number) => void;
};

/** Keep a blank edit local. A partially entered count must never reach the generation queue. */
export function GenerationQuantity({ label, value, max, theme, onChange }: QuantityProps) {
    const { t } = useTranslation();
    const [draft, setDraft] = useState<string>();
    const n = Number(draft);
    const count = !draft || !Number.isFinite(n) ? value : max !== undefined
        ? getGenerationCount(n, max)
        : Number.isSafeInteger(n) && n > 0 ? n : value;
    const commit = (next: number) => {
        setDraft(undefined);
        if (next !== value) onChange(next);
    };
    const stepButton = (delta: -1 | 1) => {
        const Icon = delta === 1 ? Plus : Minus;
        return (
            <button type="button" className="grid size-8 shrink-0 cursor-pointer place-items-center hover:bg-black/5 disabled:cursor-default disabled:opacity-30 dark:hover:bg-white/10"
                aria-label={t(delta === 1 ? "settingsPanels.common.increase" : "settingsPanels.common.decrease", { label })}
                disabled={delta === 1 ? count >= (max ?? Number.MAX_SAFE_INTEGER) : count <= 1}
                onMouseDown={event => event.preventDefault()}
                onClick={() => commit(count + delta)}>
                <Icon className="size-3.5" />
            </button>
        );
    };
    return (
        <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium">{label}</span>
            <div className="inline-flex items-center overflow-hidden rounded-lg border focus-within:ring-1"
                style={{ borderColor: theme.node.stroke, color: theme.node.text }}>
                {stepButton(-1)}
                <input data-generation-quantity aria-label={label} type="number" min={1} max={max} step={1} inputMode="numeric"
                    className="w-14 bg-transparent text-center text-sm! font-medium tabular-nums outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                    value={draft ?? value}
                    onChange={event => setDraft(event.currentTarget.value)}
                    onBlur={() => commit(count)}
                    onKeyDown={event => {
                        if (event.nativeEvent.isComposing) return;
                        if (event.key === "Enter") {
                            event.preventDefault();
                            event.currentTarget.blur();
                        } else if (event.key === "Escape") {
                            setDraft(undefined);
                        }
                    }}
                />
                {stepButton(1)}
            </div>
        </div>
    );
}

export function SettingOption({ selected, theme, onClick, children, label, className, emphasize }: {
    selected: boolean; theme: CanvasTheme; onClick: () => void; children: ReactNode; label?: string; className: string; emphasize?: boolean;
}) {
    return (
        <button type="button" aria-pressed={selected} aria-label={label}
            className={`min-w-0 cursor-pointer rounded-lg border transition-colors hover:bg-black/5 motion-reduce:transition-none dark:hover:bg-white/10 ${className}`}
            style={{ borderColor: selected ? theme.node.activeStroke : theme.node.stroke,
                backgroundColor: selected ? emphasize ? theme.node.activeStroke : theme.toolbar.activeBg : undefined,
                color: selected && emphasize ? theme.node.panel : theme.node.text }}
            onClick={onClick}>{children}</button>
    );
}
