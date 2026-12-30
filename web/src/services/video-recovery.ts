import { create } from 'zustand';
import { resolveModelChannel, resolveModelRequestConfig, type AiConfig } from '@/stores/use-config-store';
import type { UploadedFile } from './file-storage';
import { CanvasNodeType, type CanvasNodeData } from '@/types/canvas';
import { flushCanvasStorage, readSavedCanvasProjects, useCanvasStore, type CanvasProject } from '@/stores/canvas/use-canvas-store';
import { videoErrorText } from '@/lib/video-display-text';
import { safeVideoDiagnostics } from '../../../desktop/video-diagnostics.mjs';
import type { ModelCall } from './model-call-stats';
import { getVideoModelInfo } from '@/lib/video-model-info';

export type VideoRecoveryJob = {
    key: string; diagnosticId?: string; diagnostics?: ReturnType<typeof safeVideoDiagnostics>; taskId?: string; provider: 'openai' | 'gemini'; model: string; site: string; channelId: string; accountId?: number;
    parameters: Record<string, string>; target?: { projectId: string; nodeId: string }; createdAt: number; updatedAt?: number;
    state: string; reason?: string; errorCode?: string; serverStatus?: string; legacy?: boolean; result?: UploadedFile & { sha256: string };
    canvasAttachment?: string; localFileIssue?: 'missing' | 'damaged' | 'unreadable';
    modelCall?: Pick<ModelCall, 'startedAt' | 'httpStatus' | 'usage'>;
    confirmedGenerationFailure?: boolean;
};
export const useVideoRecoveryStore = create<{ jobs: VideoRecoveryJob[]; confirmedAttachments: Record<string, string>; error?: string; open: boolean }>(() => ({ jobs: [], confirmedAttachments: {}, open: false }));
export async function refreshVideoRecovery() {
    const api = window.oneYesDesktop?.videoTasks;
    if (api) useVideoRecoveryStore.setState({ jobs: await api.call('list'), error: undefined });
}
export function videoRecoveryInput(config: AiConfig, prompt: string, target?: VideoRecoveryJob['target']) {
    const id = config.model.includes('::') ? config.model.split('::')[0] : undefined;
    if (id && !config.channels.some(channel => channel.id === id)) throw Error('原视频渠道已删除，请恢复原站点和 API Key 后继续取回；不会使用其他渠道');
    const channel = resolveModelChannel(config, config.model), request = resolveModelRequestConfig(config, config.model);
    const sourceDuration = getVideoModelInfo(config)?.parameters?.duration_follows_input;
    return { site: request.baseUrl, apiKey: request.apiKey, channelId: channel.id, accountId: channel.oneYes?.accountId,
        model: config.model, provider: request.apiFormat === 'gemini' ? 'gemini' as const : 'openai' as const,
        parameters: Object.fromEntries(['size', 'vquality', 'videoSeconds', 'videoMode', 'videoGenerateAudio', 'videoWatermark',
            'videoOutputFormat', 'videoReferenceTask', 'videoFrameRole'].map(key => [key, config[key as keyof AiConfig]]).concat([['prompt', prompt],
                ...(sourceDuration ? [['videoSeconds', ''], ['size', '']] : [])])), target };
}
export async function adoptVideoTask(config: AiConfig, task: { id: string; provider: string; model: string }, target?: VideoRecoveryJob['target']) {
    const api = window.oneYesDesktop?.videoTasks;
    if (!api || task.provider === 'plugin') return;
    const key = await api.call('adopt', { ...videoRecoveryInput({ ...config, model: task.model }, '', target), provider: task.provider, taskId: task.id });
    await refreshVideoRecovery(); return key;
}
const localVideoKey = (job: VideoRecoveryJob) => 'video-job:' + job.key;
const localVideoSource = (job: VideoRecoveryJob) => 'oneyes-canvas://app/video-tasks/' + job.key + '/content';

export function savedVideoSource(job: VideoRecoveryJob) {
    if (job.state !== 'saved' || !/^[a-f0-9-]{36}$/i.test(job.key)) return;
    if (job.result?.url === localVideoSource(job) && job.result.storageKey === localVideoKey(job)) return job.result.url;
}

function holdsOriginalVideo(node: CanvasNodeData, job: VideoRecoveryJob) {
    return node.metadata?.storageKey === localVideoKey(job) || node.metadata?.content === localVideoSource(job);
}

export function matchesVideoTarget(job: VideoRecoveryJob, node: CanvasNodeData, projectId: string) {
    const metadata = node.metadata;
    return job.target?.projectId === projectId && job.target.nodeId === node.id && node.type === CanvasNodeType.Video &&
        (!metadata?.videoJobKey || metadata.videoJobKey === job.key) && (!metadata?.videoTaskId || metadata.videoTaskId === job.taskId) &&
        (!(metadata?.content || metadata?.storageKey) || holdsOriginalVideo(node, job));
}

function matchesSavedResult(job: VideoRecoveryJob, node: CanvasNodeData, projectId: string) {
    const metadata = node.metadata, result = job.result;
    return Boolean(savedVideoSource(job) && result && metadata && matchesVideoTarget(job, node, projectId) &&
        job.taskId && /^[a-f0-9]{64}$/.test(result.sha256) && metadata.videoJobKey === job.key && metadata.videoTaskId === job.taskId &&
        metadata.status === 'success' && metadata.storageKey === result.storageKey && metadata.content === result.url && metadata.videoSavedSha256 === result.sha256);
}

