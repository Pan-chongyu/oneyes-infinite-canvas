import { Button, Checkbox, Input, InputNumber, Popconfirm, Progress, Select, Slider, Tooltip } from "antd";
import { ArrowDown, ArrowRight, ArrowUp, Clapperboard, Layers, LoaderCircle, Play, ScanLine, Scissors, Settings2, Sparkles, X } from "lucide-react";
import { creatorSources, creatorTool, creatorTools } from "@/lib/canvas/creator-tools";
import type { CanvasNodeContext, CanvasPlugin } from "@/types/canvas-plugin";
import type { CreatorLayer, CreatorSettings, CreatorTool, UpscaleDetail } from "@/types/creator-tools";
import { SourceSummary } from "./source-summary";
import { ModelPicker } from "@/components/model-picker";
import { ImageSettingsPanel } from "@/components/image-settings-panel";
import { detailModes, guideFitsSource, ultraHdEdge, upscaleLabel, upscalePlan, upscaleSizeLabel, upscaleTarget } from "@/lib/image-upscale";
import { resolveImageRequestSize } from "@/lib/image-request-size";
import { resolveModelChannel, useEffectiveConfig } from "@/stores/use-config-store";
import type { CanvasNodeData } from "@/types/canvas";

function sourcePixels(node?: CanvasNodeData) {
    const data = node?.metadata;
    const image = data?.images?.find(item => item.id === (data.primaryImageId || data.images?.[0]?.id)) || data;
    return image?.naturalWidth && image.naturalHeight ? { width: image.naturalWidth, height: image.naturalHeight } : undefined;
}

function upscaleAction(ctx: CanvasNodeContext, settings: CreatorSettings, sources: CanvasNodeData[]) {
    const model = settings.upscaleMethod === "model";
    const output = model && settings.modelOutputId ? ctx.getNode(settings.modelOutputId) : null;
    const recipe = settings.upscaleRecipe;
    const saved = model && recipe?.resultId ? ctx.getNode(recipe.resultId) : null;
    const returned = sourcePixels(output || undefined);
    const ready = output?.metadata?.status === "success" && output.metadata.storageKey && recipe;
    const changed = ready && output.metadata && (output.metadata.upscaleSourceId !== ctx.node.id || output.metadata.references?.[0] !== recipe.storageKey ||
        recipe.guideKey && output.metadata.storageKey !== recipe.guideKey);
    const issue = changed ? "模型原图已更换，无法继续原任务。" : ready && returned && recipe.source && !guideFitsSource(recipe.source, returned)
        ? "模型返回的画幅与原图不一致。已保留模型原图，可切换到本地超分。" : "";
    const local = Boolean(ready && !issue && !saved);
    const locked = Boolean(model && settings.modelOutputId);
    const pixels = locked && recipe ? recipe.source : sourcePixels(sources[0]);
    const scale = (locked && recipe ? recipe.scale : settings.upscaleScale) ?? 3;
    const direct = model && settings.upscaleSize;
    const edge = pixels && Math.max(pixels.width, pixels.height);
    const large = !direct && scale === "8k" && edge && edge >= ultraHdEdge;
    const finished = sourcePixels(saved || undefined);
    const refine8k = ready && !issue && edge && edge < ultraHdEdge && (scale === "8k"
        ? saved && !recipe.textureRebuilt && recipe.detail !== "graphic"
        : !saved || finished && Math.max(finished.width, finished.height) < ultraHdEdge);
    const ultra8k = ready && !issue && saved && scale === "8k" && recipe.textureRebuilt && !recipe.ultra && recipe.detail !== "graphic";
    const target = direct ? resolveImageRequestSize(direct)?.replace("x", " × ") : large ? "已达 8K" : pixels ? upscaleSizeLabel(upscaleTarget(pixels, scale)) : "";
    return {
        locked, local, output, saved, scale, target, issue, large, refine8k, ultra8k,
        label: local ? "继续本地精修" : locked ? saved || !recipe && output?.metadata?.status === "success" ? "已完成" : issue ? "无法融合" : "原任务待处理" : model ? "增强 1 张（计费）" : "开始 " + upscaleLabel(scale) + " 超分",
        disabled: !ctx.processing || !!large || !local && (locked || !sources.length),
    };
}

