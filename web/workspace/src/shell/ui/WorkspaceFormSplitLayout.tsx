import React from 'react';

export interface WorkspaceFormSplitLayoutProps {
  readonly primary: React.ReactNode;
  readonly aside: React.ReactNode;
  readonly topBanner?: React.ReactNode;
  readonly bottomSlot?: React.ReactNode;
  readonly testId?: string;
}

/**
 * WS-13 #2 复杂表单弹窗可复用宽屏主辅双栏布局骨架（零业务模块耦合）：
 * - 桌面宽屏（>=1000px，desktop 断点）采用「左侧主内容区 + 右侧属性/归属/有效期与范围说明栏」双栏排布，充分利用横向空间并显著缩短纵向滚动；
 * - 平板与手机窄屏（<1000px）严格按自然 DOM 顺序流式回退为单列（主内容标题/正文始终在最前，零 CSS order 跳序，保证 Tab 键盘顺序一致且不遮挡底部操作栏）。
 */
export function WorkspaceFormSplitLayout({
  primary,
  aside,
  topBanner,
  bottomSlot,
  testId = 'workspace-form-split',
}: WorkspaceFormSplitLayoutProps): React.JSX.Element {
  return (
    <div className="flex flex-col gap-4" data-testid={testId}>
      {topBanner ? <div data-testid={`${testId}-top`}>{topBanner}</div> : null}
      <div
        data-testid={`${testId}-grid`}
        className="grid grid-cols-1 items-start gap-4 desktop:grid-cols-[minmax(0,1.36fr)_minmax(320px,0.96fr)] desktop:gap-5"
      >
        <div className="flex min-w-0 flex-col gap-3.5" data-testid={`${testId}-primary`}>
          {primary}
        </div>
        <div className="flex min-w-0 flex-col gap-3.5" data-testid={`${testId}-aside`}>
          {aside}
        </div>
      </div>
      {bottomSlot ? <div data-testid={`${testId}-bottom`}>{bottomSlot}</div> : null}
    </div>
  );
}
