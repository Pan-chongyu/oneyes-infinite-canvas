import { AudioLines, CircleAlert, Image, LocateFixed, RefreshCw, Video } from 'lucide-react';
import { Button, theme } from 'antd';
import { useCopyText } from '@/hooks/use-copy-text';
import { videoErrorMessages } from '@/lib/video-display-text';
import type { MaterialCheck, VideoMaterialCheck } from '@/services/api/video-reference-check';
import { isVideoMaterialCode, type VideoMaterialFeedback } from '../../../desktop/video-diagnostics.mjs';

export function MaterialHints({ item }: { item: MaterialCheck }) {
    const { token } = theme.useToken();
    return item.issues.length > 0 && <ul className="m-0! space-y-0.5 p-0!" style={{ color: item.issues.every(issue => issue.waiting) ? token.colorWarningText : token.colorText }}>
        {item.issues.map(issue => <li className="list-none break-words text-xs leading-5" key={issue.text}>{issue.text}</li>)}
    </ul>;
}

const referenceNames = { image: '参考图片', video: '参考视频', audio: '参考音频' };

export function VideoMaterialFeedbackNotice({ feedback, showOriginalPositions, checks, onLocate }: {
    feedback?: VideoMaterialFeedback; showOriginalPositions?: boolean; checks?: MaterialCheck[]; onLocate?: (id: string) => void;
}) {
    const copy = useCopyText();
    const diagnostic = feedback?.diagnostic;
    if (!diagnostic || !isVideoMaterialCode(diagnostic.errorCode)) return null;
    const publicReason = videoErrorMessages[diagnostic.errorCode as keyof typeof videoErrorMessages];
    const bindings = Array.isArray(feedback?.bindings) ? feedback.bindings : [];
    // Cold recovery may have only the saved submission diagnostic. Its typed
    // positions have already been bounded against the original upload order.
    const original = bindings.length ? bindings : Array.isArray(diagnostic.referenceIssues) ? diagnostic.referenceIssues : [];
    const positions = showOriginalPositions ? [...new Set(original.flatMap(binding => {
        const index = binding?.index;
        if (index === undefined || !Number.isSafeInteger(index) || index < 0 || !Object.hasOwn(referenceNames, binding.kind)) return [];
        return [referenceNames[binding.kind] + ' ' + (index + 1)];
    }))] : [];
    const candidates = !original.length && Array.isArray(feedback?.candidates) ? feedback.candidates : [];
    const pending = candidates.flatMap(candidate => {
        if (!candidate || !Object.hasOwn(referenceNames, candidate.kind) || !Number.isSafeInteger(candidate.index) || candidate.index < 0) return [];
        const current = checks?.find(({ material }) => material.kind === candidate.kind && material.source.id === candidate.id)?.material;
        if (checks && !current) return [];
        const label = current?.label || referenceNames[candidate.kind] + ' ' + (candidate.index + 1);
        return [{ id: candidate.id, label, title: current && current.name !== label ? current.name : undefined }];
    });
    const archived = showOriginalPositions && !original.length && !pending.length && Array.isArray(diagnostic.referenceCandidates)
        ? diagnostic.referenceCandidates.filter(item => item && Object.hasOwn(referenceNames, item.kind) && Number.isSafeInteger(item.index) && item.index >= 0)
        : [];
    const number = typeof diagnostic.gatewayRequestId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(diagnostic.gatewayRequestId) ? diagnostic.gatewayRequestId : undefined;
    return <div className="space-y-1 rounded-lg border px-2.5 py-2 text-xs" role="status" data-video-material-feedback
        onMouseDown={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()}>
        <p className="m-0! font-medium">{diagnostic.uploadCompleted === true ? '素材已上传，视频提交被拒。' : '视频提交被拒。'}</p>
        <p className="m-0! break-words text-muted-foreground">{publicReason}{' '}
            {positions.length ? <>请检查本次提交的 <strong>{positions.join('、')}</strong>。</>
                : bindings.length ? '可打开生成配置查看对应素材。' : '服务未能确认具体素材。'}
        </p>
        {(pending.length > 0 || archived.length > 0) && <div data-video-material-candidates className="flex flex-wrap items-center gap-1 text-muted-foreground">
            <span>待检查素材</span>
            {archived.map(({ kind, index }) => <span key={kind + index} className="rounded bg-muted px-1.5 py-0.5">{referenceNames[kind]} {index + 1}</span>)}
            {pending.map(({ id, label, title }) => onLocate && checks
                ? <Button type="text" size="small" key={label} className="max-w-full px-1!" icon={<LocateFixed size={12} />}
                    aria-label={'定位' + label} onClick={() => onLocate(id)}>
                    <span className="truncate">{label}{title && ' · ' + title}</span>
                </Button>
                : <span key={label} className="rounded bg-muted px-1.5 py-0.5">{label}</span>)}
        </div>}
        {number && <Button type="link" size="small" className="p-0!" onClick={() => copy(number, '已复制本站请求编号')}>复制本站请求编号</Button>}
    </div>;
}

