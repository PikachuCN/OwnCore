import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { WorkspacePopover } from './WorkspacePopover';
import { localDateTime, shiftDay, toUtc } from './localDateTime';

interface Props {
  value: string | null;
  onChange: (value: string | null) => void;
  onInvalidChange?: (invalid: boolean) => void;
  label: string;
  describedBy?: string;
  locale: 'zh-CN' | 'en-US';
  disabled?: boolean;
  timeZone?: string;
  testId?: string;
}

// datetime-local also accepts years with more than four digits. Keep a bad
// entry editable without letting it become a calendar cursor.
function calendarDay(wall: string) {
  return /^(?!0000)\d{4}-\d{2}-\d{2}T/.test(wall) ? wall.slice(0, 10) : '';
}

// Scroll only the days, keeping month navigation, time and Done visible.
function revealFocusedDay(dates: HTMLElement) {
  const focused = document.activeElement;
  if (!(focused instanceof HTMLButtonElement) || !dates.contains(focused)) return;
  const row = focused.getBoundingClientRect();
  const bounds = dates.getBoundingClientRect();
  if (row.top < bounds.top) dates.scrollTop += row.top - bounds.top - 2;
  else if (row.bottom > bounds.bottom) dates.scrollTop += row.bottom - bounds.bottom + 2;
}