function UpscaleSettings({ ctx, settings, sources, busy, patch }: { ctx: CanvasNodeContext; settings: CreatorSettings; sources: CanvasNodeData[]; busy: boolean; patch: (value: Partial<CreatorSettings>) => void }) {
    const globalConfig = useEffectiveConfig();
    const model = settings.upscaleMethod === "model", direct = model && !!settings.upscaleSize;
    const config = { ...globalConfig, model: settings.upscaleModel || globalConfig.imageModel || globalConfig.model, size: settings.upscaleSize || "auto", quality: "high", count: "1" };
    const action = upscaleAction(ctx, settings, sources);
    const { theme } = ctx;
    const pixels = sourcePixels(sources[0]);
    const modelPixels = sourcePixels(action.output || undefined);
    const finalPixels = sourcePixels(action.saved || undefined);
    const locked = busy || action.locked;
    const muted = { color: theme.node.muted };
    const tier = settings.upscaleTier || "4k";
    const detail = settings.upscaleDetail || "natural";
    const choice = (selected: boolean) => ({ color: theme.node.text, background: selected ? theme.toolbar.activeBg : "transparent" });
    const button = "min-w-0 rounded-lg px-2 py-1.5 text-xs transition-[background-color] hover:bg-black/5 dark:hover:bg-white/10 focus-visible:outline-2 disabled:cursor-default";
    const gemini = resolveModelChannel(config, config.model).apiFormat === "gemini";
    const guideSize = !direct && model && pixels ? upscalePlan(settings, pixels, gemini).size : undefined;
    return <div className="space-y-2.5 text-xs" data-upscale-settings>
        <div role="radiogroup" aria-label="超分方式" className="grid grid-cols-2 gap-1 border-b pb-2" style={{ borderColor: theme.toolbar.border }}>
            {([{ label: "本地超分 · 免费", value: "local" }, { label: "生图模型增强", value: "model" }] as const).map(option =>
                <button key={option.value} role="radio" aria-checked={(settings.upscaleMethod || "local") === option.value} disabled={busy} className={button + " font-medium"} style={choice((settings.upscaleMethod || "local") === option.value)} onClick={() => patch({ upscaleMethod: option.value })}>{option.label}</button>)}
        </div>
        {action.locked ? <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">{finalPixels ? "精修完成" : action.local ? "模型原图已保存，可继续本地精修" : modelPixels ? "模型原图已保存" : "已有模型任务"}</span>
                <Popconfirm title="新建增强任务？" description="会保留已有图片和记录。下次点击增强时将再次计费。" okText="新建" cancelText="取消" onConfirm={() => patch({ modelOutputId: undefined, upscaleRecipe: undefined })}>
                    <Button style={{ color: theme.node.text }} type="text" size="small" disabled={busy}>新建增强任务</Button>
                </Popconfirm>
            </div>
            <p className="leading-5" style={muted}>{modelPixels ? "模型返回 " + upscaleSizeLabel(modelPixels) : "在右侧节点查看进度与原任务。"}{finalPixels ? "　精修 " + upscaleSizeLabel(finalPixels) : action.local ? "。使用原任务的素材和参数，不产生新的模型费用。" : ""}</p>
            {action.output && action.saved && <Button type="text" size="small" style={{ color: theme.node.text }} onClick={() => ctx.processing?.locate?.(action.output!.id)}>查看模型原图</Button>}
            {action.refine8k && <button type="button" className={button} style={choice(false)} disabled={busy || !ctx.processing}
                onClick={() => void ctx.processing?.start(ctx.node.id, "refine8k").catch(() => {})}>{action.scale === "8k" ? "用新版算法重建 8K · 免费" : "用已保存的模型图精修至 8K · 免费"}</button>}
            {action.ultra8k && <button type="button" className={button} style={choice(false)} disabled={busy || !ctx.processing}
                onClick={() => void ctx.processing?.start(ctx.node.id, "ultra8k").catch(() => {})}>本地重建超精细 8K · 免费</button>}
            {action.issue && <p role="alert" className="leading-5">{action.issue}</p>}
            {action.output?.metadata?.resolutionWarning && <p style={muted}>{action.output.metadata.resolutionWarning}</p>}
        </div> : <>
            <div className="flex flex-wrap items-center gap-3" data-upscale-geometry>
                {sources[0] && <SourceSummary node={sources[0]} />}
                {pixels && <ArrowRight size={15} style={muted} aria-hidden />}
                <div className="flex min-w-0 flex-1 flex-col items-end gap-0.5 tabular-nums" aria-live="polite">
                    <span className="text-[11px]" style={muted}>{direct ? "模型请求尺寸" : action.scale === "8k" ? "8K · 保持原图比例" : "成品尺寸 · 原图比例"}</span>
                    <strong className="text-base font-semibold tracking-tight" data-upscale-target>{action.target || "读取原图后计算"}</strong>
                </div>
            </div>
            <div role="radiogroup" aria-label="输出倍率" className="flex flex-wrap gap-1">
                {([2,3,4,"8k"] as const).map(scale => <button key={scale} className={button + " flex-1 basis-10 font-medium"} role="radio" aria-checked={!direct && action.scale === scale} style={choice(!direct && action.scale === scale)} disabled={locked}
                    onClick={() => patch({ upscaleScale: scale, ...(scale === "8k" ? { upscaleUltra: settings.upscaleUltra ?? true } : {}), ...(model ? { upscaleSize: undefined } : {}) })}>{upscaleLabel(scale)}</button>)}
                {model && <button role="radio" aria-checked={direct} className={button + " flex-1 basis-16 whitespace-nowrap"} style={choice(direct)} disabled={locked} onClick={() => patch({ upscaleSize: settings.upscaleSize || (guideSize && !guideSize.endsWith("@auto") ? guideSize : tier + "@1:1") })}>模型直出</button>}
            </div>
            {!direct && action.scale === "8k" && detail !== "graphic" && !action.large && <div className="flex flex-wrap items-center justify-between gap-1">
                <span style={muted}>{settings.upscaleUltra ? "逐块重建细纹，耗时较长" : "优先处理速度"}</span>
                <div role="radiogroup" aria-label="8K 画质" className="flex gap-1">
                    {([false, true] as const).map(value => <button key={String(value)} type="button" role="radio" className={button}
                        disabled={locked} aria-checked={!!settings.upscaleUltra === value} style={choice(!!settings.upscaleUltra === value)}
                        onClick={() => patch({ upscaleUltra: value })}>{value ? "超精细" : "标准"}</button>)}
                </div>
            </div>}
            {model ? <>
                <div className="flex flex-wrap items-end gap-3">
                    <div className="min-w-0 flex-1 space-y-1"><span style={muted}>增强模型</span>
                        <div inert={busy}><ModelPicker config={config} value={config.model} capability="image" fullWidth className="!text-inherit" onChange={upscaleModel => patch({ upscaleModel })} /></div>
                    </div>
                    {!direct && <div className="space-y-1"><span style={muted}>模型参考档位</span>
                        <div role="radiogroup" aria-label="模型参考档位" className="flex gap-1">{(["2k","4k"] as const).map(value =>
                            <button key={value} disabled={locked} className={button + " px-4"} role="radio" aria-checked={tier === value} style={choice(tier === value)} onClick={() => patch({ upscaleTier: value })}>{value.toUpperCase()}</button>)}</div>
                    </div>}
                </div>
                {direct && <details open><summary className="cursor-pointer py-1">设置模型输出尺寸</summary>
                    <div inert={busy}><ImageSettingsPanel config={config} theme={theme} showTitle={false} sizeOnly className="mt-3 space-y-3" onConfigChange={(key, value) => { if (key === "size") patch({ upscaleSize: value }); }} /></div></details>}
            </> : <p className="leading-5" style={muted}>本机离线处理，保留原图透明度，图片不上传。</p>}
            {(model || action.scale === "8k") && <div className="space-y-1"><span style={muted}>细节偏好</span>
                    <div className="grid grid-cols-[repeat(auto-fit,minmax(72px,1fr))] gap-1" role="radiogroup" aria-label="细节偏好">{(Object.keys(detailModes) as UpscaleDetail[]).map(value =>
                        <button key={value} className={button} disabled={locked} role="radio" aria-checked={detail === value} style={choice(detail === value)} onClick={() => patch({ upscaleDetail: value })}>{detailModes[value].title}</button>)}</div>
                </div>}
            {model && <>
                <Input.TextArea aria-label="超分细节要求" value={settings.upscalePrompt || ""} disabled={busy} autoSize={{ minRows: 2 }} style={{ color: theme.node.text, background: theme.node.panel, borderColor: theme.toolbar.border }} placeholder="补充细节要求（可选），例如保留招牌文字，增强砖墙纹理" onChange={event => patch({ upscalePrompt: event.target.value })} />
                <p className="text-xs leading-5" style={muted}>{direct ? "保留模型原图，尺寸不符时提示。" : "模型提供纹理，本机保留原图构图和透明度，两张结果分别保存。"}只上传原图，调用一次模型。请核对人脸和文字。</p>
            </>}
            {!direct && action.scale !== 3 && <p className="text-xs leading-5" style={muted}>{action.large ? "原图长边已达到 8K，如需更大尺寸请改选倍率。" : action.scale === "8k"
                ? ({ natural: "按原图校正明暗，保留自然细纹。", texture: "加强毛发、织物与建筑纹理，也可能放大噪点。",
                    portrait: "轻度增强发丝和皮肤纹理，请核对五官。", graphic: "保留线条和色块，跳过本地照片纹理重建。" })[detail]
                    + "长边 7680 像素，缺失的细节由 AI 推测。"
                : upscaleLabel(action.scale) + " 由本机 ESPCN 3× 预测重采样得到，实际细节取决于原图。"}</p>}
        </>}
        {ctx.node.metadata?.errorDetails && <p role="alert" className="leading-5">{ctx.node.metadata.errorDetails}</p>}
    </div>;
}

