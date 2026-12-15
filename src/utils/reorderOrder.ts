export function readOrderFromStorage(storageKey: string): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of parsed) {
      if (typeof entry === 'string' && entry.length > 0 && !seen.has(entry)) {
        seen.add(entry);
        out.push(entry);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function writeOrderToStorage(storageKey: string, ids: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(ids));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

/**
 * Merges the active item IDs with a previously saved custom order.
 * - Any newly added IDs (present in `currentIds` but absent from `savedOrderIds`)
 *   are placed at the top in their `currentIds` order.
 * - Existing IDs preserve their relative order from `savedOrderIds`.
 * - Deleted IDs no longer in `currentIds` are omitted cleanly.
 */
export function mergeOrderedIds(currentIds: string[], savedOrderIds: string[]): string[] {
  if (currentIds.length === 0) return [];
  if (savedOrderIds.length === 0) return [...currentIds];

  const currentSet = new Set(currentIds);
  const savedSet = new Set<string>();
  const keptSaved: string[] = [];

  for (const id of savedOrderIds) {
    if (currentSet.has(id) && !savedSet.has(id)) {
      savedSet.add(id);
      keptSaved.push(id);
    }
  }

  const newlyAdded: string[] = [];
  const seenNew = new Set<string>();
  for (const id of currentIds) {
    if (!savedSet.has(id) && !seenNew.has(id)) {
      seenNew.add(id);
      newlyAdded.push(id);
    }
  }

  return [...newlyAdded, ...keptSaved];
}

/**
 * Moves `fromId` to the slot of `toId` within `visibleIds`, then maps the
 * resulting visible order back into the full `allIds` array without disturbing
 * the positions of hidden items.
 */
export function reorderSubsetIds(
  allIds: string[],
  visibleIds: string[],
  fromId: string,
  toId: string
): string[] {
  if (!fromId || !toId || fromId === toId) return allIds;

  const fromVisibleIdx = visibleIds.indexOf(fromId);
  const toVisibleIdx = visibleIds.indexOf(toId);
  if (fromVisibleIdx === -1 || toVisibleIdx === -1) return allIds;

  const nextVisible = [...visibleIds];
  const [moved] = nextVisible.splice(fromVisibleIdx, 1);
  nextVisible.splice(toVisibleIdx, 0, moved);

  const visibleSet = new Set(visibleIds);
  const slotIndices: number[] = [];
  for (let i = 0; i < allIds.length; i += 1) {
    if (visibleSet.has(allIds[i])) {
      slotIndices.push(i);
    }
  }

  if (slotIndices.length !== nextVisible.length) {
    return allIds;
  }

  const nextAll = [...allIds];
  for (let k = 0; k < slotIndices.length; k += 1) {
    nextAll[slotIndices[k]] = nextVisible[k];
  }
  return nextAll;
}

export function moveItemByOffset(
  allIds: string[],
  visibleIds: string[],
  itemId: string,
  offset: number
): string[] {
  const currIdx = visibleIds.indexOf(itemId);
  if (currIdx === -1 || offset === 0) return allIds;
  const targetIdx = Math.max(0, Math.min(visibleIds.length - 1, currIdx + offset));
  if (targetIdx === currIdx) return allIds;
  return reorderSubsetIds(allIds, visibleIds, itemId, visibleIds[targetIdx]);
}

/**
 * Computes smooth quadratic vertical auto-scroll velocity (px/frame) when a
 * pointer approaches the top or bottom edge of a scrollable container.
 */
export function computeEdgeAutoScrollDelta(
  pointerY: number,
  containerTop: number,
  containerBottom: number,
  edgePx = 68,
  maxSpeedPx = 18
): number {
  const height = containerBottom - containerTop;
  if (height <= 0) return 0;

  const effectiveEdge = Math.min(edgePx, Math.max(24, height * 0.26));
  const topThreshold = containerTop + effectiveEdge;
  const bottomThreshold = containerBottom - effectiveEdge;

  if (pointerY < topThreshold) {
    const ratio = Math.min(1, Math.max(0, (topThreshold - pointerY) / effectiveEdge));
    return -Math.max(1.5, Math.round(ratio * ratio * maxSpeedPx * 10) / 10);
  }
  if (pointerY > bottomThreshold) {
    const ratio = Math.min(1, Math.max(0, (pointerY - bottomThreshold) / effectiveEdge));
    return Math.max(1.5, Math.round(ratio * ratio * maxSpeedPx * 10) / 10);
  }
  return 0;
}
