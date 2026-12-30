import { useCallback, useEffect, useRef, useState } from 'react';
import { WorkspaceModal } from '../../shell/ui/WorkspaceModal';
import { TechnicalDetails } from '../../shell/TechnicalDetails';
import { OwnCoreApiError } from '../../shell/apiClient';
import { FileGlyph, Glyph, Pager, Status, useRead } from './common';
import { filesApi, type Batch, type BatchItem, type Resource, type SelectedFile, type Stats } from './filesApi';
import { fileDigest, hasDigest, readDestination, sameDestination, type Destination } from './importChecks';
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
  existingId?: string;
  close: () => void;
  inspect: (resourceId: string, versionId: string) => void;
  changed: () => void;
  history: () => void;
}

function DestinationSummary({ destination }: { destination: Destination }) {
  const { tr } = useWords();
  const { file, path } = destination;
  return <div className="st-destination" data-testid="storage-destination-summary">
    <div className="st-row">
      <span className="st-ver">{file ? tr('添加新版本', 'Add version') : tr('新导入', 'New import')}</span>
      {file && <><strong>{file.displayName}</strong>
        <span className="st-note">{tr('当前', 'Current')} V{file.versions[0]?.number}</span></>}
    </div>
    <div className="st-note">{[tr('全部文件', 'All files'), ...path.map((folder) => folder.name)].join(' / ')}</div>
    {file && <TechnicalDetails compact items={[
      { label: tr('目标资源 ID', 'Target resource ID'), value: file.resourceId, valueTestId: 'storage-target-id' },
    ]} />}
  </div>;
}

const canResume = (item: BatchItem) => item.status !== 'succeeded'
  && !['INVALID_NAME', 'INVALID_DIGEST', 'INVALID_LENGTH', 'FILE_TOO_LARGE', 'REVISION_CONFLICT']
    .includes(item.errorCode ?? '');

