import { useEffect, useRef, useState, type PointerEvent } from 'react';
import type { Desktop, DesktopEdit, WidgetInstance } from './layout';
import type { WidgetCatalog } from './widgetRegistry';

interface Gesture {
  item: WidgetInstance;
  mode: 'move' | 'size';
  pointer: number;
  startX: number;
  startY: number;
  columnStep: number;
  rowStep: number;
}

interface Preview {
  id: string;
  x: number;
  y: number;
  change?: Extract<DesktopEdit, { kind: 'swap' | 'resize' }>;
}

function nearest(values: readonly number[], target: number) {
  return values.reduce((best, n) => Math.abs(n - target) < Math.abs(best - target) ? n : best);
}

// Capture is limited to the two handles. A swipe on the rest of a tile still scrolls.
// Preview until release, so a canceled pointer or a breakpoint change cannot edit the draft.
export function useGridGesture(
  board: Desktop, types: WidgetCatalog, columns: number, edit: (change: DesktopEdit) => void,
) {
  const active = useRef<Gesture | null>(null);
  const [preview, setPreview] = useState<Preview>();
  const grid = useRef<HTMLDivElement>(null);
  const cancel = () => {
    active.current = null;
    setPreview(undefined);
  };
  useEffect(() => {
    cancel();
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && active.current) {
        event.preventDefault();
        cancel();
      }
    };
    window.addEventListener('keydown', escape);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('keydown', escape);
      window.removeEventListener('blur', cancel);
    };
  }, [board, columns]);

  function begin(event: PointerEvent<HTMLButtonElement>, item: WidgetInstance, mode: Gesture['mode']) {
    if (!event.isPrimary || event.button !== 0 || !grid.current || active.current) return;
    const style = getComputedStyle(grid.current);
    const gap = parseFloat(style.columnGap);
    event.currentTarget.setPointerCapture(event.pointerId);
    active.current = {
      item, mode, pointer: event.pointerId, startX: event.clientX, startY: event.clientY,
      columnStep: (grid.current.clientWidth + gap) / columns,
      rowStep: parseFloat(style.getPropertyValue('--widget-row')) + parseFloat(style.rowGap),
    };
  }

  function project(g: Gesture, x: number, y: number): Preview {
    const { id, width, height, typeId } = g.item;
    const next: Preview = { id, x, y };
    if (g.mode === 'move') {
      const hit = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-instance]');
      const target = hit?.dataset.instance;
      if (hit && grid.current?.contains(hit) && target && target !== id) {
        next.change = { kind: 'swap', id, target };
      }
    } else {
      const type = types.get(typeId)!;
      next.change = {
        kind: 'resize', id,
        width: columns === 4 ? nearest(type.widths, width + (x - g.startX) / g.columnStep) : width,
        height: nearest(type.heights, height + (y - g.startY) / g.rowStep),
      };
    }
    return next;
  }

  useEffect(() => {
    if (!preview || active.current?.mode !== 'move') return;
    const { x, y } = preview;
    const delta = y < 140 ? -12 : y > window.innerHeight - 74 ? 12 : 0;
    if (!delta) return;
    const frame = requestAnimationFrame(() => {
      if (!active.current) return;
      const before = window.scrollY;
      window.scrollBy(0, delta);
      if (window.scrollY !== before) setPreview(project(active.current, x, y));
    });
    return () => cancelAnimationFrame(frame);
  }, [preview]);

  const handlers = {
    onPointerMove(event: PointerEvent) {
      const g = active.current;
      if (g?.pointer !== event.pointerId) return;
      if (!preview && Math.hypot(event.clientX - g.startX, event.clientY - g.startY) < 5) return;
      setPreview(project(g, event.clientX, event.clientY));
    },
    onPointerUp(event: PointerEvent) {
      const g = active.current;
      if (g?.pointer !== event.pointerId) return;
      const { change } = project(g, event.clientX, event.clientY);
      cancel();
      if (!change || (change.kind === 'resize' &&
        change.width === g.item.width && change.height === g.item.height)) return;
      edit(change);
    },
    onLostPointerCapture(event: PointerEvent) {
      if (active.current?.pointer === event.pointerId) cancel();
    },
    onPointerCancel(event: PointerEvent) {
      if (active.current?.pointer === event.pointerId) cancel();
    },
  };
  return { grid, begin, preview, handlers };
}