export function VideoMaterialChecks({ check, onLocate, onRetry, feedback }: {
    check: VideoMaterialCheck; onLocate?: (id: string) => void; onRetry?: () => void; feedback?: VideoMaterialFeedback;
}) {
    const { token } = theme.useToken();
    const problems = check.checks.filter(item => item.issues.length);
    if (!check.pending && !problems.length && !feedback) return null;
    return <section data-video-material-validation aria-label="参考素材校验" className="my-1.5 cursor-default space-y-2" onMouseDown={event => event.stopPropagation()}>
        {check.pending ? <p role="status" className="m-0! flex items-center gap-1.5 text-xs leading-5 text-muted-foreground">
            <RefreshCw size={13} className="shrink-0 motion-safe:animate-spin" aria-hidden />正在校验参考素材…
        </p> : problems.length > 0 && <>
            <div className="flex flex-wrap items-center justify-between gap-0.5 text-xs font-medium" style={{ color: token.colorErrorText }}>
                <span className="flex items-center gap-1.5"><CircleAlert size={15} aria-hidden />{problems.length} 项参考素材需要处理</span>
                {onRetry && <Button type="text" size="small" className="px-1!" onClick={onRetry}>重新校验</Button>}
            </div>
            {problems.map(item => {
                const { material } = item;
                const Icon = material.kind === 'image' ? Image : material.kind === 'video' ? Video : AudioLines;
                const thumbnail = material.kind === 'image' && item.meta?.width && /^(blob:|data:image\/(?:png|jpeg|gif|webp|avif);)/i.test(material.url);
                return <article key={material.key} data-video-material-item={material.source.id} className="flex min-w-0 items-start gap-2.5 rounded-lg border p-2"
                    style={{ borderColor: token.colorBorderSecondary, background: token.colorFillQuaternary }}>
                    <div className="grid size-8 shrink-0 place-items-center overflow-hidden rounded-md"
                        style={{ background: token.colorFillTertiary, color: token.colorTextSecondary }}>
                        {thumbnail ? <img className="size-full object-cover" src={material.url} alt="" /> : <Icon size={16} aria-hidden />}
                    </div>
                    <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                            <span className="min-w-0 flex-1 text-xs font-medium [overflow-wrap:anywhere]">{material.label}{material.name !== material.label && ' · ' + material.name}</span>
                            {onLocate && <Button type="text" size="small" icon={<LocateFixed size={13} />} aria-label={'定位' + material.label}
                                title={'定位' + material.label} onClick={() => onLocate(material.source.id)} />}
                        </div>
                        <MaterialHints item={item} />
                    </div>
                </article>;
            })}
        </>}
        <VideoMaterialFeedbackNotice feedback={feedback} checks={check.checks} onLocate={onLocate} />
    </section>;
}
