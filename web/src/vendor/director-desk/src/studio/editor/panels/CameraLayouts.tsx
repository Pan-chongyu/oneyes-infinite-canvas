import { useState } from "react";
import { Aperture } from "lucide-react";
import type { LayoutResult } from "../../../api/camera-layouts";
import { orbit, orbitParameters, type OrbitOptions } from "../../../layouts/orbit";
import { getSceneSummary } from "../schema/cameraLayouts";
import { useDirectorStore } from "../store/directorStore";
import { notify } from "../io/session";

export function CameraLayouts() {
    const [open, setOpen] = useState(false);
    const selected = useDirectorStore(state => state.selectedObjectIds);
    const project = useDirectorStore(state => state.project);
    const scene = open ? getSceneSummary(project, selected, "director") : null;
    return <div className="camera-layouts">
        <button type="button" className="save-action" aria-label="镜头布局" aria-expanded={open} onClick={() => setOpen(value => !value)}>
            <Aperture size={16} /><span>镜头布局</span>
        </button>
        {scene && <OrbitForm targets={scene.objects.filter(object => object.visible && object.focusTarget)} />}
    </div>;
}

function OrbitForm({ targets }: { targets: { id: string; name: string }[] }) {
    const [parameters, setParameters] = useState<Partial<OrbitOptions>>({ distance: 4, height: 1, count: 4 });
    const [preview, setPreview] = useState<LayoutResult | null>(null);
    const [message, setMessage] = useState("");
    const update = (patch: Partial<OrbitOptions>) => {
        setParameters(value => ({ ...value, ...patch }));
        setPreview(null);
        setMessage("");
    };
    async function run() {
        try {
            const current = useDirectorStore.getState();
            if (preview) {
                current.applyCameraLayout(preview);
                notify(`已添加 ${preview.shots.length} 个镜头`);
                setPreview(null);
                setMessage("");
                return;
            }
            const parsed = orbitParameters.safeParse(parameters);
            if (!parsed.success) { setMessage("请选择目标并填写有效的布局参数。"); return; }
            const scene = getSceneSummary(current.project, current.selectedObjectIds, "director");
            setPreview(await orbit.generate({ scene, parameters: parsed.data }, { signal: new AbortController().signal }));
        } catch { setMessage("镜头布局未完成，请检查目标和参数。"); }
    }
    return <section className="camera-layout-form" aria-label="环绕目标">
        <strong>环绕目标</strong>
        <label>目标对象<select className="ui-field" required value={parameters.targetObjectId ?? ""} onChange={event => update({ targetObjectId: event.currentTarget.value })}>
            <option value="">请选择目标</option>
            {targets.map(target => <option value={target.id} key={target.id}>{target.name}</option>)}
        </select></label>
        {([["distance", "距离"], ["height", "相对目标高度"], ["count", "镜头数量"]] as const).map(([field, label]) =>
            <label key={field}>{label}<input className="ui-field" type="number" required step={field === "count" ? 1 : "any"}
                min={field === "count" ? 1 : undefined} value={parameters[field] ?? ""}
                onChange={event => update({ [field]: event.currentTarget.value ? event.currentTarget.valueAsNumber : undefined })} /></label>)}
        <button className="top-bar-action-button" type="button" disabled={!targets.length} onClick={() => void run()}>{preview ? `添加 ${preview.shots.length} 个镜头` : "生成布局"}</button>
        {message && <span role="status">{message}</span>}
    </section>;
}
