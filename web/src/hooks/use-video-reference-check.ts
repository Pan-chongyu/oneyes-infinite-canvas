import { useEffect, useState, useSyncExternalStore } from 'react';
import { subscribeMediaChanges, mediaRevision } from '@/services/media-revisions';
import { inspectVideoReferences, materialSnapshot, materialVersions, type VideoMaterialCheck, type VideoReferenceSet } from '@/services/api/video-reference-check';
import { useVideoCatalogStore } from '@/stores/use-video-catalog-store';
import { useModelCatalogStore } from '@/stores/use-model-catalog-store';
import { videoErrorMessages } from '@/lib/video-display-text';
import { isVideoMaterialCode, type VideoMaterialFeedback } from '../../../desktop/video-diagnostics.mjs';
import type { AiConfig } from '@/stores/use-config-store';

const empty: VideoMaterialCheck = { checks: [], pending: false };
export function useVideoReferenceCheck(config: AiConfig, references: VideoReferenceSet | undefined, feedback?: VideoMaterialFeedback) {
    useVideoCatalogStore(state => state.catalog);
    useModelCatalogStore(state => state.discoveryVersion);
    const versions = useSyncExternalStore(subscribeMediaChanges, () =>
        [...references?.referenceImages || [], ...references?.referenceVideos || [], ...references?.referenceAudios || []].map(item => mediaRevision(item.storageKey)).join(','));
    const [revision, setRevision] = useState(0);
    const snapshot = references && materialSnapshot(config, references, revision);
    const key = snapshot?.materials.length ? snapshot.key : undefined;
    const matchingFeedback = feedback?.model === (config.model || config.videoModel) && Array.isArray(feedback.bindings) &&
        isVideoMaterialCode(feedback.diagnostic?.errorCode) ? feedback : undefined;
    const [result, setResult] = useState<{
        key: string; versions: string; source?: VideoMaterialFeedback; check: VideoMaterialCheck; feedback?: VideoMaterialFeedback;
    }>();
    useEffect(() => {
        if (!snapshot || !key) { setResult(undefined); return; }
        const controller = new AbortController();
        void inspectVideoReferences(snapshot, controller.signal).then(async value => {
            const bad = matchingFeedback?.bindings || [];
            const candidates = Array.isArray(matchingFeedback?.candidates) ? matchingFeedback.candidates : [];
            const fingerprints = bad.length || candidates.length ? await materialVersions(value.checks) : [];
            if (controller.signal.aborted) return;
            const checks = value.checks.map(({ material, issues, meta }, index) => {
                const identified = bad.filter(item => item.id === material.source.id && item.kind === material.kind && item.version === fingerprints[index]);
                return { material, meta, issues: [...issues, ...identified.map(item => ({ text: videoErrorMessages[item.code as keyof typeof videoErrorMessages] || videoErrorMessages.unknown, fromSubmit: true }))] };
            });
            const attached = checks.some(item => item.issues.some(issue => issue.fromSubmit));
            const live = candidates.filter(item => checks.some(({ material }, i) => item.kind === material.kind &&
                item.id === material.source.id && item.version === fingerprints[i]));
            const shown = bad.length ? attached ? matchingFeedback : undefined
                : candidates.length ? live.length && matchingFeedback ? { ...matchingFeedback, candidates: live } : undefined
                : matchingFeedback;
            setResult({ key, versions, source: matchingFeedback, check: { ...value, checks }, feedback: shown });
        }).catch(() => {
            if (!controller.signal.aborted) setResult({ key, versions, source: matchingFeedback, check: { pending: false, checks: snapshot.materials.map(material => ({
                material, issues: [{ text: '无法完成素材校验，请重新检查原件。' }],
            })) } });
        });
        return () => controller.abort();
        // key includes each source, the model rules, and the current local revision.
    }, [key, versions, matchingFeedback]);
    const ready = result?.key === key && result?.source === matchingFeedback && result?.versions === versions ? result : undefined;
    const current = !key ? empty : ready?.check ?? {
        pending: true, checks: (snapshot?.materials || []).map(material => ({ material, issues: [] })),
    };
    // A rejection without attachments (e.g. a required input) can still help.
    // Never carry a previous submission's candidates over to an empty form.
    const unbound = !matchingFeedback?.bindings.length && !matchingFeedback?.candidates?.length;
    return { ...current, feedback: key ? ready?.feedback : references && unbound ? matchingFeedback : undefined,
        retry: () => setRevision(value => value + 1) };
}
