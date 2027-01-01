import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import './harness.css';
import { I18nProvider } from '../src/shell/i18n';
import { MemoryFixtureSandboxModal } from './MemoryFixtureSandboxModal';
import { PageLayoutFixture } from './PageLayoutFixture';
import { WidgetFixture } from './WidgetFixture';
import { FeedbackFixture } from './FeedbackFixture';
import { SelectFixture } from './SelectFixture';

function IsolatedHarnessApp(): React.JSX.Element {
  const [pages, setPages] = useState(false);
  const [widgets, setWidgets] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [sandboxTab, setSandboxTab] = useState<'explorer_proto' | 'datalist_fixture'>(
    'datalist_fixture',
  );

  if (location.hash === '#feedback') return <FeedbackFixture />;
  if (pages) return <PageLayoutFixture />;
  if (widgets) return <WidgetFixture />;
  return (
    <main
      className="mx-auto flex min-h-screen max-w-4xl flex-col gap-4 p-6"
      data-testid="ws12-isolated-test-harness"
    >
      <header className="rounded-oc-lg border border-oc-border bg-oc-surface p-4 shadow-oc-sm">
        <h1 className="text-base font-semibold text-oc-ink-strong">
          OwnCore WS-12 隔离组件与原型测试页（仅自动化验收使用，不进入正式构建）
        </h1>
        <p className="mt-1 text-xs text-oc-ink-secondary">
          本页独立挂载通用列表夹具与多级目录/图文预览原型，仅用于测试通用前端组件交互与容错边界，不暴露于任何用户界面。
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" data-testid="open-page-fixture" onClick={() => setPages(true)}>
            页面布局注册
          </button>
          <button type="button" data-testid="open-widget-fixture" onClick={() => setWidgets(true)}>
            组件注册与故障隔离
          </button>
          <button
            type="button"
            className="oc-btn oc-btn-primary text-xs"
            data-testid="open-component-fixture-btn"
            onClick={() => {
              setSandboxTab('datalist_fixture');
              setModalOpen(true);
            }}
          >
            打开列表组件夹具
          </button>
          <button
            type="button"
            className="oc-btn text-xs"
            data-testid="open-explorer-prototype-btn"
            onClick={() => {
              setSandboxTab('explorer_proto');
              setModalOpen(true);
            }}
          >
            打开多级目录与预览原型
          </button>
        </div>
      </header>

      <SelectFixture />
      <MemoryFixtureSandboxModal
        open={modalOpen}
        initialSandboxTab={sandboxTab}
        onClose={() => setModalOpen(false)}
      />
    </main>
  );
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <I18nProvider>
        <IsolatedHarnessApp />
      </I18nProvider>
    </React.StrictMode>,
  );
}
