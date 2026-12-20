import { useEffect, useMemo, useRef, useState } from 'react';
import { App, Button, Modal, theme } from 'antd';
import { ArrowUpRight, ChevronRight, CircleAlert, Copy, Download, Film, ListVideo, Play, RefreshCw, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { saveAs } from 'file-saver';
import { adoptVideoTask, applyVideoRecovery, confirmVideoCanvasAttachments, isVideoSavedToCanvas, matchesVideoTarget, refreshVideoRecovery, savedVideoSource, useVideoRecoveryStore, videoCanvasSaveError, type VideoRecoveryJob } from '@/services/video-recovery';
import { modelOptionName, useConfigStore } from '@/stores/use-config-store';
import { flushCanvasStorage, useCanvasStore } from '@/stores/canvas/use-canvas-store';
import { buildGenerationConfig } from '@/lib/canvas/canvas-generation-helpers';
import { splitModelInformation } from '@/lib/model-information';
import { videoDisplayText, videoErrorText } from '@/lib/video-display-text';
import { videoExtension } from '@/lib/video-source-link';
import { useCopyText } from '@/hooks/use-copy-text';
import { videoTaskStatus, videoTaskIssue, type TaskFilter } from './video-task-status';
import { isVideoMaterialCode } from '../../../../desktop/video-diagnostics.mjs';

const filters = [
    { value: 'all', label: '全部' },
    { value: 'active', label: '进行中' },
    { value: 'attention', label: '待处理' },
    { value: 'saved', label: '已保存' },
] as const;
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function taskName(job: VideoRecoveryJob) {
    return videoDisplayText(splitModelInformation(modelOptionName(job.model)).name).replace(/https?:\/\/\S+/gi, '').trim() || '视频任务';
}

export function VideoRecovery() {
    const api = window.oneYesDesktop?.videoTasks;
    const navigate = useNavigate(), { pathname } = useLocation();
    const { token } = theme.useToken();
    const { jobs, open } = useVideoRecoveryStore();
    const projects = useCanvasStore(state => state.projects), hydrated = useCanvasStore(state => state.hydrated);
    const config = useConfigStore(state => state.config);
    useEffect(() => {
        if (!api) return;
        const stop = api.subscribe(jobs => useVideoRecoveryStore.setState({ jobs, error: undefined }));
        void refreshVideoRecovery().catch(() => useVideoRecoveryStore.setState({ error: '暂时无法读取本机视频任务。' }));
        return stop;
    }, [api]);
    useEffect(() => {
        if (!api || !hydrated) return;
        let active = true;
        void (async () => {
            for (const project of projects) for (const node of project.nodes) {
                if (!active) return;
                if (!node.metadata?.videoTaskId || node.metadata.content || node.metadata.videoJobKey) continue;
                const model = node.metadata.model;
                if (!model) continue; // A missing model is never silently substituted.
                const key = await adoptVideoTask(buildGenerationConfig(config, node, 'video'), { id: node.metadata.videoTaskId, model, provider: node.metadata.videoTaskProvider || 'openai' }, { projectId: project.id, nodeId: node.id });
                if (!active || !key) continue;
                const current = useCanvasStore.getState().projects.find(item => item.id === project.id);
                if (current) useCanvasStore.getState().updateProject(project.id, { nodes: current.nodes.map(item => item.id === node.id ? { ...item, metadata: { ...item.metadata, videoJobKey: key } } : item) });
            }
        })().catch(() => useVideoRecoveryStore.setState({ error: '暂时无法关联历史视频任务，原记录已保留。' }));
        return () => { active = false; };
    }, [api, config, hydrated, projects]);
    useEffect(() => {
        if (!hydrated) return;
        let changed = false;
        const latestFirst = [...jobs].reverse();
        for (const project of useCanvasStore.getState().projects) {
            if (pathname === '/canvas/' + project.id) continue; // The open canvas updates its own live nodes.
            const nodes = project.nodes.map(node => {
                const job = latestFirst.find(job => matchesVideoTarget(job, node, project.id));
                return job ? applyVideoRecovery(node, job) : node;
            });
            if (nodes.some((node, index) => node !== project.nodes[index])) { useCanvasStore.getState().updateProject(project.id, { nodes }); changed = true; }
        }
        if (changed) void flushCanvasStorage().catch(() => useVideoRecoveryStore.setState({ error: videoCanvasSaveError }));
    }, [jobs, hydrated, pathname, projects]);
    useEffect(() => {
        if (!api || !hydrated) return;
        void confirmVideoCanvasAttachments(jobs).catch(() => useVideoRecoveryStore.setState({ error: videoCanvasSaveError }));
    }, [api, hydrated, jobs, projects]);

    if (!api) return null;
    const close = () => useVideoRecoveryStore.setState({ open: false });
    return (
        <Modal
            open={open}
            centered
            destroyOnHidden
            onCancel={close}
            width={728}
            footer={null}
            classNames={{ header: 'px-4! py-3.5! sm:px-5!' }}
            styles={{
                container: {
                    display: 'flex', flexDirection: 'column', padding: 0, overflow: 'hidden',
                    height: jobs.length ? 'min(620px, calc(100dvh - 32px))' : undefined,
                    maxHeight: 'calc(100dvh - 32px)', borderRadius: 16,
                    border: `1px solid ${token.colorBorderSecondary}`,
                },
                header: { flex: 'none', margin: 0 },
                body: { display: 'flex', flexDirection: 'column', flex: '1 1 0', minHeight: 0 },
                close: { color: 'var(--muted-foreground)' },
            }}
            title={<span className="flex min-h-8 items-center gap-2.5 pe-8 text-lg font-semibold tracking-tight">
                <ListVideo size={21} aria-hidden /> 视频任务
            </span>}
        >
            <VideoTaskList onReturn={projectId => { close(); navigate('/canvas/' + projectId); }} />
        </Modal>
    );
}

function VideoTaskList({ onReturn }: { onReturn: (projectId: string) => void }) {
    const { token } = theme.useToken();
    const { jobs, error, confirmedAttachments } = useVideoRecoveryStore();
    const projects = useCanvasStore(state => state.projects);
    const hydrated = useCanvasStore(state => state.hydrated);
    const [filter, setFilter] = useState<TaskFilter>('all');
    const [preview, setPreview] = useState<{ source: string; name: string }>();
    const scroll = useRef<HTMLDivElement>(null);
    const groups = useMemo(() => {
        const all = [...jobs].reverse().map(job => {
            const project = projects.find(item => item.id === job.target?.projectId);
            const node = project?.nodes.find(item => item.id === job.target?.nodeId);
            const hasTarget = Boolean(node && matchesVideoTarget(job, node, project!.id));
            const attached = Boolean(node && confirmedAttachments[job.key] === job.result?.sha256 && isVideoSavedToCanvas(job, node, project!.id));
            const status = videoTaskStatus(job, attached, hasTarget || Boolean(job.target && !hydrated));
            const source = job.target ? hydrated && !node ? '原画布或节点已删除' : node && job.state === 'saved' && !hasTarget ? '原节点已更换素材' : undefined : '独立生成任务';
            return { job, status, source, projectId: node && project?.id, canAttach: hasTarget && Boolean(savedVideoSource(job)) && !attached };
        });
        const groups: Record<TaskFilter, typeof all> = { all, active: [], attention: [], saved: [] };
        for (const row of all) groups[row.status.group].push(row);
        return groups;
    }, [jobs, projects, confirmedAttachments, hydrated]);
    const changeFilter = (value: TaskFilter) => {
        setFilter(value);
        if (scroll.current) scroll.current.scrollTop = 0;
    };

    return (
        <>
            {jobs.length > 0 && <div role="group" aria-label="按状态筛选视频任务" className="mx-3 mb-2 grid shrink-0 grid-cols-4 gap-0.5 rounded-xl border bg-muted/30 p-1 sm:mx-5">
                {filters.map(({ label, value }) => <button key={value} type="button" aria-pressed={filter === value}
                    onClick={() => changeFilter(value)}
                    className="flex min-h-9 min-w-0 cursor-pointer flex-wrap items-center justify-center gap-x-1.5 rounded-lg border border-transparent px-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 aria-pressed:border-border aria-pressed:bg-accent aria-pressed:font-semibold aria-pressed:text-foreground sm:text-sm">
                    {label}<span className="rounded-md px-1.5 text-xs leading-5 tabular-nums" style={value === 'attention' && groups.attention.length
                        ? { color: token.colorWarningText, background: token.colorWarningBg } : { background: token.colorFillTertiary }}>
                        {groups[value].length}
                    </span>
                </button>)}
            </div>}
            <div ref={scroll} aria-label="视频任务列表" role="region" tabIndex={0}
                className="min-h-0 flex-auto overflow-y-auto overscroll-contain [scrollbar-gutter:stable] [scrollbar-width:thin] focus-visible:outline-2 focus-visible:-outline-offset-2">
                {error && <div role="alert" className="mx-4 my-3 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive sm:mx-5">{error === videoCanvasSaveError ? error : videoErrorText(error)}</div>}
                {groups[filter].length > 0 ? <ul className="m-0! grid list-none gap-2 px-3 py-2 sm:px-5">
                    {groups[filter].map(({ job, status, source, projectId, canAttach }) =>
                        <VideoTaskRow key={job.key} job={job} status={status} source={source} canAttach={canAttach}
                            onPreview={setPreview} onReturn={projectId ? () => onReturn(projectId) : undefined} />)}
                </ul> : <div className="flex min-h-44 flex-col items-center justify-center gap-2 px-4 py-7 text-center">
                    <Film size={28} className="text-muted-foreground" aria-hidden />
                    <span className="text-sm font-medium">{jobs.length ? '此状态暂无任务' : '暂无视频任务'}</span>
                    {jobs.length > 0 && <Button type="text" size="small" onClick={() => changeFilter('all')}>查看全部</Button>}
                </div>}
            </div>
            <div className="flex shrink-0 items-start gap-2 border-t bg-muted/25 px-4 py-2.5 text-xs leading-5 text-muted-foreground sm:px-5">
                <ShieldCheck className="mt-0.5 shrink-0" size={15} aria-hidden />
                <span>重启后可继续取回。恢复仅查询或下载原任务。</span>
            </div>
            <Modal open={Boolean(preview)} centered destroyOnHidden footer={null} width={688}
                title={preview ? '视频预览 · ' + preview.name : '视频预览'} onCancel={() => setPreview(undefined)}>
                {preview && <VideoTaskPreview source={preview.source} />}
            </Modal>
        </>
    );
}

function VideoTaskPreview({ source }: { source: string }) {
    const [failed, setFailed] = useState(false);
    return failed ? <p role="status" className="mb-0 py-6 text-center text-muted-foreground">无法播放本地视频，请返回任务列表检查文件。</p>
        : <video src={source} controls playsInline preload="metadata" aria-label="视频预览"
            className="block max-h-[65dvh] w-full rounded-lg bg-muted object-contain" onError={() => setFailed(true)} />;
}

function VideoTaskThumbnail({ source, saved, name, onPreview }: { source?: string; saved: boolean; name: string; onPreview: () => void }) {
    const frame = useRef<HTMLButtonElement>(null);
    const [visible, setVisible] = useState(false);
    const [focused, setFocused] = useState(false);
    const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
    useEffect(() => {
        if (!source || !frame.current) return;
        const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
        observer.observe(frame.current);
        return () => observer.disconnect();
    }, [source]);
    const shape = 'relative grid aspect-video w-[84px] shrink-0 place-items-center overflow-hidden rounded-lg border bg-muted/55 sm:w-28';
    const placeholder = <span className="flex flex-col items-center gap-0.5 text-[11px] leading-4 text-muted-foreground">
        <Film size={16} aria-hidden />
        {saved ? source && status === 'loading' ? '读取画面中' : '暂无缩略图' : '暂无视频'}
    </span>;
    if (!source) return <div className={shape}>{placeholder}</div>;
    return <button ref={frame} type="button" disabled={status === 'error'} aria-label={'预览视频 ' + name}
        className={shape + ' group cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 disabled:cursor-default'}
        onClick={onPreview} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
        {placeholder}
        {(visible || focused) && status !== 'error' && <video src={source + '#t=0.1'} muted playsInline preload="metadata" aria-hidden
            className={'pointer-events-none absolute inset-0 size-full bg-muted object-contain ' + (status === 'ready' ? '' : 'opacity-0')}
            onLoadedData={() => setStatus('ready')} onError={() => setStatus('error')} />}
        {status === 'ready' && <span className="absolute end-1 bottom-1 grid size-6 place-items-center rounded-full border bg-background/90 text-foreground group-hover:bg-background motion-safe:transition-colors">
            <Play size={12} fill="currentColor" aria-hidden />
        </span>}
    </button>;
}

function VideoTaskRow({ job, status, source, canAttach, onReturn, onPreview }: {
    job: VideoRecoveryJob; status: ReturnType<typeof videoTaskStatus>; source?: string; canAttach: boolean; onReturn?: () => void; onPreview: (preview: { source: string; name: string }) => void;
}) {
    const { message, modal } = App.useApp();
    const { token } = theme.useToken();
    const copyText = useCopyText();
    const [busy, setBusy] = useState(false);
    const statusColor = {
        processing: token.colorInfoText, warning: token.colorWarningText, error: token.colorErrorText,
        success: token.colorSuccessText, default: token.colorTextSecondary,
    }[status.color];
    const statusBg = {
        processing: token.colorInfoBg, warning: token.colorWarningBg, error: token.colorErrorBg,
        success: token.colorSuccessBg, default: token.colorFillTertiary,
    }[status.color];
    const name = taskName(job);
    const created = new Date(job.createdAt);
    const validDate = Number.isFinite(created.getTime());
    const { vquality = '', videoSeconds = '', size = '' } = job.parameters;
    const specs = [
        /^\d+p?$/i.test(vquality) ? vquality.replace(/p$/i, '') + 'p' : /^[24]kp?$/i.test(vquality) ? vquality.slice(0, 2).toUpperCase() : undefined,
        videoSeconds === '-1' ? '智能时长' : /^\d+(?:\.\d+)?$/.test(videoSeconds) ? `${videoSeconds} 秒` : undefined,
        size === 'auto' ? '自适应' : /^\d+[:x×]\d+$/i.test(size) ? size.replace(/x/i, '×') : undefined,
    ].filter(Boolean);
    const materialRejection = job.state === 'failed' && !job.taskId && isVideoMaterialCode(job.diagnostics?.submit?.errorCode || job.errorCode);
    const number = !materialRejection && job.diagnosticId;
    const diagnosticId = number && number !== job.key && number !== job.taskId && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(number) ? number : undefined;
    const [statusMessage, reasonId] = job.reason ? videoErrorText(job.reason, { state: job.state }).split('\n本站请求编号：') : [];
    const submittedId = job.diagnostics?.submit?.gatewayRequestId;
    const requestId = materialRejection && submittedId && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(submittedId) ? submittedId : reasonId;
    const issue = videoTaskIssue(job, statusMessage);
    const localVideo = savedVideoSource(job);
    const action = job.taskId && (job.localFileIssue && ['waiting', 'download_error', 'save_error'].includes(job.state) ? '继续取回' : status.recoveryAction);
    const quickCopyId = issue && !action ? requestId || diagnosticId : undefined;
    const confirmAccount = job.state === 'confirmation';

    async function runAction() {
        const api = window.oneYesDesktop?.videoTasks;
        if (busy || (!localVideo && (!api || !action))) return;
        setBusy(true);
        try {
            if (localVideo) {
                const response = await fetch(localVideo);
                if (!response.ok) throw Error('读取视频失败');
                const extension = videoExtension(job.result?.mimeType);
                saveAs(await response.blob(), `OneYes-Video-${diagnosticId || job.createdAt}.${extension}`);
            } else if (api) {
                useVideoRecoveryStore.setState({ jobs: await api.call('retry', job.key) });
            }
        } catch (error) {
            message.error(localVideo ? '无法读取本机的视频文件。可复制记录编号联系支持。' : videoErrorText(error));
        } finally {
            setBusy(false);
        }
    }

    async function retryAttachment() {
        setBusy(true);
        try {
            await confirmVideoCanvasAttachments([job]);
            useVideoRecoveryStore.setState({ error: undefined });
        } catch {
            message.error(videoCanvasSaveError);
        } finally {
            setBusy(false);
        }
    }

    function handleAction() {
        if (confirmAccount) {
            modal.confirm({
                title: '确认原提交账号',
                content: '请确认当前登录账号就是提交此任务的账号。确认后将查询原任务。',
                okText: '确认原账号并恢复', cancelText: '暂不恢复', onOk: runAction,
            });
        } else {
            void runAction();
        }
    }

    return (
        <li className="flex min-w-0 flex-col gap-2.5 rounded-xl border bg-background/45 p-2.5 sm:p-3">
            <div className="flex min-w-0 items-center gap-2.5 sm:gap-3.5">
                <VideoTaskThumbnail key={localVideo} source={localVideo} saved={job.state === 'saved'} name={name}
                    onPreview={() => { if (localVideo) onPreview({ source: localVideo, name }); }} />
                <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                        <h3 className="m-0! min-w-0 text-sm font-semibold! leading-5 [overflow-wrap:anywhere]">{name}</h3>
                        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-xs leading-5" style={{ background: statusBg, color: statusColor }}>
                            <span className="size-1.5 rounded-full bg-current" aria-hidden />{status.label}
                        </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-5 text-muted-foreground tabular-nums">
                        {validDate && <time dateTime={created.toISOString()} title={created.toLocaleString('zh-CN')}>{dateFormat.format(created)}</time>}
                        {specs.length > 0 && <span className="flex flex-wrap gap-1.5">{specs.map(spec =>
                            <span key={spec} className="rounded border px-1.5 leading-[18px]">{spec}</span>
                        )}</span>}
                    </div>
                </div>
            </div>
            {issue && <div className="flex items-start gap-2 rounded-lg px-2.5 py-2" style={{ background: statusBg }}>
                {status.color === 'warning' ? <TriangleAlert size={16} style={{ color: statusColor }} className="mt-0.5 shrink-0" aria-hidden />
                    : <CircleAlert size={16} style={{ color: statusColor }} className="mt-0.5 shrink-0" aria-hidden />}
                <div className="min-w-0 [overflow-wrap:anywhere]">
                    <p className="m-0! text-[13px] font-semibold leading-5" style={{ color: statusColor }}>{issue.title}</p>
                    <p className="m-0! mt-0.5! text-xs leading-5 text-foreground">{issue.next}</p>
                </div>
            </div>}
            <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 empty:hidden">
                {(diagnosticId || requestId || source) && <details className="group min-w-0 flex-1 basis-24">
                    <summary style={{ display: 'inline-flex' }} className="min-h-7 cursor-pointer list-none items-center gap-1 rounded-md text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 [&::-webkit-details-marker]:hidden">
                        <ChevronRight size={14} className="motion-safe:transition-transform group-open:rotate-90" aria-hidden /> 任务详情
                    </summary>
                    <div className="mt-1 space-y-1 rounded-md border bg-muted/25 px-2.5 py-1.5 text-xs leading-5 text-muted-foreground">
                        {diagnosticId && <div className="flex flex-wrap items-center justify-between gap-x-2">
                            <div className="min-w-0">
                                <span className="me-2">记录编号</span>
                                <span className="select-all text-foreground [overflow-wrap:anywhere]">{diagnosticId}</span>
                            </div>
                            {quickCopyId !== diagnosticId && <Button type="text" size="small" icon={<Copy size={13} />} onClick={() => copyText(diagnosticId, '已复制记录编号')}>复制编号</Button>}
                        </div>}
                        {requestId && <div>
                            <span className="me-2">本站请求编号</span>
                            <span className="select-all text-foreground [overflow-wrap:anywhere]">{requestId}</span>
                        </div>}
                        {source && <div>{source}</div>}
                    </div>
                </details>}
                {(onReturn || localVideo || action || quickCopyId || canAttach) && <div className="ms-auto flex max-w-full flex-wrap justify-end gap-1">
                    {onReturn && <Button type="text" size="small" icon={<ArrowUpRight size={14} />} onClick={onReturn}>返回画布</Button>}
                    {quickCopyId && <Button size="small" icon={<Copy size={13} />} onClick={() => copyText(quickCopyId, requestId ? '已复制本站请求编号' : '已复制记录编号')}>{requestId ? '复制本站请求编号' : '复制编号'}</Button>}
                    {canAttach && <Button size="small" loading={busy} icon={<RefreshCw size={14} />} onClick={() => void retryAttachment()}>重试关联</Button>}
                    {(localVideo || action) && <Button size="small" loading={busy} onClick={handleAction}
                        icon={localVideo ? <Download size={14} /> : <RefreshCw size={14} />}>
                        {localVideo ? '保存视频' : action}
                    </Button>}
                </div>}
            </div>
        </li>
    );
}
