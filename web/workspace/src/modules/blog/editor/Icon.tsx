const strokes = {
  settings: 'M3 6h5m4 0h9M3 12h10m4 0h4M3 18h3m4 0h11M8 4h4v4H8zM13 10h4v4h-4zM6 16h4v4H6z',
  blocks: 'M4 6h8M4 12h6M4 18h4M12 15l8-9 2 2-8 9-4 1z',
  preview: 'M3 5q4-2 9 1 5-3 9-1v14q-4-2-9 1-5-3-9-1zM12 6v14',
  source: 'M7 7l-5 5 5 5M17 7l5 5-5 5M14 4l-4 16',
  focus: 'M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5',
  exit: 'M9 4v5H4m16 0h-5V4M4 15h5v5m6 0v-5h5',
  history: 'M3 10a9 9 0 1 1 1 7M3 5v5h5M12 7v5l3 2',
  undo: 'M8 5l-5 5 5 5M4 10h10q7 0 7 8',
  redo: 'M16 5l5 5-5 5M20 10H10q-7 0-7 8',
  plus: 'M5 12h14M12 5v14',
  up: 'M5 11l7-7 7 7M12 4v16',
  down: 'M5 13l7 7 7-7M12 4v16',
  link: 'M10 14l4-4m-4-2 3-3a4.2 4.2 0 0 1 6 6l-3 3m-2 2-3 3a4.2 4.2 0 0 1-6-6l3-3',
  remove: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  close: 'M6 6l12 12M18 6 6 18',
  check: 'M5 12l4 4L19 6',
  grip: 'M9 5v.1M15 5v.1M9 12v.1M15 12v.1M9 19v.1M15 19v.1',
};

export function Icon({ name }: { name: keyof typeof strokes }) {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={name === 'grip' ? 3.2 : 1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={strokes[name]} />
  </svg>;
}