export function isVideoSavedToCanvas(job: VideoRecoveryJob, node: CanvasNodeData, projectId: string) {
    return Boolean(job.canvasAttachment && job.canvasAttachment === job.result?.sha256 && matchesSavedResult(job, node, projectId));
}

const confirming = new Set<string>();
export const videoCanvasSaveError = '视频已取回，画布保存尚未完成。请在视频任务中重试关联。';

export async function confirmVideoCanvasAttachments(jobs: VideoRecoveryJob[]) {
    const api = window.oneYesDesktop?.videoTasks;
    if (!api) return;
    const matchingNode = (job: VideoRecoveryJob, projects: CanvasProject[]) => {
        const project = projects.find(project => project.id === job.target?.projectId);
        const node = project?.nodes.find(node => node.id === job.target?.nodeId);
        return project && node && matchesSavedResult(job, node, project.id);
    };
    const { confirmedAttachments } = useVideoRecoveryStore.getState();
    const { projects } = useCanvasStore.getState();
    const candidates = jobs.filter(job => job.result && (job.canvasAttachment !== job.result.sha256 || confirmedAttachments[job.key] !== job.result.sha256) &&
        !confirming.has(job.key + ':' + job.result.sha256) && matchingNode(job, projects));
    if (!candidates.length) return;
    const keys = candidates.map(job => job.key + ':' + job.result!.sha256);
    keys.forEach(key => confirming.add(key));
    try {
        let persisted = await readSavedCanvasProjects();
        if (candidates.some(job => !matchingNode(job, persisted))) {
            await flushCanvasStorage();
            persisted = await readSavedCanvasProjects();
        }
        const confirmations = await Promise.allSettled(candidates.map(async candidate => {
            const job = useVideoRecoveryStore.getState().jobs.find(item => item.key === candidate.key);
            if (!job?.target || !job.taskId || !job.result || job.result.sha256 !== candidate.result!.sha256 ||
                !matchingNode(job, useCanvasStore.getState().projects)) return;
            if (!matchingNode(job, persisted)) throw Error(videoCanvasSaveError);
            const sha256 = job.result.sha256;
            // Revalidate the persisted association once per launch before resuming a pending save receipt.
            const confirmed = await api.call('attachResult', { key: job.key, taskId: job.taskId, ...job.target, sha256 });
            if (confirmed) useVideoRecoveryStore.setState(state => ({
                confirmedAttachments: { ...state.confirmedAttachments, [job.key]: sha256 },
            }));
        }));
        if (confirmations.some(item => item.status === 'rejected')) throw Error(videoCanvasSaveError);
    } finally {
        keys.forEach(key => confirming.delete(key));
    }
}

const localRecoveryPhases = new Set(['pending', 'querying', 'downloading', 'saving']);
const videoLocalRecoveryText = videoErrorText({ code: 'local_video_recovering' });
export function isRetrievingLocalVideo(job: VideoRecoveryJob) {
    return Boolean(job.localFileIssue && localRecoveryPhases.has(job.state));
}

export function applyVideoRecovery(node: CanvasNodeData, job: VideoRecoveryJob): CanvasNodeData {
    const current = node.metadata;
    if (node.type !== CanvasNodeType.Video || current?.videoJobKey && current.videoJobKey !== job.key ||
        current?.videoTaskId && current.videoTaskId !== job.taskId) return node;
    const owned = holdsOriginalVideo(node, job);
    if ((current?.content || current?.storageKey) && !owned && (!job.result || current.storageKey !== job.result.storageKey)) return node;

    const reason = job.reason ? videoErrorText(job.reason, { state: job.state }) : undefined;
    const metadata = { ...current, videoJobKey: job.key, videoTaskId: job.taskId, videoTaskProvider: job.provider,
        model: job.model, videoDiagnosticId: job.diagnosticId, videoDiagnostics: safeVideoDiagnostics(job.diagnostics),
        videoRecoveryState: job.state, videoErrorCode: job.errorCode, videoServerStatus: job.serverStatus,
        errorDetails: reason, loadingMessage: isRetrievingLocalVideo(job) ? videoLocalRecoveryText : reason };
    if (job.state === 'saved' && job.result) {
        const { url, storageKey, sha256, width, height, bytes, mimeType, durationMs } = job.result;
        if (current?.status === 'success' && current.content === url && current.storageKey === storageKey &&
            current.videoSavedSha256 === sha256 && current.videoJobKey === job.key && current.videoTaskId === job.taskId) return node;
        return { ...node, metadata: { ...metadata, status: 'success', content: url, storageKey, videoSavedSha256: sha256,
            naturalWidth: width, naturalHeight: height, bytes, mimeType, durationMs } };
    }
    const invalidFile = owned && Boolean(job.localFileIssue);
    if (current?.content && !invalidFile) return node;
    const error = ['failed', 'cancelled', 'expired', 'missing', 'unknown', 'not_submitted', 'confirmation', 'credentials', 'save_error', 'download_error'].includes(job.state);
    if (!invalidFile && current?.videoRecoveryState === job.state && current.errorDetails === reason &&
        current.videoJobKey === job.key && current.videoTaskId === job.taskId && current.loadingMessage === metadata.loadingMessage &&
        current.videoErrorCode === job.errorCode && current.videoServerStatus === job.serverStatus &&
        current.videoDiagnosticId === job.diagnosticId && JSON.stringify(current.videoDiagnostics || {}) === JSON.stringify(metadata.videoDiagnostics)) return node;
    return { ...node, metadata: { ...metadata, status: error ? 'error' : 'loading',
        ...(invalidFile && { content: '', storageKey: undefined, videoSavedSha256: undefined }) } };
}
