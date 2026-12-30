import { isRetrievingLocalVideo, type VideoRecoveryJob } from '@/services/video-recovery';
import { videoErrorMessages as errors, videoErrorText } from '@/lib/video-display-text';
import { isVideoMaterialCode } from '../../../../desktop/video-diagnostics.mjs';

export type TaskFilter = 'all' | 'active' | 'attention' | 'saved';

type TaskIssue = { title: string; next: string };
type TaskStatus = {
    label: string;
    group: Exclude<TaskFilter, 'all'>;
    color: 'processing' | 'warning' | 'error' | 'success' | 'default';
    issue?: TaskIssue;
    recoveryAction?: string;
};

const states: Record<string, TaskStatus> = {
    prepared: { label: '准备提交', group: 'active', color: 'processing' },
    submitting: { label: '正在提交', group: 'active', color: 'processing' },
    throttled: { label: '素材排队中', group: 'active', color: 'processing' },
    pending: { label: '正在生成', group: 'active', color: 'processing' },
    querying: { label: '正在查询', group: 'active', color: 'processing' },
    downloading: { label: '正在下载', group: 'active', color: 'processing' },
    saving: { label: '正在保存', group: 'active', color: 'processing' },
    saved: { label: '已保存到本机', group: 'saved', color: 'success' },
    file_saved: { label: '文件已保存', group: 'saved', color: 'success' },
    attaching: { label: '等待关联画布', group: 'active', color: 'processing' },
    restoring: { label: '正在取回原视频', group: 'active', color: 'processing' },
    unknown: { label: '提交待核实', group: 'attention', color: 'warning',
        issue: { title: '还无法确认这次提交是否成功', next: '先到 OneYes 官网核对任务和用量，确认前请勿再次生成。' } },
    confirmation: { label: '待确认原账号', group: 'attention', color: 'warning',
        issue: { title: '需要确认提交时的账号', next: '登录当时提交任务的账号，再确认恢复。' }, recoveryAction: '确认原账号并恢复' },
    credentials: { label: '需要登录', group: 'attention', color: 'warning',
        issue: { title: '原账号或 API Key 无法查询此任务', next: '重新登录原账号，或恢复当时使用的 API Key，再查询原任务。' }, recoveryAction: '查询原任务' },
    waiting: { label: '查询暂缓', group: 'attention', color: 'warning',
        issue: { title: '暂时查不到视频进度', next: '可以检查网络或手动查询，列表也会自动更新。' }, recoveryAction: '查询原任务' },
    not_submitted: { label: '尚未提交', group: 'attention', color: 'default',
        issue: { title: '素材准备中断，视频没有开始生成', next: '检查参考素材，然后从新任务入口提交。' } },
    save_error: { label: '保存失败', group: 'attention', color: 'error',
        issue: { title: '视频未能保存到本机', next: '检查磁盘剩余空间和目录写入权限，再继续取回。' }, recoveryAction: '继续取回' },
    download_error: { label: '下载未完成', group: 'attention', color: 'warning',
        issue: { title: '视频已生成，下载还未完成', next: '检查网络后点击「继续取回」。' }, recoveryAction: '继续取回' },
    rejected: { label: '提交被拒', group: 'attention', color: 'error' },
    no_receipt: { label: '未取得任务号', group: 'attention', color: 'warning' },
    failed: { label: '生成失败', group: 'attention', color: 'error', recoveryAction: '查询原任务' },
    cancelled: { label: '已取消', group: 'attention', color: 'default',
        issue: { title: '原视频任务已取消', next: '可查询原任务，确认服务端记录。' }, recoveryAction: '查询原任务' },
    missing: { label: '查不到任务', group: 'attention', color: 'warning',
        issue: { title: '服务暂时找不到这条任务', next: '到 OneYes 官网核对任务和用量，或复制编号联系支持。' }, recoveryAction: '查询原任务' },
    expired: { label: '已过期', group: 'attention', color: 'default',
        issue: { title: '任务或视频结果已过期', next: '如需核对原任务，请复制记录编号联系支持。' }, recoveryAction: '查询原任务' },
};
const unrecognized: TaskStatus = {
    label: '待确认', group: 'attention', color: 'warning',
    issue: { title: '当前进度无法确认', next: '稍后查看这条记录，或联系支持核对。' }, recoveryAction: '查询原任务',
};

export function taskStatus(state: string): TaskStatus {
    return Object.hasOwn(states, state) ? states[state] : unrecognized;
}

const failedIssues = new Map<string, TaskIssue>();
function explain(messages: string[], title: string, next: string) {
    for (const message of messages) failedIssues.set(message, { title, next });
}
explain([errors.prompt_too_short], '提示词太短', '打开生成配置，按模型要求补足提示词。');
explain([errors.prompt_too_long], '提示词太长', '缩短提示词，保留主体、动作和镜头等关键信息。');
explain([errors.reference_person_policy_rejected], '参考图未通过人物审核', '更换为模型允许的参考图。');
explain([errors.content_policy, errors.content_policy_rejected], '素材或提示词未通过审核', '更换参考素材或调整提示词。');
explain([errors.too_many_references, errors.material_count], '参考素材太多', '查看参数面板的数量限制，减少图片、视频或音频。');
explain([errors.unsupported_resolution, errors.resolution_invalid, errors.reference_1080, errors.minimax_resolution],
    '当前设置的分辨率或画幅不受支持', '打开生成配置，选择这个模型允许的分辨率和比例。');