const icons = { analyze: Clapperboard, concat: Scissors, cutout: ScanLine, compose: Layers, superResolution: Sparkles, videoSuperResolution: Clapperboard, board: Layers, color: Sparkles, mix: Scissors };
function selected(ctx: CanvasNodeContext) {
    try { return { sources: creatorSources(ctx.node, ctx.getNodes(), ctx.getConnections()), error: "" }; } catch (error) { return { sources: [], error: (error as Error).message }; }
}
const start = (ctx: CanvasNodeContext) => { void ctx.processing?.start(ctx.node.id).catch(() => {}); };

function CreatorContent({ ctx }: { ctx: CanvasNodeContext }) {
    const tool = creatorTool(ctx.node.type)!;
    const info = creatorTools[tool], Icon = icons[tool];
    const state = ctx.processing?.state(ctx.node.id), { sources, error } = selected(ctx);
    const settings = ctx.node.metadata?.creatorSettings;
    const modelUpscale = tool === "superResolution" && settings?.upscaleMethod === "model";
    const upscale = tool === "superResolution" ? upscaleAction(ctx, settings || {}, sources) : undefined;
    return <div className="flex h-full flex-col justify-between gap-3 p-4" style={{ color: ctx.theme.node.text }} data-creator-tool={tool}>
        <div className="flex items-start gap-3">
            {state ? <LoaderCircle size={22} className="shrink-0 animate-spin motion-reduce:animate-none" /> : <Icon size={22} className="shrink-0" />}
            <div className="min-w-0"><div className="text-sm font-medium">{info.title}{upscale ? modelUpscale ? " · 模型增强" : " · 本地 " + upscaleLabel(upscale.scale) : tool === "videoSuperResolution" ? ` · ${settings?.videoScale ?? 3}×` : ""}</div><p className="mt-1 text-xs leading-relaxed" style={{ color: ctx.theme.node.muted }}>{upscale ? upscale.local ? "已取回模型原图，可免费继续精修" : upscale.locked ? upscale.saved ? "精修图已另存为新节点" : "在右侧查看模型原图或任务状态" : upscale.large ? "原图长边已达 8K，请改选倍率" : upscale.target ? (modelUpscale && settings?.upscaleSize ? "模型直出 " : "成品 ") + upscale.target : info.description : info.description}</p></div>
        </div>
        {state ? <div role="status" aria-live="polite"><p className="text-xs">{state.stage}</p>{state.progress !== undefined && <Progress percent={Math.round(state.progress)} size="small" showInfo={false} />}</div>
            : ctx.node.metadata?.errorDetails ? <p className="max-h-14 min-h-0 overflow-auto text-xs leading-relaxed" role="alert">{ctx.node.metadata.errorDetails}</p>
            : <p className="text-xs" style={{ color: ctx.theme.node.muted }}>{upscale?.locked ? upscale.local ? "可离线继续，不再计费" : "可在设置中新建增强任务" : error || `已选 ${sources.length} 份素材`}{!upscale?.locked && settings?.resultCount ? ` · 已生成 ${settings.resultCount} 个结果` : ""}</p>}
        <div className="flex items-center justify-between gap-2" onPointerDown={event => event.stopPropagation()}>
            <Button style={{ color: ctx.theme.node.text }} type="text" size="small" icon={<Settings2 size={14} />} onClick={() => ctx.openPanel()}>设置</Button>
            {state ? <Button style={{ color: ctx.theme.node.text }} type="text" size="small" icon={<X size={14} />} onClick={() => ctx.processing?.cancel(ctx.node.id)}>取消</Button>
                : <Button style={{ color: ctx.theme.node.text }} type="text" size="small" icon={<Play size={14} />} disabled={upscale?.locked && !upscale.local ? false : upscale ? upscale.disabled : !ctx.processing || !sources.length} onClick={() => upscale?.locked && !upscale.local ? ctx.openPanel() : start(ctx)}>{upscale?.locked && !upscale.local ? "查看详情" : upscale ? upscale.label : ctx.node.metadata?.status === "error" ? "重新运行" : tool === "videoSuperResolution" ? `开始 ${settings?.videoScale ?? 3}× 超采样` : info.action}</Button>}
        </div>
    </div>;
}

