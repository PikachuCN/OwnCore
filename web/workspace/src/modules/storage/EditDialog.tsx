import { useState } from 'react';
import { WorkspaceModal } from '../../shell/ui/WorkspaceModal';
import { ExplorerFolderIconPicker } from '../../shell/ui/ExplorerFolderIconPicker';
import type { ExplorerNodeIndex } from '../../shell/ui/resourceExplorerModel';
import { filesApi, type Folder, type Resource } from './filesApi';
import { folderPath, ROOT } from './common';
import { problem, useWords } from './labels';

type Target = { kind: 'folder'; folder: Folder | null; parent: string | null } | { kind: 'file'; file: Resource };

export function EditDialog({ target, index, close, saved }: {
  target: Target;
  index: ExplorerNodeIndex;
  close: () => void;
  saved: (message: string) => void;
}) {
  const { locale, tr } = useWords();
  const folder = target.kind === 'folder' ? target.folder : null;
  const parent = target.kind === 'file' ? target.file.folderId : folder ? folder.parentId : target.parent;
  const initial = target.kind === 'file' ? target.file.displayName : folder?.name ?? '';
  const [name, setName] = useState(initial);
  const [destination, setDestination] = useState(parent);
  const [icon, setIcon] = useState(folder?.iconKey ?? null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const changed = name !== initial || icon !== (folder?.iconKey ?? null) || destination !== parent;
  const options = [...index.byKey.keys()].filter((id) => {
    for (let node = index.byKey.get(id); node; node = node.parentKey ? index.byKey.get(node.parentKey) : undefined) {
      if (node.nodeKey === folder?.folderId) return false;
    }
    return true;
  }).map((id) => ({ id, label: folderPath(index, id) })).sort((a, b) => a.label.localeCompare(b.label, locale));
  const title = target.kind === 'file' ? tr('改名或移动文件', 'Rename or move file')
    : folder ? tr('编辑文件夹', 'Edit folder') : tr('新建文件夹', 'New folder');

  async function submit() {
    if (!changed || !name.trim() || saving) return;
    setSaving(true);
    setError('');
    try {
      if (target.kind === 'file') await filesApi.edit(target.file, name, destination);
      else await filesApi.saveFolder(folder, name, destination, icon);
      saved(tr('已保存到 ', 'Saved in ') + folderPath(index, destination));
    } catch (e) {
      setError(problem(e, tr));
      setSaving(false);
    }
  }

  return <WorkspaceModal open title={title} isDirty={changed} isSaving={saving} onClose={close}
    testId="storage-edit" autoFocusPrimaryField
    footer={({ requestCancel }) => <>
      <button type="button" className="oc-btn" onClick={requestCancel}>{tr('取消', 'Cancel')}</button>
      <button type="submit" form="storage-edit-form" className="oc-btn oc-btn-primary" data-testid="storage-save"
        disabled={saving || !changed || !name.trim()}>{tr('保存', 'Save')}</button>
    </>}>
    <form className="st-stack" id="storage-edit-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <label className="oc-field">
        <span className="oc-field-label">{tr('名称', 'Name')}</span>
        <input className="oc-input" data-testid="storage-name" value={name} maxLength={255} required
          disabled={saving} onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="oc-field">
        <span className="oc-field-label">{tr('所在位置', 'Location')}</span>
        <select className="oc-input" data-testid="storage-destination" value={destination ?? ROOT}
          disabled={saving} onChange={(e) => setDestination(e.target.value === ROOT ? null : e.target.value)}>
          {options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select>
      </label>
      {target.kind === 'folder' ? <ExplorerFolderIconPicker value={icon} locale={locale} onChange={setIcon}
        testIdPrefix="storage-icons" disabled={saving} /> :
        <p className="st-note">{tr('改名和移动保留各版的原始文件名。', 'Original filenames are preserved for every version.')}</p>}
      {error && <p role="alert" className="st-alert">{error}</p>}
    </form>
  </WorkspaceModal>;
}
