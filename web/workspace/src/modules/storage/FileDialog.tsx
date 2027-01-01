import { useCallback, useState } from 'react';
import { WorkspaceAlert } from '../../shell/ui/WorkspaceFeedback';
import { WorkspaceModal } from '../../shell/ui/WorkspaceModal';
import { TechnicalDetails } from '../../shell/TechnicalDetails';
import type { ExplorerNodeIndex } from '../../shell/ui/resourceExplorerModel';
import { FileGlyph, Glyph, folderPath, useRead } from './common';
import { filesApi, type FileVersion, type Resource } from './filesApi';
import { bytes, date, problem, useWords } from './labels';

export function FileDialog({ resourceId, versionId, index, close, edit, add, changed }: {
  resourceId: string;
  versionId?: string;
  index: ExplorerNodeIndex;
  close: () => void;
  edit: (file: Resource) => void;
  add: (file: Resource) => void;
  changed: () => void;
}) {
  const { locale, tr } = useWords();
  const detail = useRead(useCallback((signal) => filesApi.detail(resourceId, signal), [resourceId]));
  const [selection, select] = useState(versionId);
  const [compareId, compareWith] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const file = detail.value;
  const current = file?.versions[0];
  const chosen = selection ? file?.versions.find((v) => v.versionId === selection) : current;
  const comparing = chosen !== current;
  const other = file?.versions.find((v) => v.versionId === compareId && v !== chosen) ?? current;
  const diff = chosen && other ? Math.abs(other.byteLength - chosen.byteLength) : 0;

  async function restore() {
    if (!file || !chosen || !current || busy || !comparing) return;
    setBusy(true);
    setError('');
    try {
      const copy = await filesApi.restore(file, chosen.versionId);
      select(undefined);
      compareWith(undefined);
      setMessage(tr(`V${chosen.number} 已恢复为 V${copy.number}，旧版仍可取回。`,
        `Restored V${chosen.number} as V${copy.number}. All earlier versions are preserved.`));
      changed();
      detail.reload();
    } catch (e) { setError(problem(e, tr)); }
    finally { setBusy(false); setConfirm(false); }
  }

  function option(version: FileVersion) {
    return <option key={version.versionId} value={version.versionId}>
      V{version.number} · {date(version.createdAtUtc, locale, true)} · {version.originalName}
      {version === current ? tr('（当前）', ' (current)') : ''}
    </option>;
  }

  function card(version: FileVersion) {
    const latest = version === current;
    const source = file?.versions.find((v) => v.versionId === version.restoredFromVersionId);
    return <section className="st-version" data-testid={latest ? 'storage-current' : version === chosen ? 'storage-previous' : 'storage-comparison'}>
      <div className="st-row">
        <strong>V{version.number}</strong>
        <span className={latest ? 'oc-pill oc-pill-success' : 'oc-pill oc-pill-neutral'}>
          {latest ? tr('当前版本', 'Current') : tr('历史版本', 'Earlier')}
        </span>
        {source && <span className="st-note">{tr('恢复自', 'From')} V{source.number}</span>}
      </div>
      <dl>
        <dt>{tr('原始文件名', 'Original name')}</dt><dd>{version.originalName}</dd>
        <dt>{tr('添加时间', 'Added')}</dt><dd>{date(version.createdAtUtc, locale, true)}</dd>
        <dt>{tr('大小', 'Size')}</dt><dd>{version.byteLength.toLocaleString(locale)} {tr('字节', 'bytes')}</dd>
        <dt>SHA-256</dt><dd><code>{version.sha256}</code></dd>
      </dl>
      <TechnicalDetails compact items={[{ label: tr('版本 ID', 'Version ID'), value: version.versionId, copyable: true }]} />
      <div className="st-actions">
        <a className="oc-btn" data-testid={`storage-download-${version.number}`}
          href={filesApi.content(resourceId, version.versionId)} download={version.originalName}>
          <Glyph name="download" />{tr('下载原件', 'Download')} V{version.number}
        </a>
        {version === chosen && !latest && !confirm && <button className="oc-btn" data-testid="storage-restore"
          onClick={() => setConfirm(true)}><Glyph name="restore" />{tr('恢复为新版本', 'Restore as new')}</button>}
      </div>
      {version === chosen && confirm && current && <div className="st-confirm" role="group">
        <p>{tr(`把 V${version.number} 恢复为 V${current.number + 1}？所有旧版都会保留。`,
          `Restore V${version.number} as V${current.number + 1}? All earlier versions will be kept.`)}</p>
        <div className="st-actions">
          <button className="oc-btn" disabled={busy} autoFocus onClick={() => setConfirm(false)}>{tr('取消', 'Cancel')}</button>
          <button className="oc-btn oc-btn-primary" data-testid="storage-confirm-restore" disabled={busy}
            onClick={() => void restore()}>{tr('确认恢复', 'Confirm restore')}</button>
        </div>
      </div>}
    </section>;
  }

  return <WorkspaceModal open testId="storage-details" title={file?.displayName ?? tr('文件详情', 'File details')}
    breadcrumb={file ? folderPath(index, file.folderId) : undefined} onClose={close}
    isDirty={false} isSaving={busy} size="inspector">
    {file && current && chosen && other ? <div className="st-stack">
      <div className="st-row st-between">
        <div className="st-row">
          <FileGlyph name={current.originalName} />
          <span className="st-note">{bytes(current.byteLength)} · {tr(`共 ${file.versions.length} 个版本`, `${file.versions.length} versions`)}</span>
        </div>
        <div className="st-actions">
          <button className="oc-btn" data-testid="storage-edit-file" disabled={busy} onClick={() => edit(file)}>
            <Glyph name="edit" />{tr('改名或移动', 'Rename or move')}
          </button>
          <button className="oc-btn oc-btn-primary" data-testid="storage-add-version" disabled={busy} onClick={() => add(file)}>
            <Glyph name="upload" />{tr('添加新版本', 'Add version')}
          </button>
        </div>
      </div>
      {message && <WorkspaceAlert tone="success" onDismiss={() => setMessage('')}
        dismissLabel={tr('关闭恢复结果', 'Dismiss restore result')}>{message}</WorkspaceAlert>}
      {error && <WorkspaceAlert tone="danger">{error}</WorkspaceAlert>}
      <div className="st-versions">
        <label className="oc-field">
          <span className="oc-field-label">{tr('版本记录', 'Version history')}</span>
          <select data-testid="storage-versions" className="oc-input" value={chosen.versionId} disabled={busy}
            onChange={(e) => {
              select(e.target.value);
              compareWith(undefined);
              setConfirm(false);
              setMessage('');
              setError('');
            }}>
            {file.versions.map(option)}
          </select>
        </label>
        {comparing && file.versions.length > 2 && <label className="oc-field">
          <span className="oc-field-label">{tr('对照版本', 'Compare with')}</span>
          <select data-testid="storage-compare" className="oc-input" value={other.versionId} disabled={busy}
            onChange={(e) => { compareWith(e.target.value); setConfirm(false); }}>
            {file.versions.filter((v) => v !== chosen).map(option)}
          </select>
        </label>}
      </div>
      {comparing && <div className="st-note" data-testid="storage-difference">
        {chosen.sha256 === other.sha256 && !diff ? tr('两版内容相同', 'Identical content')
          : diff === 0 ? tr('两版内容不同，大小相同', 'Different content, equal size')
          : tr(`两版内容不同，大小相差 ${diff.toLocaleString(locale)} 字节`,
              `Different content, size differs by ${diff.toLocaleString(locale)} bytes`)}
      </div>}
      <div className="st-versions">{card(chosen)}{comparing && card(other)}</div>
      <TechnicalDetails items={[{ label: tr('资源 ID', 'Resource ID'), value: resourceId, copyable: true }]} />
    </div> : file ? <div role="alert" className="st-alert">{tr('找不到指定版本。', 'Version not found.')}</div> : detail.fallback}
  </WorkspaceModal>;
}
