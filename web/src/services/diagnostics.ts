import { normalize } from "../../../desktop/diagnostic-format.mjs";

export type Diagnosis = {
    operation?: string; phase?: string; reason?: string; transport?: string;
    attempt?: number; duration_ms?: number; retryable?: boolean; exit_code?: number;
};

export function reportError(component: string, stage: string, error: unknown, operation?: string, diagnosis?: Diagnosis) {
    if (typeof window === 'undefined' || !window.oneYesDesktop?.diagnostics) return;
    try {
        const safe = normalize({ component, stage, error, operation, diagnosis });
        if (safe.reason !== 'cancelled') void window.oneYesDesktop.diagnostics.report(safe).catch(() => {});
    } catch { /* Reporting never interrupts the user's operation. */ }
}
export function initializeDiagnostics() {
    if (!window.oneYesDesktop?.diagnostics) return;
    window.addEventListener('error', event => reportError('app', 'renderer', event.error || { message: event.message }));
    window.addEventListener('unhandledrejection', event => reportError('app', 'renderer', event.reason));
}
export function reportRecovery(component: string, stage: string, operation: string) {
    try { void window.oneYesDesktop?.diagnostics?.recover({ component, stage, operation }).catch(() => {}); }
    catch { /* Older desktop bridges may not expose recovery receipts. */ }
}
