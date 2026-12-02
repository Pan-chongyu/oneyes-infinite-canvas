const revisions = new Map<string, number>();
const listeners = new Set<() => void>();
export function markMediaChanged(key: string) {
    revisions.set(key, (revisions.get(key) || 0) + 1);
    for (const notify of listeners) notify();
}
export function subscribeMediaChanges(notify: () => void) {
    listeners.add(notify);
    return () => { listeners.delete(notify); };
}
export const mediaRevision = (key: string | undefined) => key ? revisions.get(key) || 0 : 0;
