import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { popoverHost } from './popoverPosition';
import { revealOption, trackSelectPopup } from './selectPopup';

export interface WorkspaceSelectOption {
  readonly value: string;
  readonly label: string;
  readonly leading?: ReactNode;
  readonly description?: string;
  readonly disabled?: boolean;
}

export interface WorkspaceSelectProps {
  readonly options: readonly WorkspaceSelectOption[];
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly label: string;
  readonly leading?: ReactNode;
  readonly compact?: boolean;
  readonly collapseLabel?: boolean;
  readonly disabled?: boolean;
  readonly required?: boolean;
  readonly invalid?: boolean;
  readonly describedBy?: string;
  readonly name?: string;
  readonly title?: string;
  readonly testId?: string;
  readonly className?: string;
}

// Select-only combobox. DOM focus stays on the button. The active option is
// provisional until confirmed, even if a parent rerenders or options move.
export function WorkspaceSelect({
  options, value, onChange, label, leading, compact, collapseLabel, disabled, required,
  invalid, describedBy, name, title, testId, className,
}: WorkspaceSelectProps) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [keyboard, setKeyboard] = useState(false);
  const search = useRef({ text: '', time: 0 });
  const selected = options.find(option => option.value === value);
  const enabled = options.filter(option => !option.disabled);
  const inactive = disabled || !enabled.length;
  const initial = selected && !selected.disabled ? selected : enabled[0];
  const active = enabled.find(option => option.value === pending) ?? initial;
  const open = pending !== null && !inactive;
  const optionId = (index: number) => id + '-option-' + index;
  const activeId = open && active ? optionId(options.indexOf(active)) : undefined;
  const rich = options.some(option => option.description || option.leading);

  function close() {
    search.current.text = '';
    setPending(null);
  }

  useLayoutEffect(() => {
    if (!open) {
      setPending(null);
      return;
    }
    return trackSelectPopup(trigger.current!, popup.current!, close);
  }, [open]);

  useLayoutEffect(() => {
    if (popup.current && activeId) revealOption(popup.current, activeId);
  }, [activeId]);

  function confirm(option: WorkspaceSelectOption) {
    if (option.disabled || inactive) return;
    close();
    trigger.current?.focus({ preventScroll: true });
    if (value !== option.value) onChange(option.value);
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || !active) return;
    const key = event.key;
    if (key === 'Tab') {
      close();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const index = enabled.indexOf(active);
    let next: WorkspaceSelectOption | undefined;
    switch (key) {
      case 'Escape':
        if (!open) return;
        close();
        break;
      case 'Enter':
      case ' ':
        if (open) confirm(active);
        else next = initial;
        break;
      case 'Home': next = enabled[0]; break;
      case 'End': next = enabled.at(-1); break;
      case 'ArrowDown': next = open ? enabled[index + 1] ?? active : initial; break;
      case 'ArrowUp': next = open ? enabled[index - 1] ?? active : initial; break;
      default: {
        if (key.length !== 1) return;
        const now = performance.now();
        const prefix = now - search.current.time < 700 ? search.current.text : '';
        const text = prefix + key.toLocaleLowerCase();
        const ordered = [...enabled.slice(index + 1), ...enabled.slice(0, index + 1)];
        const match = (s: string) => ordered.find(o => o.label.toLocaleLowerCase().startsWith(s));
        next = match(text);
        const query = next ? text : key.toLocaleLowerCase();
        next ??= match(query);
        search.current = { text: query, time: now };
      }
    }
    event.preventDefault();
    event.stopPropagation();
    setKeyboard(true);
    if (next) setPending(next.value);
  }

  return (
    <>
      <button ref={trigger} type="button" role="combobox" aria-label={label} aria-haspopup="listbox"
        aria-expanded={open} aria-controls={open ? id : undefined} aria-activedescendant={activeId}
        aria-describedby={[id + '-value', describedBy].filter(Boolean).join(' ')}
        aria-required={required} aria-invalid={invalid} disabled={inactive}
        className={['oc-select', compact && 'oc-select-compact', collapseLabel && leading && 'oc-select-collapse', className].filter(Boolean).join(' ')}
        data-testid={testId} value={value} title={title}
        onKeyDown={onKeyDown} onClick={event => {
          if (open) return close();
          event.currentTarget.focus({ preventScroll: true });
          setKeyboard(event.detail === 0);
          setPending(initial?.value ?? null);
        }}>
        {leading && <span className="oc-select-leading" aria-hidden="true">{leading}</span>}
        <span className="oc-select-value" id={id + '-value'}>{selected?.label}</span>
        <svg className="oc-select-arrow" aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none"
          stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d="m4 6 4 4 4-4" />
        </svg>
      </button>
      {name && <input type="hidden" name={name} disabled={inactive || !selected || selected.disabled} value={value} />}
      {open && createPortal(
        <div ref={popup} id={id} className={'oc-select-list' + (rich ? ' oc-select-rich' : '')}
          role="listbox" aria-label={label} tabIndex={-1} onMouseDown={e => e.preventDefault()}
          onPointerMove={() => setKeyboard(false)}>
          {options.map((option, index) => (
            <div key={option.value} role="option" id={optionId(index)} className="oc-select-option"
              aria-selected={option === selected} aria-disabled={option.disabled} data-value={option.value}
              data-active={keyboard && option === active} onClick={() => confirm(option)}>
              {option.leading && <span className="oc-select-leading" aria-hidden="true">{option.leading}</span>}
              <span className="oc-select-copy">
                <span className="oc-select-label">{option.label}</span>
                {option.description && <span className="oc-select-description">{option.description}</span>}
              </span>
              {option === selected && (
                <svg className="oc-select-check" viewBox="0 0 20 20" width="18" height="18" fill="none"
                  stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m4 10 4 4 8-8" />
                </svg>
              )}
            </div>
          ))}
        </div>,
        popoverHost(trigger.current!),
      )}
    </>
  );
}