/** Optional UTC instant edited as local calendar date and time, without losing untouched precision. */
export function WorkspaceDateTimePicker({ value, onChange, onInvalidChange, label, describedBy, locale, disabled, timeZone, testId = 'date-time' }: Props) {
  const zh = locale === 'zh-CN';
  const description = useId();
  const row = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [cursor, setCursor] = useState('');
  const [invalidValue, setInvalidValue] = useState('');
  const wall = invalid ? invalidValue : localDateTime(value, timeZone);
  const today = localDateTime(new Date().toISOString(), timeZone).slice(0, 10);
  const selected = calendarDay(wall);
  const time = wall.split('T')[1]?.slice(0, 5) || '12:00';
  const current = cursor || selected || today;
  const first = current.slice(0, 8) + '01';
  const firstDay = new Date(first + 'T12:00Z');
  const last = new Date(firstDay);
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  const firstColumn = (firstDay.getUTCDay() + 6) % 7;
  const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const offset = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'longOffset' }).formatToParts(
    value ? new Date(value) : new Date()).find(p => p.type === 'timeZoneName')?.value.replace('GMT', 'UTC');
  const dismiss = useCallback(() => setOpen(false), []);
  useEffect(() => { if (disabled) dismiss(); }, [disabled, dismiss]);

  useLayoutEffect(() => {
    const dates = grid.current;
    if (!open || !dates) return;
    const observer = new ResizeObserver(() => revealFocusedDay(dates));
    observer.observe(dates);
    return () => observer.disconnect();
  }, [open]);

  function commit(input: string, badInput = false) {
    const next = badInput ? undefined : toUtc(input, value, timeZone);
    setInvalid(next === undefined);
    onInvalidChange?.(next === undefined);
    setInvalidValue(input);
    if (next !== undefined) onChange(next);
  }
  function focusDay(day: string) {
    setCursor(day);
    requestAnimationFrame(() => {
      const dates = grid.current;
      const button = dates?.querySelector<HTMLButtonElement>('[data-day="' + day + '"]');
      if (!button || !dates) return;
      button.focus({ preventScroll: true });
      revealFocusedDay(dates);
    });
  }
  function pick(day: string) {
    setCursor(day);
    commit(day + 'T' + time);
  }
  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }
  function key(event: KeyboardEvent, day: string) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const weekday = (new Date(day + 'T12:00Z').getUTCDay() + 6) % 7;
    const steps: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowDown: 7, ArrowUp: -7, Home: -weekday, End: 6 - weekday };
    const months = event.key === 'PageDown' ? 1 : event.key === 'PageUp' ? -1 : 0;
    if (!months && steps[event.key] === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    focusDay(shiftDay(day, steps[event.key] ?? 0, months * (event.shiftKey ? 12 : 1)));
  }

  return <div className="oc-field oc-date">
    <label className="oc-field-label" htmlFor={description + '-input'}>{label}</label>
    <div className="oc-date-row" ref={row}>
      <input type="datetime-local" className="oc-input" min="0001-01-01T00:00" max="9999-12-31T23:59"
        id={description + '-input'} data-testid={testId} disabled={disabled}
        aria-describedby={[description, describedBy, invalid && description + '-error'].filter(Boolean).join(' ')}
        aria-invalid={invalid} value={wall} onChange={e => {
          const local = e.currentTarget.value;
          setCursor(calendarDay(local));
          commit(local, !e.currentTarget.validity.valid);
        }} />
      <button type="button" ref={trigger} className="oc-btn" data-testid={testId + '-calendar'} disabled={disabled}
        aria-label={zh ? '选择日期和时间' : 'Choose date and time'} aria-expanded={open} aria-haspopup="dialog"
        aria-controls={open ? description + '-panel' : undefined}
        onClick={() => {
          if (open) close();
          else { setOpen(true); focusDay(selected || today); }
        }}>
        <svg width="18" height="18" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.7" strokeLinecap="round"><rect x="3" y="5" width="18" height="16" rx="3" />
          <path d="M3 10h18M8 3v4m8-4v4M8 14h2m4 0h2m-8 3h2" /></svg>
      </button>
      <button type="button" className="oc-text-link-btn" disabled={disabled || (!value && !invalid)}
        data-testid={testId + '-clear'} onClick={() => { commit(''); close(); }}>{zh ? '清空' : 'Clear'}</button>
    </div>
    <small id={description}>{zone} · {offset}</small>
    {invalid && <small id={description + '-error'} role="alert">{zh ? '请检查日期和时间。夏令时跳过或重复的时段无法录入，请换一个时间。' : 'Check the date and time. Choose a time outside skipped or repeated hours.'}</small>}
    {open && !disabled && <WorkspacePopover className="oc-calendar" anchor={row} trigger={trigger}
      id={description + '-panel'} label={label} testId={testId + '-panel'} onDismiss={dismiss}>
      <div className="oc-calendar-bar">
        <button type="button" aria-label={zh ? '上个月' : 'Previous month'} onClick={() => setCursor(shiftDay(current, 0, -1))}>‹</button>
        <strong aria-live="polite">{zh ? <>
          <span className="inline-block">{firstDay.getUTCFullYear()}年</span><span className="inline-block">{firstDay.getUTCMonth() + 1}月</span>
        </> : firstDay.toLocaleDateString(locale, { year: 'numeric', month: 'long', timeZone: 'UTC' })}</strong>
        <button type="button" aria-label={zh ? '下个月' : 'Next month'} onClick={() => setCursor(shiftDay(current, 0, 1))}>›</button>
      </div>
      <div className="oc-calendar-grid" ref={grid} role="group" aria-label={zh ? '日期' : 'Date'}>
        {(zh ? ['一', '二', '三', '四', '五', '六', '日'] : ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']).map(weekday =>
          <small key={weekday} aria-hidden="true">{weekday}</small>)}
        {Array.from({ length: last.getUTCDate() }, (_, i) => {
          const day = first.slice(0, 8) + String(i + 1).padStart(2, '0');
          return <button type="button" key={day} data-day={day} tabIndex={day === current ? 0 : -1}
            style={i === 0 ? { gridColumnStart: firstColumn + 1 } : undefined}
            aria-label={day} aria-pressed={day === selected} aria-current={day === today ? 'date' : undefined}
            onKeyDown={e => key(e, day)} onClick={() => pick(day)}>{i + 1}</button>;
        })}
      </div>
      <div className="oc-calendar-bar">
        <button type="button" onClick={() => pick(today)}>{zh ? '今天' : 'Today'}</button>
        <input type="time" className="oc-input" aria-label={zh ? '时分' : 'Time'} data-testid={testId + '-time'}
          value={time} onChange={e => {
            if (e.target.value) commit((selected || current) + 'T' + e.target.value);
          }} />
        <button type="button" onClick={close} data-testid={testId + '-done'}>{zh ? '完成' : 'Done'}</button>
      </div>
    </WorkspacePopover>}
  </div>;
}
