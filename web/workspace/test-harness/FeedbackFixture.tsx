import { useState } from 'react';
import { WorkspaceAlert, WorkspaceFormHint } from '../src/shell/ui/WorkspaceFeedback';
import { WorkspaceModal } from '../src/shell/ui/WorkspaceModal';
import { WorkspaceToastProvider, useWorkspaceToast } from '../src/shell/ui/WorkspaceToast';

function Examples({ switchUser }: { switchUser: () => void }) {
  const [first, setFirst] = useState(true);
  const [second, setSecond] = useState(true);
  const [open, setOpen] = useState(false);
  const toast = useWorkspaceToast();
  const notify = (key: string) =>
    toast.show({ key: 'fixture:' + key, message: '操作已完成。', testId: 'result-' + key });
  return <main className="mx-auto max-w-xl p-4" data-testid="feedback-fixture">
    <h1>操作反馈</h1>
    {first && <WorkspaceAlert data-testid="first" dismissLabel="关闭第一条" onDismiss={() => setFirst(false)}>
      已定位到文件夹。
    </WorkspaceAlert>}
    {second && <WorkspaceAlert data-testid="second" tone="success" dismissLabel="关闭第二条"
      onDismiss={() => setSecond(false)}>目录已更新。</WorkspaceAlert>}
    <WorkspaceAlert data-testid="conflict" tone="danger">版本冲突。请重新读取后再试。</WorkspaceAlert>
    <WorkspaceAlert data-testid="risk" tone="warning">此操作无法撤销。</WorkspaceAlert>
    <WorkspaceFormHint id="required-version">请先保存版本。</WorkspaceFormHint>
    <button type="button" disabled aria-describedby="required-version">导出</button>
    <div className="flex flex-wrap gap-2">
      {['a', 'b', 'c'].map(key =>
        <button className="oc-btn" type="button" key={key} data-testid={'show-' + key}
          onClick={() => notify(key)}>完成 {key}</button>)}
      <button className="oc-btn" type="button" data-testid="open-dialog" onClick={() => setOpen(true)}>打开弹窗</button>
      <button className="oc-btn" type="button" data-testid="switch" onClick={switchUser}>切换身份</button>
    </div>
    <WorkspaceModal testId="feedback-dialog" open={open} title="示例" isDirty={false} mobileFullscreen
      onClose={() => setOpen(false)}>
      <button className="oc-btn" type="button" data-testid="in-dialog" onClick={() => notify('d')}>完成 d</button>
    </WorkspaceModal>
  </main>;
}

export function FeedbackFixture() {
  const [epoch, setEpoch] = useState(0);
  return <WorkspaceToastProvider key={epoch}>
    <Examples switchUser={() => setEpoch(value => value + 1)} />
  </WorkspaceToastProvider>;
}
