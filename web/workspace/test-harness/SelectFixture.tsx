import { useState } from 'react';
import { WorkspaceSelect } from '../src/shell/ui/WorkspaceSelect';

const options = [
  { value: 'one', label: 'Alpha' },
  { value: 'disabled', label: 'Bravo', disabled: true },
  { value: 'three', label: 'Charlie' },
  ...Array.from({ length: 25 }, (_, index) => ({ value: String(index), label: 'Item ' + index })),
  { value: 'long', label: '长名称 · Long descriptive label ' + 'unbroken'.repeat(5) },
  { value: 'last', label: 'Zulu' },
  { value: 'gone', label: 'Unavailable', disabled: true },
];

export function SelectFixture() {
  const [value, setValue] = useState('one');
  const [changes, setChanges] = useState(0);
  const [submitted, setSubmitted] = useState('');
  return (
    <form data-testid="select-fixture" className="grid min-w-0 gap-3 overflow-hidden"
      onSubmit={event => {
        event.preventDefault();
        setSubmitted(String(new FormData(event.currentTarget).get('choice')));
      }}>
      <WorkspaceSelect name="choice" label="Sample" testId="sample" options={options} value={value}
        required invalid={value === 'one'} describedBy="sample-hint"
        onChange={next => { setValue(next); setChanges(n => n + 1); }} />
      <span id="sample-hint">Pick one</span>
      <WorkspaceSelect disabled label="Locked" testId="locked" options={options} value="three" onChange={setValue} />
      <button type="submit" data-testid="submit-select">Submit</button>
      <output data-testid="select-result" data-changes={changes}>{submitted}</output>
    </form>
  );
}
