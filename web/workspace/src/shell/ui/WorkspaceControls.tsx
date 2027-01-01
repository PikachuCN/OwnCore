import type { ComponentPropsWithRef, ReactNode } from 'react';
import type { WorkspaceNavIconId } from '../navigationTree';
import { WorkspaceNavIcon } from '../WorkspaceIcons';

const variants = {
  primary: 'oc-btn oc-btn-primary',
  secondary: 'oc-btn',
  text: 'oc-text-link-btn',
  danger: 'oc-btn oc-btn-danger',
};
type ButtonProps = ComponentPropsWithRef<'button'> & {
  variant?: keyof typeof variants;
  busy?: boolean;
};

/** Native submit, form, ref and keyboard semantics. The caller supplies localized progress text. */
export function WorkspaceButton({ variant = 'secondary', busy, disabled, className = '', ...props }: ButtonProps) {
  return <button type="button" {...props} className={`${variants[variant]} ${className}`.trim()}
    aria-busy={busy} disabled={busy || disabled} />;
}

export function WorkspaceIconButton({ label, className = '', ...props }: ComponentPropsWithRef<'button'> & { label: string }) {
  return <button type="button" {...props} aria-label={label} title={label} className={`oc-icon-button ${className}`.trim()} />;
}

const paths = {
  success: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M7 12l3.5 3.5 6.5-7',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 11v6m0-10v.1',
  warning: 'M12 3 1.5 21h21L12 3ZM12 10v4m0 3v.1',
  plus: 'M12 5v14M5 12h14',
  refresh: 'M20 5v6h-6M20 11a8.3 8.3 0 1 0-1.3 6',
  folderPlus: 'M3 7V5h7l2 2h8a1 1 0 0 1 1 1v11H3V7Zm9 3v6m-3-3h6',
  back: 'M20 12H4m7-7-7 7 7 7',
  forward: 'M4 12h16m-7-7 7 7-7 7',
  up: 'M12 20V4m-7 7 7-7 7 7',
  tree: 'M3 4h18v16H3zM9 4v16m4-11h4m-4 5h4',
  more: 'M5 12h.1m6.9 0h.1m6.9 0h.1',
  close: 'm6 6 12 12M18 6 6 18',
  filter: 'M3 6h18M6 12h12m-9 6h6',
  motion: 'M4 7h6m-8 5h5m-3 5h6M11 12a5 5 0 1 0 10 0 5 5 0 1 0-10 0',
  lock: 'M7 10V8a5 5 0 0 1 10 0v2M5 10h14v11H5zM12 14v3',
  chevron: 'm9 5 7 7-7 7',
  stack: 'M6 3h13a2 2 0 0 1 2 2v12H8a2 2 0 0 1-2-2V3Zm4 5h7m-7 4h4M3 7v12a2 2 0 0 0 2 2h12',
  tray: 'M3 13 6 5h12l3 8v6H3v-6Zm0 0h5l2 3h4l2-3h5',
  resize: 'M3 12h18m-4-4 4 4-4 4M7 8l-4 4 4 4',
} as const;

export function WorkspaceToolIcon({ name, size = 16 }: { name: keyof typeof paths; size?: number }) {
  return <svg aria-hidden="true" data-icon-kind={name} width={size} height={size} viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth={name === 'more' ? 4 : 1.8} strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />
  </svg>;
}

export function WorkspaceModuleIcon({ icon = 'plugin', className = '', children }: {
  icon?: WorkspaceNavIconId; className?: string; children?: ReactNode;
}) {
  return <span className={`oc-module-icon ${className}`.trim()} data-icon={icon} aria-hidden="true">
    <WorkspaceNavIcon icon={icon} />{children}
  </span>;
}

export function WorkspaceStatus({ tone = 'neutral', children }: {
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'; children: ReactNode;
}) {
  return <span className="oc-status-badge" data-tone={tone}>{children}</span>;
}

export function WorkspacePageHeader({ title, description, children, className = '', titleRef }: {
  titleRef?: ComponentPropsWithRef<'h1'>['ref'];
  title: string; description?: ReactNode; children?: ReactNode; className?: string;
}) {
  return <header className={`oc-page-heading-row oc-page-header ${className}`.trim()}>
    <div className="oc-page-heading">
      <h1 className="oc-page-serif-title" ref={titleRef} tabIndex={titleRef ? -1 : undefined}>{title}</h1>
      {description && <p className="oc-muted">{description}</p>}
    </div>
    {children}
  </header>;
}

export function WorkspaceFilterBar({ label, children, className = '' }: {
  label: string; children: ReactNode; className?: string;
}) {
  return <div className={`oc-filter-bar oc-filter-controls ${className}`.trim()} role="group" aria-label={label}>{children}</div>;
}

export function WorkspaceSearch({ ref, label, placeholder = label, testId, value, onChange, maxLength }: {
  ref?: ComponentPropsWithRef<'input'>['ref'];
  label: string; placeholder?: string; testId?: string; value: string; onChange: (value: string) => void; maxLength?: number;
}) {
  return <label className="oc-search-field">
    <WorkspaceNavIcon icon="search" />
    <input ref={ref} type="search" value={value} autoComplete="off" maxLength={maxLength} data-testid={testId}
      aria-label={label} placeholder={placeholder} onChange={event => onChange(event.target.value)} />
  </label>;
}

export function WorkspaceResult({ kind, message, testId, children, icon }: {
  kind: 'empty' | 'loading' | 'error'; message: string; testId?: string; children?: ReactNode; icon?: ReactNode;
}) {
  return <div className="oc-result" data-kind={kind} data-testid={testId} data-oc-blank={kind === 'empty' || undefined}
    role={kind === 'error' ? 'alert' : 'status'}>
    {icon && <span className="oc-result-mark" aria-hidden="true">{icon}</span>}
    <span>{message}</span>
    {children}
  </div>;
}
