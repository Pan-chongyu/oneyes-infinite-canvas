import { useEffect, useRef, useState } from 'react';
import { useStoredMediaPreview } from '@/hooks/use-stored-media-preview';
import { Film, Play } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export function VideoTaskThumbnail({ source: direct, storageKey, saved, name, onPreview, compact }: { source?: string; storageKey?: string; saved: boolean; name: string; onPreview: () => void; compact?: boolean }) {
    const { t } = useTranslation();
    const frame = useRef<HTMLButtonElement>(null);
    const [visible, setVisible] = useState(false);
    const [focused, setFocused] = useState(false);
    const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
    const { url: source, loading } = useStoredMediaPreview(direct, storageKey, visible || focused);
    useEffect(() => {
        if ((!direct && !storageKey) || !frame.current) return;
        const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
        observer.observe(frame.current);
        return () => observer.disconnect();
    }, [direct, storageKey]);
    const shape = 'relative grid aspect-video shrink-0 place-items-center overflow-hidden rounded-lg border bg-muted/55 ' + (compact ? 'w-16' : 'w-[84px] sm:w-28');
    const placeholder = <span className="flex flex-col items-center gap-0.5 text-[11px] leading-4 text-muted-foreground">
        <Film size={16} aria-hidden />
        {!compact && (saved ? source && status === 'loading' ? '读取画面中' : '暂无缩略图' : '暂无视频')}
    </span>;
    if (!source && !loading) return <div className={shape}>{placeholder}</div>;
    return <button ref={frame} type="button" disabled={status === 'error'} aria-label={t('videoWorkbench.previewVideo', { name })}
        className={shape + ' group cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 disabled:cursor-default'}
        onClick={onPreview} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
        {placeholder}
        {source && (visible || focused) && status !== 'error' && <video src={source + '#t=0.1'} muted playsInline preload="metadata" aria-hidden
            className={'pointer-events-none absolute inset-0 size-full bg-muted ' + (compact ? 'object-cover ' : 'object-contain ') + (status === 'ready' ? '' : 'opacity-0')}
            onLoadedData={() => setStatus('ready')} onError={() => setStatus('error')} />}
        {status === 'ready' && <span className="absolute end-1 bottom-1 grid size-6 place-items-center rounded-full border bg-background/90 text-foreground group-hover:bg-background motion-safe:transition-colors">
            <Play size={12} fill="currentColor" aria-hidden />
        </span>}
    </button>;
}
