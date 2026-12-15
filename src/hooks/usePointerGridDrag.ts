import { useCallback, useEffect, useRef, useState } from 'react';
import { computeEdgeAutoScrollDelta } from '../utils/reorderOrder';

export interface ActivePointerDragPreview {
  id: string;
  label: string;
  thumbUrl?: string;
  pointerX: number;
  pointerY: number;
  width: number;
}

interface UsePointerGridDragOptions {
  /** Optional fallback ref to the container holding `[data-drag-item-id]` elements. */
  containerRef?: React.RefObject<HTMLElement | null>;
  /** Called continuously when the dragged item moves onto another card slot. */
  onReorder: (fromId: string, toId: string) => void;
  /** Optional arrow-key movement callback for keyboard accessibility on handles. */
  onStepMove?: (itemId: string, delta: -1 | 1) => void;
}

function findNearestVerticalScrollContainer(startEl: HTMLElement | null): HTMLElement | Window {
  if (typeof window === 'undefined') {
    return {} as Window;
  }
  let current: HTMLElement | null = startEl;
  while (current && current !== document.body && current !== document.documentElement) {
    const style = window.getComputedStyle(current);
    const overflowY = style.overflowY;
    const isScrollable =
      (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
      current.scrollHeight > current.clientHeight + 2;
    if (isScrollable) {
      return current;
    }
    current = current.parentElement;
  }
  return window;
}

function getScrollBounds(scrollTarget: HTMLElement | Window): {
  top: number;
  bottom: number;
  canScrollUp: boolean;
  canScrollDown: boolean;
} {
  if (scrollTarget === window) {
    const docEl = document.scrollingElement || document.documentElement;
    const scrollTop = window.scrollY ?? docEl.scrollTop ?? 0;
    const viewHeight = window.innerHeight;
    const maxScroll = Math.max(0, docEl.scrollHeight - viewHeight);
    return {
      top: 0,
      bottom: viewHeight,
      canScrollUp: scrollTop > 1,
      canScrollDown: scrollTop < maxScroll - 1,
    };
  }
  const el = scrollTarget as HTMLElement;
  const rect = el.getBoundingClientRect();
  return {
    top: rect.top,
    bottom: rect.bottom,
    canScrollUp: el.scrollTop > 1,
    canScrollDown: el.scrollTop < el.scrollHeight - el.clientHeight - 1,
  };
}

function applyScrollDelta(scrollTarget: HTMLElement | Window, deltaY: number): void {
  if (deltaY === 0) return;
  if (scrollTarget === window) {
    window.scrollBy({ top: deltaY, behavior: 'instant' as ScrollBehavior });
  } else {
    (scrollTarget as HTMLElement).scrollTop += deltaY;
  }
}

function findTargetCardIdAtPoint(
  container: HTMLElement,
  scrollTarget: HTMLElement | Window,
  clientX: number,
  clientY: number
): string | null {
  const directEl = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
  const directCard = directEl?.closest<HTMLElement>('[data-drag-item-id]');
  if (directCard && container.contains(directCard)) {
    return directCard.getAttribute('data-drag-item-id');
  }

  // Clamp coordinates into the visible scroll viewport & container X-span so
  // edge auto-scrolling and grid gaps still resolve the nearest card cleanly.
  const containerRect = container.getBoundingClientRect();
  const scrollBounds = getScrollBounds(scrollTarget);
  const visTop = Math.max(0, scrollBounds.top, containerRect.top) + 8;
  const visBottom = Math.min(window.innerHeight - 1, scrollBounds.bottom, containerRect.bottom) - 8;
  const visLeft = Math.max(0, containerRect.left) + 8;
  const visRight = Math.min(window.innerWidth - 1, containerRect.right) - 8;

  if (visBottom < visTop || visRight < visLeft) {
    return null;
  }

  const probeX = Math.max(visLeft, Math.min(visRight, clientX));
  const probeY = Math.max(visTop, Math.min(visBottom, clientY));

  const clampedEl = document.elementFromPoint(probeX, probeY) as HTMLElement | null;
  const clampedCard = clampedEl?.closest<HTMLElement>('[data-drag-item-id]');
  if (clampedCard && container.contains(clampedCard)) {
    return clampedCard.getAttribute('data-drag-item-id');
  }

  const cards = container.querySelectorAll<HTMLElement>('[data-drag-item-id]');
  let bestId: string | null = null;
  let bestDist = Infinity;
  for (const card of cards) {
    const r = card.getBoundingClientRect();
    const dx = probeX < r.left ? r.left - probeX : probeX > r.right ? probeX - r.right : 0;
    const dy = probeY < r.top ? r.top - probeY : probeY > r.bottom ? probeY - r.bottom : 0;
    const dist = dx * dx + dy * dy;
    if (dist === 0) {
      return card.getAttribute('data-drag-item-id');
    }
    if (dist < bestDist && dist <= 32 * 32) {
      bestDist = dist;
      bestId = card.getAttribute('data-drag-item-id');
    }
  }
  return bestId;
}

export function usePointerGridDrag({
  containerRef,
  onReorder,
  onStepMove,
}: UsePointerGridDragOptions) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragPreview, setDragPreview] = useState<ActivePointerDragPreview | null>(null);

  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;

  const dragSessionRef = useRef<{
    id: string;
    label: string;
    thumbUrl?: string;
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    cardWidth: number;
    activated: boolean;
    container: HTMLElement | null;
    scrollTarget: HTMLElement | Window;
    lastSwapAt: number;
    lastSwapTargetId: string | null;
    lastSwapX: number;
    lastSwapY: number;
  } | null>(null);

  const rafIdRef = useRef<number | null>(null);

  const hitTestAndReorder = useCallback(
    (clientX: number, clientY: number) => {
      const session = dragSessionRef.current;
      const container = session?.container ?? containerRef?.current ?? null;
      if (!session || !session.activated || !container) return;

      const targetId = findTargetCardIdAtPoint(
        container,
        session.scrollTarget,
        clientX,
        clientY
      );
      if (!targetId || targetId === session.id) return;

      const now = performance.now();
      const movedSinceSwap = Math.hypot(clientX - session.lastSwapX, clientY - session.lastSwapY);
      if (
        session.lastSwapTargetId === targetId &&
        now - session.lastSwapAt < 140 &&
        movedSinceSwap < 12
      ) {
        return;
      }

      session.lastSwapAt = now;
      session.lastSwapTargetId = targetId;
      session.lastSwapX = clientX;
      session.lastSwapY = clientY;
      onReorderRef.current(session.id, targetId);
    },
    [containerRef]
  );

  const stopDrag = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    dragSessionRef.current = null;
    setDraggingId(null);
    setDragPreview(null);
    if (typeof document !== 'undefined') {
      document.body.classList.remove('select-none');
    }
  }, []);

  useEffect(() => {
    if (!draggingId) return;

    const tickAutoScroll = () => {
      const session = dragSessionRef.current;
      if (!session || !session.activated) {
        rafIdRef.current = null;
        return;
      }

      const bounds = getScrollBounds(session.scrollTarget);
      const delta = computeEdgeAutoScrollDelta(session.lastY, bounds.top, bounds.bottom);
      const canMove = (delta < 0 && bounds.canScrollUp) || (delta > 0 && bounds.canScrollDown);

      if (delta !== 0 && canMove) {
        applyScrollDelta(session.scrollTarget, delta);
        hitTestAndReorder(session.lastX, session.lastY);
      }

      rafIdRef.current = requestAnimationFrame(tickAutoScroll);
    };

    rafIdRef.current = requestAnimationFrame(tickAutoScroll);
    return () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [draggingId, hitTestAndReorder]);

  useEffect(() => {
    const handlePointerMove = (e: PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session || e.pointerId !== session.pointerId) return;

      session.lastX = e.clientX;
      session.lastY = e.clientY;

      if (!session.activated) {
        const dist = Math.hypot(e.clientX - session.startX, e.clientY - session.startY);
        if (dist < 4) return;
        session.activated = true;
        document.body.classList.add('select-none');
        setDraggingId(session.id);
      }

      setDragPreview({
        id: session.id,
        label: session.label,
        thumbUrl: session.thumbUrl,
        pointerX: e.clientX,
        pointerY: e.clientY,
        width: session.cardWidth,
      });

      hitTestAndReorder(e.clientX, e.clientY);
    };

    const handlePointerFinish = (e: PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session || e.pointerId !== session.pointerId) return;
      stopDrag();
    };

    const handleScrollOrWheel = () => {
      const session = dragSessionRef.current;
      if (!session || !session.activated) return;
      hitTestAndReorder(session.lastX, session.lastY);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && dragSessionRef.current) {
        stopDrag();
      }
    };

    const handleBlur = () => {
      if (dragSessionRef.current) {
        stopDrag();
      }
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerFinish);
    window.addEventListener('pointercancel', handlePointerFinish);
    window.addEventListener('scroll', handleScrollOrWheel, { capture: true, passive: true });
    window.addEventListener('wheel', handleScrollOrWheel, { passive: true });
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('blur', handleBlur);

    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerFinish);
      window.removeEventListener('pointercancel', handlePointerFinish);
      window.removeEventListener('scroll', handleScrollOrWheel, { capture: true });
      window.removeEventListener('wheel', handleScrollOrWheel);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('blur', handleBlur);
    };
  }, [hitTestAndReorder, stopDrag]);

  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
      }
      if (typeof document !== 'undefined') {
        document.body.classList.remove('select-none');
      }
    };
  }, []);

  const getHandleProps = useCallback(
    (item: { id: string; label: string; thumbUrl?: string }) => ({
      onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.stopPropagation();

        const cardEl = e.currentTarget.closest<HTMLElement>('[data-drag-item-id]');
        const containerEl =
          e.currentTarget.closest<HTMLElement>('[data-drag-container]') ??
          containerRef?.current ??
          null;
        const rect = cardEl?.getBoundingClientRect();
        const scrollTarget = findNearestVerticalScrollContainer(containerEl);

        dragSessionRef.current = {
          id: item.id,
          label: item.label,
          thumbUrl: item.thumbUrl,
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          lastX: e.clientX,
          lastY: e.clientY,
          cardWidth: rect ? Math.min(260, Math.max(150, Math.round(rect.width))) : 220,
          activated: false,
          container: containerEl,
          scrollTarget,
          lastSwapAt: 0,
          lastSwapTargetId: null,
          lastSwapX: e.clientX,
          lastSwapY: e.clientY,
        };
      },
      onClick: (e: React.MouseEvent<HTMLElement>) => {
        e.preventDefault();
        e.stopPropagation();
      },
      onContextMenu: (e: React.MouseEvent<HTMLElement>) => {
        e.preventDefault();
      },
      onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
        if (!onStepMove) return;
        if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
          e.preventDefault();
          e.stopPropagation();
          onStepMove(item.id, -1);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
          e.preventDefault();
          e.stopPropagation();
          onStepMove(item.id, 1);
        }
      },
    }),
    [containerRef, onStepMove]
  );

  return {
    draggingId,
    dragPreview,
    getHandleProps,
  };
}
