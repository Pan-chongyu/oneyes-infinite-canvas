import { canvasThemes } from "@/lib/canvas-theme";
import { nodeBounds } from "@/lib/canvas/canvas-node-geometry";
import { useThemeStore } from "@/stores/use-theme-store";
import type { CanvasNodeData, ViewportTransform } from "@/types/canvas";

const SELECTION_PAD = 14;

export function CanvasSelectionOutline({ nodes, viewport }: { nodes: CanvasNodeData[]; viewport: ViewportTransform }) {
    const theme = canvasThemes[useThemeStore(state => state.theme)];
    if (nodes.length < 2) return null;
    const bounds = nodeBounds(nodes);
    const left = viewport.x + bounds.left * viewport.k - SELECTION_PAD;
    const top = viewport.y + bounds.top * viewport.k - SELECTION_PAD;
    const width = (bounds.right - bounds.left) * viewport.k + SELECTION_PAD * 2;
    const height = (bounds.bottom - bounds.top) * viewport.k + SELECTION_PAD * 2;

    return <svg aria-hidden="true" className="pointer-events-none absolute z-[65] overflow-visible" style={{ left, top, width, height }}>
        <rect x={1} y={1} width={Math.max(width - 2, 0)} height={Math.max(height - 2, 0)} rx={16} ry={16}
            fill={theme.canvas.selectionFill} stroke={theme.canvas.selectionStroke} strokeOpacity={0.55} strokeWidth={1.5}
            strokeDasharray="7 5" strokeLinecap="round" />
    </svg>;
}
