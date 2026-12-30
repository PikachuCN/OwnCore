import type { WidgetCatalog, WidgetDefinition, WidgetSize } from './widgetRegistry';

export interface WidgetInstance extends WidgetSize {
  readonly id: string;
  readonly typeId: string;
  readonly version: number;
  readonly hidden: boolean;
  readonly choiceId?: string;
}

export interface Desktop {
  readonly desktopId: string;
  readonly items: readonly WidgetInstance[];
}

export type DesktopEdit =
  | { kind: 'add'; typeId: string; id: string }
  | { kind: 'swap'; id: string; target: string }
  | { kind: 'configure'; id: string; choiceId: string }
  | ({ kind: 'resize'; id: string } & WidgetSize)
  | { kind: 'show' | 'hide' | 'remove'; id: string };

function instance(type: WidgetDefinition, id: string): WidgetInstance {
  return {
    id, typeId: type.typeId, version: type.version, ...type.defaultSize,
    hidden: false, choiceId: type.choices?.[0]?.id,
  };
}

export function createDesktop(types: WidgetCatalog): Desktop {
  const defaults = [...types.values()].filter(type => type.defaultOrder !== undefined);
  defaults.sort((a, b) => a.defaultOrder! - b.defaultOrder!);
  return { desktopId: 'default', items: defaults.map(type => instance(type, 'default-' + type.typeId)) };
}

export function validateDesktop(board: Desktop, types: WidgetCatalog) {
  if (!board.desktopId.trim()) throw new Error('Invalid desktop ID');
  const seen = new Set<string>();
  for (const item of board.items) {
    if (seen.has(item.id)) throw new Error('Duplicate widget instance');
    seen.add(item.id);
    const type = types.get(item.typeId);
    if (!item.id.trim() || !type || item.version !== type.version || typeof item.hidden !== 'boolean' ||
      !type.widths.includes(item.width) || !type.heights.includes(item.height) ||
      (type.choices ? !type.choices.some(c => c.id === item.choiceId) : item.choiceId !== undefined)) {
      throw new Error('Invalid widget instance');
    }
  }
}

export function editDesktop(board: Desktop, types: WidgetCatalog, edit: DesktopEdit): Desktop {
  validateDesktop(board, types);
  const items = [...board.items];
  const index = items.findIndex(item => item.id === edit.id);
  if (edit.kind === 'add') {
    const type = types.get(edit.typeId);
    if (!type) throw new Error('Unavailable widget');
    items.push(instance(type, edit.id));
  } else {
    const item = items[index];
    if (!item) throw new Error('Unknown widget instance');
    switch (edit.kind) {
      case 'swap': {
        const other = items.findIndex(i => i.id === edit.target);
        if (other < 0 || item.hidden || items[other]!.hidden) throw new Error('Invalid swap');
        items[index] = items[other]!;
        items[other] = item;
        break;
      }
      case 'resize': items[index] = { ...item, width: edit.width, height: edit.height }; break;
      case 'configure': items[index] = { ...item, choiceId: edit.choiceId }; break;
      case 'hide':
      case 'show': items[index] = { ...item, hidden: edit.kind === 'hide' }; break;
      case 'remove': items.splice(index, 1); break;
    }
  }
  const next = { ...board, items };
  validateDesktop(next, types);
  return next;
}

// Each column records its first free row. Never backfill before the last top-left
// corner: DOM order, keyboard moves and visual reading order must stay identical.
export function placeWidgets(board: Desktop, types: WidgetCatalog, columns: 1 | 2 | 4) {
  if (![1, 2, 4].includes(columns)) throw new Error('Invalid column count');
  validateDesktop(board, types);
  const free = Array<number>(columns).fill(0);
  let row = 0;
  let column = 0;
  return board.items.filter(item => !item.hidden).map(item => {
    const limit = columns === 2 ? types.get(item.typeId)!.tabletMaxWidth ?? columns : columns;
    const width = Math.min(limit, item.width);
    for (;;) {
      if (column + width > columns) {
        column = 0;
        row++;
      }
      if (free.slice(column, column + width).every(next => next <= row)) break;
      column++;
    }
    const box = { ...item, width, row, column };
    free.fill(row + item.height, column, column + width);
    column += width;
    return box;
  });
}
