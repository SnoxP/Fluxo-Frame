import React from 'react';
import { Film, GripVertical } from 'lucide-react';
import type { ActivePointerDragPreview } from '../hooks/usePointerGridDrag';

interface DragPreviewOverlayProps {
  preview: ActivePointerDragPreview | null;
}

export const DragPreviewOverlay: React.FC<DragPreviewOverlayProps> = ({ preview }) => {
  if (!preview) return null;

  const width = Math.min(260, Math.max(170, preview.width));
  const left = Math.max(8, Math.min(window.innerWidth - width - 8, preview.pointerX - width / 2));
  const top = Math.max(8, Math.min(window.innerHeight - 64, preview.pointerY - 26));

  return (
    <div
      aria-hidden="true"
      style={{ transform: `translate3d(${left}px, ${top}px, 0)`, width }}
      className="pointer-events-none fixed left-0 top-0 z-[90] flex items-center gap-2.5 rounded-xl border border-indigo-400/70 bg-[#0D142B]/95 p-2 shadow-[0_18px_42px_-10px_rgba(15,23,42,0.95),0_0_24px_-4px_rgba(99,102,241,0.55)] backdrop-blur-md"
    >
      <div className="h-10 w-16 shrink-0 overflow-hidden rounded-lg border border-indigo-300/20 bg-[#060916] flex items-center justify-center">
        {preview.thumbUrl ? (
          <img
            src={preview.thumbUrl}
            alt=""
            referrerPolicy="no-referrer"
            className="h-full w-full object-cover"
          />
        ) : (
          <Film className="h-4 w-4 text-indigo-300/55" />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-semibold text-white">{preview.label}</p>
        <p className="mt-0.5 text-[10px] font-medium text-indigo-300">Movendo posição...</p>
      </div>
      <GripVertical className="h-4 w-4 shrink-0 text-indigo-300/80" />
    </div>
  );
};
