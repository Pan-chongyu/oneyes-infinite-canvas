import type { CSSProperties } from "react";
import { Button, Dropdown, Tooltip, type MenuProps } from "antd";
import { BookOpen, Ellipsis, Keyboard, Languages, Puzzle, Settings2, ListVideo } from "lucide-react";
import { useVideoRecoveryStore } from '@/services/video-recovery';
import { useTranslation } from "react-i18next";

import { AnimatedThemeToggler } from "@/components/ui/animated-theme-toggler";
import { DOCS_URL } from "@/constant/env";
import { changeAppLocale, type AppLocale } from "@/i18n";
import { canvasThemes } from "@/lib/canvas-theme";
import { useConfigStore } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";

type UserStatusActionsProps = {
    showConfig?: boolean;
    variant?: "default" | "canvas";
    onOpenShortcuts?: () => void;
    onOpenPlugins?: () => void;
};

export function UserStatusActions({ showConfig = true, variant = "default", onOpenShortcuts, onOpenPlugins }: UserStatusActionsProps) {
    const videoJobs = useVideoRecoveryStore(state => state.jobs);
    const { i18n, t } = useTranslation();
    const theme = useThemeStore((state) => state.theme);
    const setTheme = useThemeStore((state) => state.setTheme);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const canvasTheme = canvasThemes[theme];
    const naturalIconClass = "inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-stone-600 transition-colors hover:bg-black/5 hover:text-stone-950 dark:text-stone-300 dark:hover:bg-white/10 dark:hover:text-white [&_svg]:size-4";
    const iconStyle: CSSProperties | undefined = variant === "canvas" ? { color: canvasTheme.node.text } : undefined;
    const locale = i18n.resolvedLanguage as AppLocale;
    const nextLocale = locale === "zh-CN" ? "en-US" : "zh-CN";
    const languageLabel = t("topNav.switchLanguage", { language: t(nextLocale === "zh-CN" ? "locale.zhCN" : "locale.enUS") });
    const openTasks = () => useVideoRecoveryStore.setState({ open: true });
    const videoTaskButton = window.oneYesDesktop?.videoTasks ? <button type="button" className={`${naturalIconClass} relative`} style={iconStyle} onClick={openTasks} aria-label="视频任务与恢复" title="视频任务与恢复">
        <ListVideo className="size-4" />
        {videoJobs.some(job => job.state !== 'saved') ? <span className="absolute right-1 top-1 size-1.5 rounded-full bg-primary" /> : null}
    </button> : null;

    if (variant === "canvas") {
        const items: MenuProps["items"] = [
            ...(showConfig ? [{ key: "config", icon: <Settings2 size={15} />, label: t("navigation.config"), onClick: () => openConfigDialog(false, "preferences") }] : []),
            ...(onOpenPlugins ? [{ key: "plugins", icon: <Puzzle size={15} />, label: t("topNav.plugins"), onClick: onOpenPlugins }] : []),
            { key: "language", icon: <Languages size={15} />, label: languageLabel, onClick: () => void changeAppLocale(nextLocale) },
            ...(onOpenShortcuts ? [{ key: "shortcuts", icon: <Keyboard size={15} />, label: t("topNav.shortcuts"), onClick: onOpenShortcuts }] : []),
            { key: "docs", icon: <BookOpen size={15} />, label: t("topNav.docs"), onClick: () => window.open(DOCS_URL, "_blank", "noopener,noreferrer") },
        ];
        const label = t("canvas.toolbar.workspaceOptions");
        return <div className="inline-flex shrink-0 items-center gap-0.5">
            {videoTaskButton}
            <Dropdown trigger={["click"]} menu={{ items }} placement="bottomRight" autoFocus>
                <Button type="text" className="canvas-titlebar-icon" icon={<Ellipsis size={17} />} title={label} aria-label={label} />
            </Dropdown>
        </div>;
    }

    return (
        <div className="inline-flex shrink-0 items-center gap-1">
            {videoTaskButton}
            {onOpenPlugins ? (
                <button type="button" className={naturalIconClass} style={iconStyle} onClick={onOpenPlugins} aria-label={t("topNav.plugins")} title={t("topNav.plugins")}>
                    <Puzzle className="size-4" />
                </button>
            ) : null}
            <a href={DOCS_URL} target="_blank" rel="noopener noreferrer" className={naturalIconClass} style={iconStyle} aria-label={t("topNav.docs")} title={t("topNav.docs")}>
                <BookOpen className="size-4" />
            </a>
            {showConfig ? (
                <button type="button" className={naturalIconClass} style={iconStyle} onClick={() => openConfigDialog(false, "preferences")} aria-label={t("navigation.config")} title={t("navigation.config")}>
                    <Settings2 className="size-4" />
                </button>
            ) : null}
            <Tooltip title={languageLabel} mouseEnterDelay={0.2}>
                <button type="button" className={`${naturalIconClass} text-[11px] font-semibold tracking-tight`} style={iconStyle} onClick={() => void changeAppLocale(nextLocale)} aria-label={languageLabel}>
                    {locale === "zh-CN" ? "中" : "EN"}
                </button>
            </Tooltip>
            <AnimatedThemeToggler theme={theme} onThemeChange={setTheme} className={naturalIconClass} style={iconStyle} aria-label={t(theme === "dark" ? "topNav.lightTheme" : "topNav.darkTheme")} title={t(theme === "dark" ? "topNav.lightTheme" : "topNav.darkTheme")} />
            {onOpenShortcuts ? (
                <button type="button" className={naturalIconClass} style={iconStyle} onClick={onOpenShortcuts} aria-label={t("topNav.shortcuts")} title={t("topNav.shortcuts")}>
                    <Keyboard className="size-4" />
                </button>
            ) : null}
        </div>
    );
}
