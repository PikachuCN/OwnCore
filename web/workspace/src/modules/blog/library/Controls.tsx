import { useEffect, useRef, useState } from 'react';
import { WorkspaceSelect } from '../../../shell/ui/WorkspaceSelect';
import { libraryError, type Term } from './api';
import { useWords } from './labels';

export function useOperation(revoke: () => void) {
  const controller = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => { controller.current?.abort(); controller.current = null; }, []);
  async function run<T>(work: (signal: AbortSignal) => Promise<T>, done: (value: T) => void) {
    if (controller.current) return;
    const task = new AbortController();
    controller.current = task;
    setBusy(true);
    setError('');
    try {
      const value = await work(task.signal);
      if (!task.signal.aborted) done(value);
    } catch (e) {
      if (!task.signal.aborted) setError(libraryError(e, revoke));
    } finally {
      if (!task.signal.aborted) { controller.current = null; setBusy(false); }
    }
  }
  return { run, busy, error, setError };
}

export function Choice({ name, value, label, options, disabled, change, describedBy }: {
  name: string; value: string; label: string; disabled?: boolean; describedBy?: string;
  options: { value: string; label: string }[]; change: (value: string) => void;
}) {
  return <div className="oc-field">
    <span className="oc-field-label">{label}</span>
    <WorkspaceSelect testId={name} label={label} describedBy={describedBy} value={value} options={options} onChange={change} disabled={disabled} />
  </div>;
}

export function withPending(values: string[], pending: string) {
  return pending.trim() ? [...values, pending.trim()] : values;
}

export function invalidTerms(terms: string[]) {
  return terms.length > 32 || new Set(terms.map(v => v.toLowerCase())).size !== terms.length
    || terms.some(v => !v || v.length > 64 || /[\p{Cc}\u2028\u2029]/u.test(v));
}

export function Terms({ name, label, options, values, change, pending, setPending, disabled }: {
  name: string; label: string; options: Term[]; values: string[]; change: (v: string[]) => void;
  pending: string; setPending: (v: string) => void; disabled: boolean;
}) {
  const { t } = useWords();
  const next = withPending(values, pending);
  const invalid = invalidTerms(next);
  function add() {
    if (!pending.trim() || invalid || disabled) return;
    change(next);
    setPending('');
  }
  return <div className="oc-field">
    <label className="oc-field-label" htmlFor={name}>{label}</label>
    <div className="blog-terms">
      {values.map((v, i) => <button type="button" key={v} className="blog-chip" disabled={disabled}
        onClick={() => change(values.filter((_, n) => i !== n))} aria-label={t('移除 ', 'Remove ') + v}>{v} ×</button>)}
      <input autoComplete="off" list={name + '-options'} value={pending} onChange={e => setPending(e.target.value)}
        id={name} data-testid={name} maxLength={64} disabled={disabled} aria-invalid={invalid} aria-describedby={invalid ? name + '-error' : undefined}
        placeholder={t('输入或选择，回车添加', 'Type or choose, press Enter')}
        onKeyDown={e => {
          if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return;
          e.preventDefault(); add();
        }} />
      <datalist id={name + '-options'}>{options.filter(o => !values.includes(o.value)).map(o =>
        <option key={o.value} value={o.value} />)}</datalist>
      <button className="oc-text-link-btn" type="button" data-testid={name + '-add'} disabled={disabled || !pending.trim() || invalid}
        onClick={add}>{t('添加', 'Add')}</button>
    </div>
    {invalid && <span role="alert" id={name + '-error'} className="blog-invalid">{t('请勿重复添加，每篇最多 32 项。', 'Use unique names, up to 32 per post.')}</span>}
  </div>;
}
