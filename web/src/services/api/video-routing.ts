import type { AiConfig } from "@/stores/use-config-store";
import { resolveModelChannel, useConfigStore } from "@/stores/use-config-store";
import { useVideoRecoveryStore } from "@/services/video-recovery";
import { eligibleVideoChoices, readVideoRoute, routeIdentity, useVideoRoutes, videoRouteKey, type VideoRoute, type VideoRouteInput } from "@/lib/video-routing";
import { isDefinitiveVideoFailure } from "./video";
import { VideoReferenceCheckError } from "./video-reference-check";

// Count live generations, not catalogue requests or past failures. Concurrent clicks in different
// nodes reserve their first model synchronously; pending or restored tasks never start a new chain.
type Reservation = { key?: string };
const active = new Map<string, Set<Reservation>>();
const lastFirst = new WeakMap<VideoRoute, string>();

function localLoad(config: AiConfig, anchor: string) {
    // Count restored and other-window jobs without counting the current renderer's own
    // synchronous reservations twice. Never poll, adopt or restart any historical job.
    const channel = resolveModelChannel(config, anchor);
    const jobs = new Map<string, Set<string>>();
    for (const job of useVideoRecoveryStore.getState().jobs) {
        if (!["prepared", "submitting", "pending", "querying"].includes(job.state) || job.channelId !== channel.id ||
            job.accountId !== channel.oneYes?.accountId || job.site.replace(/\/+$/, "") !== channel.baseUrl.replace(/\/+$/, "")) continue;
        const id = routeIdentity(config, job.model);
        if (!id) continue;
        if (!jobs.has(id)) jobs.set(id, new Set());
        jobs.get(id)!.add(job.key);
    }
    return (value: string) => {
        const id = routeIdentity(config, value);
        if (!id) return 0;
        const recorded = jobs.get(id);
        let count = recorded?.size || 0;
        for (const reservation of active.get(id) || []) {
            if (!reservation.key || !recorded?.has(reservation.key)) count++;
        }
        return count;
    };
}

export type VideoAttempt = {
    config: AiConfig;
    number: number;
    routed: boolean;
    label?: string;
    singleAttempt: boolean;
    canSwitch: boolean;
    assertCurrent?: () => void;
    onPrepared: (key: string) => void;
};

type Options = {
    signal?: AbortSignal;
    assertCurrent?: () => void;
    singleModel?: boolean;
};

export async function runVideoModels<T>(config: AiConfig, input: VideoRouteInput, run: (attempt: VideoAttempt) => Promise<T>, options: Options = {}): Promise<T> {
    const { signal, assertCurrent } = options;
    signal?.throwIfAborted();
    const anchor = config.model || config.videoModel;
    const key = !options.singleModel && videoRouteKey(config, anchor);
    if (key && useVideoRoutes.getState()[key] === undefined) {
        // A quick click during local preference hydration must use the same plan the picker shows.
        await readVideoRoute(key).catch(() => undefined);
        signal?.throwIfAborted();
    }
    const policy = key && useVideoRoutes.getState()[key];
    const choices = policy ? eligibleVideoChoices(config, anchor, policy, input) : [];
    if (key && policy && policy.mode === "balanced" && choices.length > 1) {
        const load = localLoad(config, anchor);
        const offset = choices.findIndex(option => option.value === lastFirst.get(policy)) + 1;
        const cycle = [...choices.slice(offset), ...choices.slice(0, offset)];
        const first = cycle.reduce((best, option) => load(option.value) < load(best.value) ? option : best);
        // Only the first dispatch rotates. Subsequent models follow the user's priority order.
        choices.splice(choices.indexOf(first), 1);
        choices.unshift(first);
        lastFirst.set(policy, first.value);
    }

    const routed = Boolean(policy && choices.length > 1);
    const order = !routed ? [{ value: anchor, name: undefined }] : policy && policy.failover ? choices : choices.slice(0, 1);
    const identities = new Map(order.map(option => [option.value, routeIdentity(config, option.value)]));
    const tried = new Set<string>();
    let previous: unknown;
    let number = 0;
    for (const option of order) {
        signal?.throwIfAborted();
        const model = option.value;
        const identity = identities.get(model);
        if (identity && tried.has(identity)) continue;
        const authorized = () => {
            if (!key || !policy || useVideoRoutes.getState()[key] !== policy) return false;
            const live = { ...config, channels: useConfigStore.getState().config.channels };
            return videoRouteKey(live, anchor) === key && !!identity && routeIdentity(live, model) === identity &&
                eligibleVideoChoices(live, anchor, policy, input).some(item => item.value === model);
        };
        if (routed && !authorized()) {
            if (number) continue;
            throw new VideoReferenceCheckError();
        }
        const guard = routed ? () => {
            signal?.throwIfAborted();
            assertCurrent?.();
            if (!authorized()) throw new VideoReferenceCheckError();
        } : assertCurrent;
        const reservation: Reservation = {};
        number++;
        const attempt: VideoAttempt = {
            onPrepared: key => { reservation.key = key; },
            config: model === anchor ? config : { ...config, model, videoModel: model },
            number, label: option.name, routed, singleAttempt: Boolean(policy),
            canSwitch: number < order.length, assertCurrent: guard,
        };
        if (identity) {
            tried.add(identity);
            if (!active.has(identity)) active.set(identity, new Set());
            active.get(identity)!.add(reservation);
        }
        try {
            if (routed) guard?.();
            return await run(attempt);
        } catch (error) {
            if (!attempt.canSwitch || signal?.aborted || !isDefinitiveVideoFailure(error)) throw error;
            previous = error;
        } finally {
            if (identity) {
                const reservations = active.get(identity);
                reservations?.delete(reservation);
                if (!reservations?.size) active.delete(identity);
            }
        }
    }
    throw previous;
}