explain([errors.unsupported_aspect_ratio], '当前画幅比例不受支持', '打开生成配置，选择这个模型允许的比例。');
explain([errors.unsupported_duration, errors.duration_invalid], '当前视频时长不受支持', '在参数面板按当前分辨率选择可用时长。');
explain([errors.invalid_reference_format, errors.unsupported_media, errors.unsupported_reference_media],
    '当前参考素材格式或类型不受支持', '在参数面板查看可用类型，替换不符合要求的素材。');
explain([errors.media_too_large, errors.inline_text_too_large, errors.bridge_request_too_large],
    '参考素材超过大小限制', '查看单个文件和本次提交的大小限制，再减少或更换素材。');
explain([errors.reference_unavailable, errors.reference_upload_required], '参考素材无法读取', '检查原文件是否还在，重新选择或上传素材。');
explain([errors.model_not_allowed, errors.model_missing], '当前账号的 API Key 无权使用这个模型',
    '刷新模型列表，检查 OneYes 官网的 Key 分组权限。');
explain([errors.model_unavailable, errors.video_model_unavailable, errors.model_paused, errors.model_retired, errors.model_parameters_pending],
    '这个模型暂时无法生成新视频', '返回画布，在模型列表中选择可用模型后再提交。');
explain([errors.service_unavailable, errors.video_service_busy], '视频服务暂不可用', '稍后查看原任务，或复制编号联系支持。');

function isSubmissionRejection(job: VideoRecoveryJob) {
    const status = job.modelCall?.httpStatus;
    return job.state === 'failed' && !job.taskId && (isVideoMaterialCode(job.diagnostics?.submit?.errorCode || job.errorCode) ||
        status !== undefined && status >= 400 && status < 500 && ![408, 429].includes(status) && (status !== 409 || !!job.errorCode));
}

export function videoTaskStatus(job: VideoRecoveryJob, attached: boolean, hasTarget: boolean) {
    if (isRetrievingLocalVideo(job)) return states.restoring;
    if (job.state === 'saved') return attached ? states.saved : hasTarget ? states.attaching : states.file_saved;
    if (job.state === 'failed' && !job.taskId) return isSubmissionRejection(job) ? states.rejected : states.no_receipt;
    return taskStatus(job.state);
}

export function videoTaskIssue(job: VideoRecoveryJob, sanitizedReason?: string): TaskIssue | undefined {
    if (job.localFileIssue && ['download_error', 'waiting', 'save_error'].includes(job.state)) {
        const title = { missing: '本机的视频文件已缺失', damaged: '本机的视频文件校验失败', unreadable: '本机的视频文件暂时无法读取' }[job.localFileIssue];
        return { title, next: job.state === 'save_error' ? '请检查可用空间和写入权限，再点击「继续取回」。' : '点击「继续取回」可下载原任务的视频。' };
    }
    if (job.state !== 'failed') return taskStatus(job.state).issue;
    const submission = job.diagnostics?.submit;
    if (!job.taskId && isVideoMaterialCode(submission?.errorCode || job.errorCode)) {
        const label = (item: { kind: 'image' | 'video' | 'audio'; index: number }) =>
            ({ image: '参考图片', video: '参考视频', audio: '参考音频' })[item.kind] + ' ' + (item.index + 1);
        const positions = [...new Set(submission?.referenceIssues?.map(label))];
        const candidates = submission?.referenceCandidates?.map(label);
        return { title: submission?.uploadCompleted ? '素材已上传，视频提交被拒' : '视频提交被拒',
            next: positions.length ? '请返回生成配置检查本次提交的' + positions.join('、') + '。'
                : candidates?.length ? '服务未能确认具体素材。待检查素材为' + candidates.join('、') + '。'
                : '服务未能确认具体素材。请返回画布查看待检查素材。' };
    }
    const coded = videoErrorText({ code: job.errorCode || (!job.taskId ? submission?.errorCode : undefined) }, { state: job.state });
    const detail = !job.taskId && submission?.message ? videoErrorText(submission.message).split('\n')[0] : undefined;
    for (const reason of [coded, detail, sanitizedReason]) {
        if (!reason || reason === errors.unknown || reason === errors.video_generation_failed) continue;
        return failedIssues.get(reason) || { title: job.taskId ? '视频生成未完成' :
            isSubmissionRejection(job) ? '视频提交被拒' : '未取得视频任务号', next: reason };
    }
    if (!job.taskId) {
        const code = submission?.gatewayRequestId || job.reason?.includes('本站请求编号') ? '本站请求编号' : '记录编号';
        return isSubmissionRejection(job)
            ? { title: '视频提交被拒，未取得任务号', next: '服务未说明具体原因，请复制' + code + '联系支持。' }
            : { title: '本次未取得视频任务号', next: '请先核对任务和用量，确认前请勿重复生成。可复制' + code + '联系支持。' };
    }
    return { title: '这次视频生成未完成', next: '服务未提供具体原因。可复制记录编号联系支持。' };
}
