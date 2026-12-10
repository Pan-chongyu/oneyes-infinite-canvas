import { useId } from "react";
import { Input } from "antd";

export function VideoSourceField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
    const id = useId();
    return <div className="grid min-w-0 gap-1.5">
        <label htmlFor={id} className="font-medium">源视频链接</label>
        <Input id={id} type="url" value={value} onChange={event => onChange(event.target.value)}
            placeholder="粘贴可公开下载的视频链接" autoComplete="off" spellCheck={false} />
    </div>;
}