export function ImportDialog({ stats, target, folderId, existingId, close, inspect, changed, history }: ImportProps) {
  const { tr, locale } = useWords();
  const [files, setFiles] = useState<SelectedFile[]>([]);
  const [request, setRequest] = useState({ id: existingId });
  const [progress, setProgress] = useState<Batch>();
  const [error, setError] = useState('');
  const [uploading, setUploading] = useState(false);
  const [checking, setChecking] = useState('');
  const [activeItem, setActiveItem] = useState('');
  const controller = useRef<AbortController | null>(null);
  const view = useRead(useCallback(async (signal) => {
    const batch = request.id ? await filesApi.batch(request.id, signal) : undefined;
    if (request.id && batch?.batchId !== request.id) throw 'STORAGE_NOT_FOUND';
    const source = batch ?? { targetResourceId: target?.resourceId ?? null,
      expectedRevision: target?.revision ?? null, folderId: target ? null : folderId };
    return { batch, source, destination: await readDestination(source, signal) };
  }, [request, target, folderId]));
  const shown = progress ?? view.value?.batch;
  const destination = view.value?.destination;
  const busy = uploading || !!checking;
  const stale = destination?.stale && (!shown || shown.items.some((i) => i.status !== 'succeeded'));
  const legacy = shown?.items.some((i) => canResume(i) && !hasDigest(i.expectedSha256));
  const itemSize = (size: number) => size > stats.maxFileBytes
    ? size.toLocaleString(locale) + tr(' 字节', ' bytes') : bytes(size);
  const successful = shown?.items.filter((item) => item.status === 'succeeded').length ?? 0;
  const failed = shown?.items.filter((item) => item.status === 'failed').length ?? 0;

  useEffect(() => () => controller.current?.abort(), []);

  async function choose(selected: File[]) {
    if (controller.current) return;
    setFiles([]);
    setError('');
    if (selected.length > (target ? 1 : stats.maxBatchItems)) {
      setError(target ? tr('新版本只接受一个文件。', 'Choose one file for a version.')
        : tr(`每批最多 ${stats.maxBatchItems} 项。`, `Up to ${stats.maxBatchItems} files per batch.`));
      return;
    }
    const active = new AbortController();
    controller.current = active;
    const { signal } = active;
    try {
      const prepared: SelectedFile[] = [];
      for (const file of selected) {
        setChecking(tr(`正在校验 ${prepared.length + 1}/${selected.length}…`, `Verifying ${prepared.length + 1}/${selected.length}…`));
        const sha256 = file.size > stats.maxFileBytes ? null : await fileDigest(file, signal);
        signal.throwIfAborted();
        prepared.push({ file, sha256 });
      }
      setFiles(prepared);
    } catch (cause) {
      setError(signal.aborted ? tr('已停止校验，未建立导入批次。', 'Verification stopped. No batch created.') : problem(cause, tr));
    } finally {
      controller.current = null;
      setChecking('');
    }
  }

  async function send(retry?: { item: BatchItem; file: File }) {
    if (controller.current || !view.value || !destination || stale) return;
    if (retry && (!shown || !canResume(retry.item) || !hasDigest(retry.item.expectedSha256))) return;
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
    let refresh = false;
    let checkingRetry = !!retry;
    try {
      if (retry) {
        setChecking(tr('正在核对原件…', 'Verifying the original…'));
        if (await fileDigest(retry.file, signal) !== retry.item.expectedSha256) {
          setError(tr('与首次选择的文件内容不一致，未上传。请重新选择原件。',
            'The contents differ from the first selection. Nothing uploaded. Reselect the original.'));
          return;
        }
        setChecking('');
        checkingRetry = false;
      }
      // 选文件期间目标可能变化。服务端仍以原批次的摘要和修订号做最终检查。
      const current = await readDestination(view.value.source, signal);
      if (!sameDestination(destination, current)) {
        refresh = true;
        if (!current.stale) setError(tr('目标目录已变化，请核对后重试。', 'The folder changed. Check the destination and retry.'));
        return;
      }
      if (!record) {
        record = await filesApi.startBatch(files, view.value.source, signal);
        setProgress(record);
      }
      refresh = true;
      const queue = retry ? [{ ...retry, sha256: retry.item.expectedSha256 }]
        : record.items.map((item, index) => ({ item, ...files[index] }));
      for (const { item, file, sha256 } of queue) {
        if (signal.aborted) break;
        if (!retry && item.status !== 'pending') continue;
        if (!file || file.name !== item.originalName || file.size !== item.byteLength
          || !hasDigest(item.expectedSha256) || sha256 !== item.expectedSha256) throw 'DIGEST_MISMATCH';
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
        setProgress(record);
      }
      setFiles([]);
      if (signal.aborted) setError(tr('已停止上传。待传项可从导入记录继续。', 'Upload stopped. Resume pending items from history.'));
    } catch (e) {
      if (e instanceof OwnCoreApiError && e.errorCode === 'REVISION_CONFLICT') refresh = true;
      setError(signal.aborted && checkingRetry
        ? tr('已停止校验，未上传。仍可重新选择原件。', 'Verification stopped. Nothing uploaded. You can reselect the file.')
        : problem(signal.aborted ? 'INTERRUPTED' : e, tr));
    } finally {
      // 即使中断或遗失响应，也按原批次回读结果与最新目标，不自动重发。
      if (refresh) {
        setRequest({ id: record?.batchId });
        changed();
      }
      controller.current = null;
      setProgress(undefined);
      setChecking('');
      setActiveItem('');
      setUploading(false);
    }
  }

  const title = shown || request.id ? tr('导入结果', 'Import results')
    : target ? tr('添加新版本', 'Add version') : tr('导入文件', 'Import files');
  return <WorkspaceModal open title={title} breadcrumb={shown ? date(shown.createdAtUtc, locale, true)
    : undefined} testId="storage-import"
    isDirty={!shown && files.length > 0} isSaving={busy} onClose={close}
    labels={{ savingWaitHint: checking || tr('正在上传…', 'Uploading…') }}
    footer={({ requestCancel }) => busy ?
      <button className="oc-btn" data-testid="storage-stop" onClick={() => controller.current?.abort()}>
        {checking ? tr('停止校验', 'Stop verification') : tr('停止上传', 'Stop upload')}
      </button> : <>
        {shown && <button className="oc-btn" onClick={history}>{tr('全部记录', 'All imports')}</button>}
        <button className={shown ? 'oc-btn oc-btn-primary' : 'oc-btn'} data-testid="storage-import-close"
          onClick={requestCancel}>{shown ? tr('完成', 'Done') : tr('取消', 'Cancel')}</button>
        {!shown && !request.id && <button className="oc-btn oc-btn-primary" disabled={!files.length || stale || !destination}
          data-testid="storage-start" onClick={() => void send()}>
          <Glyph name="upload" />{target ? tr('保存为新版本', 'Save version') : tr('开始导入', 'Import')}
        </button>}
      </>}>
    <div className="st-stack">
      {destination && <DestinationSummary destination={destination} />}
      {stale && <p role="alert" data-testid="storage-retry-blocked" className="st-alert">
        {tr('目标文件已改名、移动或更新。请重新打开文件，核对后再点“添加新版本”。',
          'The file was renamed, moved or updated. Reopen the current file and start a new version.')}
      </p>}
      {!stale && legacy && <p role="alert" data-testid="storage-retry-blocked" className="st-alert">
        {tr('原批次缺少校验信息，相关文件无法补传。请核对目标后重新发起导入或添加新版本。',
          'Items without an original checksum cannot be resumed. Check the destination and start a new import or version.')}
      </p>}
      {error && <p role="alert" className="st-alert">{error}</p>}
      {!destination ? view.fallback : shown ? <>
        <div role="status" data-testid="storage-receipt" data-complete={String(!uploading)} className="st-row">
          <strong>{tr(`共 ${shown.items.length} 项`, `${shown.items.length} items`)}</strong>
          <span className="oc-pill oc-pill-success">{tr('成功', 'Saved')} {successful}</span>
          <span className={failed ? 'oc-pill oc-pill-warn' : 'oc-pill oc-pill-neutral'}>{tr('失败', 'Failed')} {failed}</span>
          <span className="st-note">{tr('待传', 'Pending')} {shown.items.length - successful - failed}</span>
        </div>
        <ul className="st-batch">
          {shown.items.map((item) => {
            const done = item.status === 'succeeded';
            const retryable = !stale && canResume(item) && hasDigest(item.expectedSha256);
            return <li key={item.itemId} data-testid="storage-receipt-row" data-status={item.status}>
              <FileGlyph name={item.originalName} />
              <div className="st-grow">
                <strong>{item.originalName}</strong>
                <small>{itemSize(item.byteLength)} · {activeItem === item.itemId ? tr('上传中…', 'Uploading…')
                  : done ? tr('已保存', 'Saved') : canResume(item) && !hasDigest(item.expectedSha256)
                    ? tr('缺少校验信息', 'No original checksum')
                    : item.errorCode ? problem(item.errorCode, tr) : tr('待上传', 'Pending')}</small>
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
      </> : !stale && <>
        <label className="st-drop st-picker" onDragOver={(e) => e.preventDefault()} onDrop={(e) => {
          e.preventDefault();
          if (!busy) void choose(Array.from(e.dataTransfer.files));
        }}>
          <Glyph name="upload" />
          <strong>{target ? tr('选择新版本文件', 'Choose a new version') : tr('选择文件或拖放到这里', 'Choose or drop files here')}</strong>
          <small>{tr(`单件上限 ${bytes(stats.maxFileBytes)}`, `Up to ${bytes(stats.maxFileBytes)} each`)}
            {!target && tr(` · 每批最多 ${stats.maxBatchItems} 项`, ` · ${stats.maxBatchItems} per batch`)}</small>
          <input type="file" multiple={!target} disabled={busy} data-testid="storage-picker"
            onChange={(e) => { void choose(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
        </label>
        <p className="st-note">{target ? tr('保留所有旧版。新文件不会改变当前显示名。', 'All previous versions and the display name are kept.')
          : tr('重名文件会自动加序号，原始文件名会保留。', 'Duplicate names are numbered. Original names are preserved.')}</p>
        {files.length > 0 && <ul className="st-batch">{files.map(({ file }, i) =>
          <li key={i}><FileGlyph name={file.name} /><div className="st-grow"><strong>{file.name}</strong>
            <small>{itemSize(file.size)} {file.size > stats.maxFileBytes && tr('超出限制，将跳过', 'Too large, will skip')}</small>
          </div></li>)}</ul>}
      </>}
    </div>
  </WorkspaceModal>;
}
