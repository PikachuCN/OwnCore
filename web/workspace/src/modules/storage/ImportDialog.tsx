import { useCallback, useEffect, useRef, useState } from 'react';
import { WorkspaceModal } from '../../shell/ui/WorkspaceModal';
import { OwnCoreApiError } from '../../shell/apiClient';
import { FileGlyph, Glyph, Pager, Status, useRead } from './common';
import { filesApi, type Batch, type BatchItem, type Resource, type Stats } from './filesApi';
import { bytes, date, problem, useWords } from './labels';

export function HistoryDialog({ close, inspect }: { close: () => void; inspect: (id: string) => void }) {
  const { tr, locale } = useWords();
  const [page, setPage] = useState(1);
  const history = useRead(useCallback((signal) => filesApi.batches(page, signal), [page]));
  return <WorkspaceModal open testId="storage-history" title={tr('导入记录', 'Import history')} isDirty={false} onClose={close}>
    {!history.value ? history.fallback : <div className="st-stack">
      {history.value.items.length === 0 && <Status>{tr('还没有导入记录。', 'No imports yet.')}</Status>}
      {history.value.items.map((b) => <button key={b.batchId} data-testid="storage-history-row" className="st-history-row"
        onClick={() => inspect(b.batchId)}>
        <Glyph name="history" />
        <span>
          <strong>{date(b.createdAtUtc, locale, true)}</strong>
          <small>{tr(`共 ${b.total} 项 · 成功 ${b.succeeded} · 失败 ${b.failed} · 待传 ${b.total - b.succeeded - b.failed}`,
            `${b.total} total · ${b.succeeded} saved · ${b.failed} failed · ${b.total - b.succeeded - b.failed} pending`)}</small>
        </span>
        <span aria-hidden="true">›</span>
      </button>)}
      <Pager data={history.value} page={page} change={setPage} />
    </div>}
  </WorkspaceModal>;
}

interface ImportProps {
  stats: Stats;
  target: Resource | null;
  folderId: string | null;
  destination: string;
  existingId?: string;
  close: () => void;
  inspect: (resourceId: string, versionId: string) => void;
  changed: () => void;
  history: () => void;
}

