import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeEdgeAutoScrollDelta,
  mergeOrderedIds,
  moveItemByOffset,
  reorderSubsetIds,
} from './reorderOrder';

test('mergeOrderedIds keeps saved order, prepends new items, and drops deleted items', () => {
  const current = ['d', 'c', 'b', 'a'];
  const saved = ['a', 'c', 'deleted_id'];

  assert.deepEqual(mergeOrderedIds(current, saved), ['d', 'b', 'a', 'c']);
  assert.deepEqual(mergeOrderedIds(current, []), ['d', 'c', 'b', 'a']);
  assert.deepEqual(mergeOrderedIds([], saved), []);
});

test('reorderSubsetIds reorders visible items while keeping hidden items in place', () => {
  const all = ['a', 'b', 'c', 'd', 'e'];
  const visible = ['a', 'c', 'e'];

  // Move 'a' to 'e' slot within visible -> visible becomes ['c', 'e', 'a']
  const movedForward = reorderSubsetIds(all, visible, 'a', 'e');
  assert.deepEqual(movedForward, ['c', 'b', 'e', 'd', 'a']);

  // Move 'e' back to 'a' slot
  const movedBackward = reorderSubsetIds(all, visible, 'e', 'a');
  assert.deepEqual(movedBackward, ['e', 'b', 'a', 'd', 'c']);

  // No-op when dragging onto self or missing ID
  assert.equal(reorderSubsetIds(all, visible, 'a', 'a'), all);
  assert.equal(reorderSubsetIds(all, visible, 'a', 'missing'), all);
});

test('moveItemByOffset shifts an item up or down cleanly with boundary clamping', () => {
  const all = ['v1', 'v2', 'v3', 'v4'];
  assert.deepEqual(moveItemByOffset(all, all, 'v2', -1), ['v2', 'v1', 'v3', 'v4']);
  assert.deepEqual(moveItemByOffset(all, all, 'v2', 1), ['v1', 'v3', 'v2', 'v4']);
  assert.equal(moveItemByOffset(all, all, 'v1', -1), all);
  assert.equal(moveItemByOffset(all, all, 'v4', 1), all);
});

test('computeEdgeAutoScrollDelta scrolls smoothly near top/bottom edges and is zero in middle', () => {
  assert.equal(computeEdgeAutoScrollDelta(300, 100, 600), 0);

  const upNearTop = computeEdgeAutoScrollDelta(110, 100, 600);
  const upAboveTop = computeEdgeAutoScrollDelta(50, 100, 600);
  assert.ok(upNearTop < 0);
  assert.ok(upAboveTop <= upNearTop);

  const downNearBottom = computeEdgeAutoScrollDelta(590, 100, 600);
  const downBelowBottom = computeEdgeAutoScrollDelta(650, 100, 600);
  assert.ok(downNearBottom > 0);
  assert.ok(downBelowBottom >= downNearBottom);
});
