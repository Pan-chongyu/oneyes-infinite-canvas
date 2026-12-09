import dayjs from "dayjs";
import { modelUsageTotal } from "../../../../desktop/model-usage.mjs";
import { modelCallHttpStatus, modelCallLabel, type ModelCall, type ModelCallKind, type ModelCallState } from "@/services/model-call-stats";
import type { VideoRecoveryJob } from "@/services/video-recovery";

export { modelUsageTotal };
export type CallPeriod = "today" | "week" | "month" | "all";
export type CallFilters = { period: CallPeriod; kind: ModelCallKind | "all"; state: ModelCallState | "all"; model: string | null };

export function nativeVideoModelCall(job: VideoRecoveryJob): ModelCall | undefined {
    if (!job.modelCall || !Number.isFinite(job.modelCall.startedAt)) return;
    const state: ModelCallState = job.state === "saved" ? "success"
        : job.state === "cancelled" ? "cancelled"
        : ["failed", "expired", "not_submitted"].includes(job.state) ? "failed"
        : ["unknown", "confirmation", "missing"].includes(job.state) ? "unknown" : "pending";
    const finished = state === "success" || state === "failed" || state === "cancelled";
    return {
        id: "native-video:" + (job.diagnosticId || job.key),
        model: modelCallLabel(job.model, "video"), kind: "video", state,
        startedAt: job.modelCall.startedAt, finishedAt: finished ? job.updatedAt : undefined,
        httpStatus: modelCallHttpStatus(job.modelCall.httpStatus), usage: job.modelCall.usage,
    };
}

export function filterModelCalls(calls: ModelCall[], filters: CallFilters, now = dayjs()) {
    const days = { today: 0, week: 6, month: 29 };
    const since = filters.period === "all" ? -Infinity : now.startOf("day").subtract(days[filters.period], "day").valueOf();
    return calls.filter(call => call.startedAt >= since
        && (filters.kind === "all" || filters.kind === call.kind)
        && (filters.state === "all" || filters.state === call.state)
        && (filters.model === null || filters.model === call.model));
}

export function callDuration(call: ModelCall) {
    return call.finishedAt === undefined ? undefined : Math.max(0, call.finishedAt - call.startedAt);
}

export function summarizeModelCalls(calls: ModelCall[]) {
    let success = 0, failed = 0, pending = 0, tokenTotal = 0, tokenRecords = 0;
    const times: number[] = [];
    for (const call of calls) {
        if (call.state === "success") success++;
        if (call.state === "failed") failed++;
        if (call.state === "pending") pending++;
        const duration = callDuration(call);
        if (duration !== undefined && (call.state === "success" || call.state === "failed")) times.push(duration);
        const tokens = modelUsageTotal(call.usage);
        if (tokens !== undefined) { tokenTotal += tokens; tokenRecords++; }
    }
    times.sort((a, b) => a - b);
    return {
        count: calls.length, success, failed, pending,
        rate: success + failed ? success / (success + failed) : undefined,
        average: times.length ? times.reduce((sum, time) => sum + time, 0) / times.length : undefined,
        p95: times[Math.ceil(times.length * 0.95) - 1],
        tokens: tokenRecords ? tokenTotal : undefined, tokenRecords,
    };
}

export function groupModelCalls(calls: ModelCall[], by: "model" | "day") {
    const groups = new Map<string, ModelCall[]>();
    for (const call of calls) {
        const key = by === "day" ? dayjs(call.startedAt).format("YYYY-MM-DD") : call.model;
        const group = groups.get(key);
        if (group) group.push(call);
        else groups.set(key, [call]);
    }
    return [...groups].map(([group, items]) => ({ group, ...summarizeModelCalls(items) }))
        .sort((a, b) => by === "day" ? b.group.localeCompare(a.group) : b.count - a.count || a.group.localeCompare(b.group));
}

export function modelCallsCsv(rows: ReadonlyArray<ReadonlyArray<string | number | undefined>>) {
    const cell = (value: string | number | undefined) => {
        const text = String(value ?? "");
        // Spreadsheet programs may evaluate model names beginning with these characters.
        const safe = typeof value === "string" && /^[\s\uFEFF]*[=+\-@]/u.test(text) ? "'" + text : text;
        return '"' + safe.replaceAll('"', '""') + '"';
    };
    return "\uFEFF" + rows.map(row => row.map(cell).join(",")).join("\r\n");
}
