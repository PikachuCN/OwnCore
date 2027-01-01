import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { popoverHost, trackPopover } from './popoverPosition';

type Anchor = RefObject<HTMLElement | null>;

interface Props {
  anchor: Anchor;
  trigger: Anchor;
  id: string;
  label: string;
  testId?: string;
  className?: string;
  onDismiss: () => void;
  children: ReactNode;
}

/** Mount while open. The caller controls initial focus and completion.
 * Escape returns to the trigger. Outside interactions keep their own focus and default action. */
export function WorkspacePopover({ anchor, trigger, id, label, testId, className, onDismiss, children }: Props) {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const button = trigger.current;
    if (!button || !anchor.current || !panel.current) return;
    return trackPopover(button, anchor.current, panel.current, onDismiss, {
      onEscape: () => { onDismiss(); button.focus({ preventScroll: true }); },
    });
  }, [anchor, trigger, onDismiss]);

  return trigger.current && createPortal(
    <div ref={panel} role="dialog" aria-label={label} id={id} className={'oc-popover ' + (className ?? '')}
      data-testid={testId}>{children}</div>,
    popoverHost(trigger.current),
  );
}
