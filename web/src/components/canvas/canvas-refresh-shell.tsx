import { useTranslation } from "react-i18next";

export function CanvasRefreshShell() {
    const { t } = useTranslation();
    return (
        <main className="relative grid h-full min-h-0 place-items-center overflow-hidden bg-background text-foreground" aria-busy="true">
            <div
                className="absolute inset-0 opacity-60"
                style={{
                    backgroundImage: "radial-gradient(circle, var(--border) 1px, transparent 1px)",
                    backgroundSize: "28px 28px",
                }}
            />

            <span className="relative inline-flex items-center gap-2 bg-background px-2 py-1 text-xs text-muted-foreground" role="status">
                <span className="size-3 rounded-full border border-current border-r-transparent motion-safe:animate-spin" aria-hidden />
                {t("canvas.loading")}
            </span>
        </main>
    );
}
