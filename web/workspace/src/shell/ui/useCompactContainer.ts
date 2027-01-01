import { useLayoutEffect, useState, type RefObject } from 'react';

/** Watch the allocated width, including tree drags and sidebar changes without a window resize. */
export function useCompactContainer(ref: RefObject<HTMLElement | null>, below: number) {
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !below) return;
    const measure = () => { if (node.clientWidth) setCompact(node.clientWidth < below); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, below]);
  return below > 0 && compact;
}