function CreatorPanel({ ctx, onClose }: { ctx: CanvasNodeContext; onClose: () => void }) {
    const tool = creatorTool(ctx.node.type)!, info = creatorTools[tool];
    const settings = ctx.node.metadata?.creatorSettings || {};
    const { sources, error } = selected(ctx), ids = settings.sourceIds ?? ctx.getConnections().filter(link => link.toNodeId === ctx.node.id).map(link => link.fromNodeId);
    const processing = ctx.processing?.state(ctx.node.id);
    const busy = Boolean(processing);
    const upscale = tool === "superResolution" ? upscaleAction(ctx, settings, sources) : undefined;
    const patch = (value: Partial<CreatorSettings>) => ctx.updateMetadata({ creatorSettings: { ...settings, ...value, resultCount: undefined },
        ...(upscale ? { errorDetails: undefined, status: "idle" as const } : {}) });
    const patchLayer = (id: string, value: Partial<CreatorLayer>) => patch({ layers: { ...settings.layers, [id]: { ...settings.layers?.[id], ...value } } });
    const options = ctx.getNodes().filter(node => node.id !== ctx.node.id && (node.type === info.input || tool==='mix'&&node.type==='audio')).map(node => ({ value: node.id, label: `${node.type==='audio'?'音频 · ':''}${node.title}` }));
    const move = (index: number, offset: number) => { const next = [...ids]; [next[index], next[index + offset]] = [next[index + offset], next[index]]; patch({ sourceIds: next }); };
    const multi = tool === "compose" || tool === "concat" || tool==='board' || tool==='mix';
    return <section className={"rounded-2xl border p-4 " + (upscale ? "flex max-h-[min(72vh,var(--upscale-height,72vh))] flex-col gap-2.5 shadow-lg" : "space-y-4")} onWheel={event => { if (upscale) event.stopPropagation(); }} style={{ background: upscale ? ctx.theme.node.panel : ctx.theme.toolbar.panel, borderColor: ctx.theme.toolbar.border, color: ctx.theme.node.text }} onPointerDown={event => event.stopPropagation()} data-creator-panel={tool}>
        <header className="flex shrink-0 items-center justify-between gap-2"><div className="text-sm font-medium">{info.title}</div><Button style={{ color: ctx.theme.node.text }} type="text" size="small" icon={<X size={16} />} aria-label="关闭设置" onClick={onClose} /></header>
        <div className={upscale ? "thin-scrollbar min-h-0 space-y-2 overflow-y-auto overscroll-contain pr-1" : "space-y-4"}>
        {!upscale?.locked && <details className="text-xs" open={!sources.length}><summary className="cursor-pointer py-1">{sources.length ? upscale ? "更换原图" : `已连接 ${sources.length} 份素材 · 更换或排序` : "选择素材（也可直接连线）"}</summary><div className="mt-2 space-y-2"><div className="flex items-center justify-between text-xs"><span>{multi ? "选择素材 · 可调整顺序" : "选择素材"}</span><Button style={{ color: ctx.theme.node.text }} type="text" size="small" disabled={busy} onClick={() => patch({ sourceIds: undefined })}>使用上游连线</Button></div>
            {multi ? <Select mode="multiple" className="w-full" placeholder="选择画布中的素材" options={options} value={ids} disabled={busy} onChange={(sourceIds: string[]) => patch({ sourceIds })} optionFilterProp="label" />
                : <Select className="w-full" placeholder="选择画布中的素材" options={options} value={ids[0]} disabled={busy} showSearch={{ optionFilterProp: "label" }} onChange={(id: string) => patch({ sourceIds: [id] })} />}
        </div></details>}
        {!upscale?.locked && error && <p role="alert" className="text-xs leading-5">{error}</p>}
        {tool === "superResolution" && <UpscaleSettings ctx={ctx} settings={settings} sources={sources} busy={busy} patch={patch} />}
        {!multi && !upscale && sources[0] && <SourceSummary node={sources[0]} />}
        {tool === "videoSuperResolution" && <div className="space-y-2 text-xs">
            <label className="flex items-center justify-between gap-3">放大倍率<Select aria-label="视频超采样倍率" className="min-w-40" size="small" value={settings.videoScale ?? 3} disabled={busy} options={[{ value: 2, label: "2× · 宽高各两倍" }, { value: 3, label: "3× · 宽高各三倍" }]} onChange={(videoScale: 2 | 3) => patch({ videoScale })} /></label>
            {sources[0]?.metadata?.naturalWidth && sources[0]?.metadata?.naturalHeight ? <p role="status">{sources[0].metadata.naturalWidth} × {sources[0].metadata.naturalHeight} → {sources[0].metadata.naturalWidth * (settings.videoScale ?? 3)} × {sources[0].metadata.naturalHeight * (settings.videoScale ?? 3)}</p> : <p>连接视频后显示预计输出尺寸，开始时以原文件实际尺寸为准。</p>}
            <p style={{ color: ctx.theme.node.muted }}>ESPCN 3× 模型逐帧增强；选择 2× 时从增强结果输出所选尺寸。离线运行，不上传视频。</p>
        </div>}
        {!["cutout", "superResolution", "videoSuperResolution", "compose", "concat"].includes(tool) && <details className="text-xs"><summary className="cursor-pointer py-1">更多设置 · 可沿用默认值直接处理</summary><div className="mt-3 space-y-3">
        {tool === "analyze" && <div className="space-y-3"><label className="block text-xs">切镜阈值 · 越低越敏感<Slider min={0} max={1} step={0.01} value={settings.threshold ?? 0.3} disabled={busy} onChange={(threshold: number) => patch({ threshold })} /></label><div className="flex flex-wrap gap-4 text-xs"><Checkbox checked={settings.clips} disabled={busy} onChange={event => patch({ clips: event.target.checked })}>导出每个镜头视频</Checkbox><Checkbox checked={settings.audio} disabled={busy} onChange={event => patch({ audio: event.target.checked })}>提取原音轨</Checkbox></div><p className="text-xs leading-relaxed" style={{ color: ctx.theme.node.muted }}>自动生成镜头时间表和原尺寸关键帧。这是画面切镜检测，不会提交 AI 生成请求。</p></div>}
        {tool==='board'&&<div className="flex flex-wrap items-center gap-3 text-xs"><label>列数 <InputNumber aria-label="分镜板列数" size="small" min={1} precision={0} value={settings.columns??Math.ceil(Math.sqrt(sources.length||1))} disabled={busy} onChange={v=>patch({columns:v??undefined})}/></label><label>间距 <InputNumber aria-label="分镜板间距" size="small" min={0} precision={0} value={settings.gap??24} disabled={busy} onChange={v=>patch({gap:v??undefined})}/></label><Checkbox checked={settings.labels!==false} disabled={busy} onChange={e=>patch({labels:e.target.checked})}>编号与标题</Checkbox><p>按原始像素排列，不缩小素材。输出尺寸随图片与列数计算。</p></div>}
        {tool==='color'&&<div className="space-y-3 text-xs">{([['exposure','曝光（档）',0],['contrast','对比度',1],['temperature','色温偏移',0]] as const).map(([key,label,value])=><label key={key} className="flex items-center justify-between">{label}<InputNumber aria-label={label} size="small" step={0.1} value={settings[key]??value} disabled={busy} onChange={v=>patch({[key]:v??value})}/></label>)}<Select allowClear className="w-full" aria-label="色彩参考图" placeholder="可选：匹配参考图色调" options={ctx.getNodes().filter(n=>n.type==='image'&&!ids.includes(n.id)).map(n=>({value:n.id,label:n.title}))} value={settings.matchId} disabled={busy} onChange={matchId=>patch({matchId})}/><p>按透明度加权的 RGB 均值匹配色调，保留原尺寸与透明度。</p></div>}
        {tool==='mix'&&<div className="space-y-3 text-xs"><p>第一个素材为视频，后续为旁白或配乐。音频从开头播放，到视频结束为止；短音频结束后保持静音。</p>{([['volume','配乐／旁白音量',1],['originalVolume','视频原音量',1],['fadeIn','配乐淡入（秒）',0],['fadeOut','配乐淡出（秒）',0]] as const).map(([key,label,value])=><label key={key} className="flex items-center justify-between">{label}<InputNumber aria-label={label} size="small" min={0} step={0.1} value={settings[key]??value} disabled={busy} onChange={v=>patch({[key]:v??value})}/></label>)}</div>}
        </div></details>}
        {multi && <div className="max-h-64 space-y-3 overflow-y-auto pr-1">
            {sources.map((source, index) => <div key={source.id} className="space-y-2 border-t pt-3" style={{ borderColor: ctx.theme.toolbar.border }}>
                <div className="flex items-center gap-2"><span className="text-xs opacity-60">{index + 1}</span><SourceSummary node={source} /><Tooltip title="上移"><Button size="small" type="text" icon={<ArrowUp size={14} />} aria-label={`上移 ${source.title}`} disabled={busy || index === 0} onClick={() => move(index, -1)} /></Tooltip><Tooltip title="下移"><Button size="small" type="text" icon={<ArrowDown size={14} />} aria-label={`下移 ${source.title}`} disabled={busy || index === sources.length - 1} onClick={() => move(index, 1)} /></Tooltip><Button style={{ color: ctx.theme.node.text }} type="text" size="small" aria-label={`移除 ${source.title}`} disabled={busy} icon={<X size={12} />} onClick={() => patch({ sourceIds: ids.filter(id => id !== source.id) })} /></div>
                {(tool === "concat" || tool === "compose") && <details className="text-xs"><summary className="cursor-pointer py-1">{tool === "concat" ? "调整截取范围（默认整段）" : "调整图层（默认原位置）"}</summary><div className="mt-2">
                {tool === "concat" ? <div className="flex flex-wrap items-center gap-2 text-xs"><span>截取（秒）</span><InputNumber size="small" min={0} step={0.1} placeholder="从头" aria-label={`${source.title} 起点`} value={settings.trims?.[source.id]?.start} disabled={busy} onChange={value => patch({ trims: { ...settings.trims, [source.id]: { ...settings.trims?.[source.id], start: value ?? undefined } } })} /><span>至</span><InputNumber size="small" min={0} step={0.1} placeholder="结尾" aria-label={`${source.title} 终点`} value={settings.trims?.[source.id]?.end} disabled={busy} onChange={value => patch({ trims: { ...settings.trims, [source.id]: { ...settings.trims?.[source.id], end: value ?? undefined } } })} /></div>
                    : <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                        {([['x', 'X 位置', 0], ['y', 'Y 位置', 0], ['scale', '缩放倍率', 1], ['opacity', '透明度', 1]] as const).map(([key, label, fallback]) => <label key={key} className="space-y-1 text-[11px]" style={{ color: ctx.theme.node.muted }}>{label}<InputNumber className="!w-full" size="small" aria-label={`${source.title} ${label}`} step={key === "opacity" || key === "scale" ? 0.1 : 1} min={key === "opacity" || key === "scale" ? 0 : undefined} max={key === "opacity" ? 1 : undefined} value={settings.layers?.[source.id]?.[key] ?? fallback} disabled={busy} onChange={value => patchLayer(source.id, { [key]: value ?? fallback })} /></label>)}
                        <label className="space-y-1 text-[11px]" style={{ color: ctx.theme.node.muted }}>混合<Select className="w-full" size="small" aria-label={`${source.title} 混合模式`} value={settings.layers?.[source.id]?.blend ?? "source-over"} disabled={busy} onChange={blend => patchLayer(source.id, { blend })} options={[{ value: "source-over", label: "正常" }, { value: "multiply", label: "正片叠底" }, { value: "screen", label: "滤色" }]} /></label>
                    </div>}
                </div></details>}
            </div>)}
        </div>}
        {!upscale && <p className="text-xs leading-relaxed" style={{ color: ctx.theme.node.muted }}>{tool === "compose" ? "从上到下依次叠放，第一张图决定输出画布的原始尺寸；超出画布的部分不输出。源图不变。"
            : tool === "concat" ? "保持原始尺寸；素材需具有相同尺寸、帧率和音轨结构。结果保存为新视频。"
            : tool === "videoSuperResolution" ? "支持 SDR 不透明视频，保持各帧时间位置，全部音轨转为 AAC。长视频处理耗时较长，可随时取消；结果另存为新视频节点。"
            : tool === "cutout" ? `${info.description}。模型已内置，离线运行，图片不上传。` : "全部在本机处理，保留原始素材。"}</p>}
        </div>
        <footer className="flex shrink-0 items-center justify-between border-t pt-2" style={{ borderColor: ctx.theme.toolbar.border }}>
            {upscale && processing ? <div className="mr-3 min-w-0 flex-1 text-xs" role="status" aria-live="polite">
                <span>{processing.stage}</span>
                {processing.progress !== undefined && <Progress percent={Math.round(processing.progress)} size="small" showInfo={false} />}
            </div> : <span className="text-xs" style={{ color: ctx.theme.node.muted }}>{upscale?.local ? "本地处理，不再计费" : "结果作为新节点保存"}</span>}
            {busy ? <Button style={{ color: ctx.theme.node.text }} type="text" onClick={() => ctx.processing?.cancel(ctx.node.id)}>取消处理</Button>
                : upscale?.locked && !upscale.local && (upscale.saved || upscale.output) ?
                    <Button style={{ color: ctx.theme.node.text }} type="text" icon={<ScanLine size={14} />} onClick={() => ctx.processing?.locate?.((upscale.saved || upscale.output)!.id)}>
                        {upscale.saved ? "查看精修图" : upscale.output?.metadata?.status === "success" ? "查看模型原图" : "查看原任务"}
                    </Button>
                : <Button style={{ color: ctx.theme.node.text }} type="text" icon={<Play size={14} />} disabled={upscale ? upscale.disabled : !ctx.processing || !sources.length} onClick={() => start(ctx)}>{upscale ? upscale.label : info.action}</Button>}
        </footer>
    </section>;
}

export const creatorToolsPlugin: CanvasPlugin = {
    id: "creator-tools", name: "本地创作工具", version: "1.0.0", description: "视频拉片、拼接与 AI 超采样，智能抠图、图层合成和图片超分；可选生图模型增强，保留源素材。",
    nodes: (Object.keys(creatorTools) as CreatorTool[]).map(tool => {
        const Icon = icons[tool];
        return { type: `creator-tools:${tool}`, title: creatorTools[tool].title, description: creatorTools[tool].description, icon: <Icon size={18} />, defaultSize: { width: 320, height: 190 }, defaultMetadata: { creatorSettings: {}, status: "idle" }, autoOpenPanel: true, renderOwnStatus: true, Content: CreatorContent, Panel: CreatorPanel,
            toolbar: ctx => [{ id: "creator-settings", title: "调整处理参数", label: "设置", icon: <Settings2 size={14} />, onClick: ctx.openPanel }] };
    }),
};
