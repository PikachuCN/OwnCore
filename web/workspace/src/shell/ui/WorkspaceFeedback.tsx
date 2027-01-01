import { useId, type ComponentPropsWithRef, type ReactNode } from 'react';
import { WorkspaceIconButton, WorkspaceToolIcon } from './WorkspaceControls';

type AlertProps = Omit<ComponentPropsWithRef<'div'>, 'role'> & { 'data-testid'?: string } & (
  | { tone?: 'info' | 'success'; onDismiss: () => void; dismissLabel: string }
  | { tone: 'warning' | 'danger'; onDismiss?: never; dismissLabel?: never }
);

/** Persistent notices are controlled independently. A blocking condition has no dismiss action. */
export function WorkspaceAlert({ tone = 'info', onDismiss, dismissLabel, children, className = '', ...props }: AlertProps) {
  const blocking = tone === 'warning' || tone === 'danger';
  return <div {...props} className={`oc-alert ${className}`.trim()} data-tone={tone}
    role={blocking ? 'alert' : 'status'}>
    <WorkspaceToolIcon name={blocking ? 'warning' : tone === 'success' ? 'success' : 'info'} size={18} />
    <div className="oc-alert-content">{children}</div>
    {onDismiss && <WorkspaceIconButton label={dismissLabel}
      data-testid={props['data-testid'] && props['data-testid'] + '-close'} onClick={onDismiss}>
      <WorkspaceToolIcon name="close" />
    </WorkspaceIconButton>}
  </div>;
}

/** Non-live help. Reference its ID from the relevant fields or unavailable actions. */
export function WorkspaceFormHint({ className = '', ...props }: ComponentPropsWithRef<'span'>) {
  return <span {...props} className={`oc-form-hint ${className}`.trim()} />;
}

export function WorkspaceFormSection({ title, children, className = '', ...props }:
  ComponentPropsWithRef<'section'> & { title: string; children: ReactNode }) {
  const heading = useId();
  return <section {...props} className={`oc-form-section ${className}`.trim()} aria-labelledby={heading}>
    <h3 id={heading}>{title}</h3>
    {children}
  </section>;
}