export function ImportDialog({ stats, target, folderId, destination, existingId, close, inspect, changed, history }: ImportProps) {
  const { tr, locale } = useWords();
  const [files, setFiles] = useState<File[]>([]);
  const [batch, setBatch] = useState<Batch>();
  const [error, setError] = useState('');
  const [uploading, setUploading] = useState(false);
  const [activeItem, setActiveItem] = useState('');
  const controller = useRef<AbortController | null>(null);
  const existing = useRead(useCallback((signal) => existingId ? filesApi.batch(existingId, signal)
    : Promise.resolve(undefined), [existingId]));
  const shown = batch ?? existing.value;
  const itemSize = (size: number) => size > stats.maxFileBytes
    ? size.toLocaleString(locale) + tr(' 字节', ' bytes') : bytes(size);
  const successful = shown?.items.filter((item) => item.status === 'succeeded').length ?? 0;
  const failed = shown?.items.filter((item) => item.status === 'failed').length ?? 0;

  useEffect(() => () => controller.current?.abort(), []);

  function choose(selected: File[]) {
    setFiles([]);
    setError('');
    if (selected.length > (target ? 1 : stats.maxBatchItems)) {
      setError(target ? tr('新版本只接受一个文件。', 'Choose one file for a version.')
        : tr(`每批最多 ${stats.maxBatchItems} 项。`, `Up to ${stats.maxBatchItems} files per batch.`));
    } else setFiles(selected);
  }

  async function send(retry?: { item: BatchItem; file: File }) {
    if (controller.current) return;
    if (retry && (retry.file.name !== retry.item.originalName || retry.file.size !== retry.item.byteLength)) {
      setError(tr('请重新选择原名和大小相同的文件，或创建新批次。', 'Reselect the same name and size, or create a new batch.'));
      return;
    }
    const active = new AbortController();
    controller.current = active;
    const { signal } = active;
    setUploading(true);
    setError('');
    let record = shown;
    try {
      if (!record) {
        record = await filesApi.startBatch(files, folderId, target, signal);
        setBatch(record);
      }
      const queue = retry ? [retry] : record.items.map((item, index) => ({ item, file: files[index] }));
      for (const { item, file } of queue) {
        if (signal.aborted) break;
        if (!file || (!retry && item.status !== 'pending')) continue;
        setActiveItem(item.itemId);
        let outcome: BatchItem;
        try {
          outcome = await filesApi.upload(record.batchId, item.itemId, file, signal);
        } catch (cause) {
          if (signal.aborted) break;
          if (cause instanceof OwnCoreApiError && [401, 403].includes(cause.status)) throw cause;
          outcome = { ...item, status: 'failed', errorCode: cause instanceof OwnCoreApiError ? cause.errorCode : 'INTERRUPTED' };
        }
        record = { ...record, items: record.items.map((i) => i.itemId === item.itemId ? outcome : i) };
        setBatch(record);
      }
      // 连接中断时响应可能晚于提交。以服务端批次回读为准，不自动重发或新建资源。
      const receipt = await filesApi.batch(record.batchId);
      setBatch(receipt);
      setFiles([]);
      if (signal.aborted) setError(tr('已停止上传。待传项可从导入记录继续。', 'Upload stopped. Resume pending items from history.'));
    } catch (e) {
      setError(problem(signal.aborted ? 'INTERRUPTED' : e, tr));
    } finally {
      if (record) changed();
      controller.current = null;
      setActiveItem('');
      setUploading(false);
    }
  }

  const title = shown || existingId ? tr('导入结果', 'Import results')
    : target ? tr('添加新版本', 'Add version') : tr('导入文件', 'Import files');
  return <WorkspaceModal open title={title} breadcrumb={shown ? date(shown.createdAtUtc, locale, true)
    : existingId ? undefined : target?.displayName ?? destination} testId="storage-import"
    isDirty={!shown && files.length > 0} isSaving={uploading} onClose={close}
    footer={({ requestCancel }) => uploading ?
      <button className="oc-btn" data-testid="storage-stop" onClick={() => controller.current?.abort()}>
        {tr('停止上传', 'Stop upload')}
      </button> : <>
        {shown && <button className="oc-btn" onClick={history}>{tr('全部记录', 'All imports')}</button>}
        <button className={shown ? 'oc-btn oc-btn-primary' : 'oc-btn'} data-testid="storage-import-close"
          onClick={requestCancel}>{shown ? tr('完成', 'Done') : tr('取消', 'Cancel')}</button>
        {!shown && !existingId && <button className="oc-btn oc-btn-primary" disabled={!files.length}
          data-testid="storage-start" onClick={() => void send()}>
          <Glyph name="upload" />{target ? tr('保存为新版本', 'Save version') : tr('开始导入', 'Import')}
        </button>}
      </>}>
    <div className="st-stack">
      {error && <p role="alert" className="st-alert">{error}</p>}
      {shown ? <>
        <div role="status" data-testid="storage-receipt" data-complete={String(!uploading)} className="st-row">
          <strong>{tr(`共 ${shown.items.length} 项`, `${shown.items.length} items`)}</strong>
          <span className="oc-pill oc-pill-success">{tr('成功', 'Saved')} {successful}</span>
          <span className={failed ? 'oc-pill oc-pill-warn' : 'oc-pill oc-pill-neutral'}>{tr('失败', 'Failed')} {failed}</span>
          <span className="st-note">{tr('待传', 'Pending')} {shown.items.length - successful - failed}</span>
        </div>
        <ul className="st-batch">
          {shown.items.map((item) => {
            const done = item.status === 'succeeded';
            const retryable = !done && !['INVALID_NAME', 'INVALID_DIGEST', 'INVALID_LENGTH', 'FILE_TOO_LARGE', 'REVISION_CONFLICT']
              .includes(item.errorCode ?? '');
            return <li key={item.itemId} data-testid="storage-receipt-row" data-status={item.status}>
              <FileGlyph name={item.originalName} />
              <div className="st-grow">
                <strong>{item.originalName}</strong>
                <small>{itemSize(item.byteLength)} · {activeItem === item.itemId ? tr('上传中…', 'Uploading…')
                  : done ? tr('已保存', 'Saved') : item.errorCode ? problem(item.errorCode, tr) : tr('待上传', 'Pending')}</small>
              </div>
              {done && <button className="oc-btn" disabled={uploading}
                onClick={() => inspect(item.resourceId!, item.versionId!)}>{tr('查看', 'View')}</button>}
              {retryable && !uploading && <label className="oc-btn st-picker">
                {tr('重新选择', 'Reselect')}
                <input type="file" data-testid="storage-reselect" aria-label={tr('重新选择 ', 'Reselect ') + item.originalName}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (file) void send({ file, item });
                  }} />
              </label>}
            </li>;
          })}
        </ul>
      </> : existingId ? existing.fallback : <>
        <label className="st-drop st-picker" onDragOver={(e) => e.preventDefault()} onDrop={(e) => {
          e.preventDefault();
          if (!uploading) choose(Array.from(e.dataTransfer.files));
        }}>
          <Glyph name="upload" />
          <strong>{target ? tr('选择新版本文件', 'Choose a new version') : tr('选择文件或拖放到这里', 'Choose or drop files here')}</strong>
          <small>{tr(`单件上限 ${bytes(stats.maxFileBytes)}`, `Up to ${bytes(stats.maxFileBytes)} each`)}
            {!target && tr(` · 每批最多 ${stats.maxBatchItems} 项`, ` · ${stats.maxBatchItems} per batch`)}</small>
          <input type="file" multiple={!target} disabled={uploading} data-testid="storage-picker"
            onChange={(e) => { choose(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
        </label>
        <p className="st-note">{target ? tr('保留所有旧版。新文件不会改变当前显示名。', 'All previous versions and the display name are kept.')
          : tr('重名文件会自动加序号，原始文件名会保留。', 'Duplicate names are numbered. Original names are preserved.')}</p>
        {files.length > 0 && <ul className="st-batch">{files.map((file, i) =>
          <li key={i}><FileGlyph name={file.name} /><div className="st-grow"><strong>{file.name}</strong>
            <small>{itemSize(file.size)} {file.size > stats.maxFileBytes && tr('超出限制，将跳过', 'Too large, will skip')}</small>
          </div></li>)}</ul>}
      </>}
    </div>
  </WorkspaceModal>;
}
