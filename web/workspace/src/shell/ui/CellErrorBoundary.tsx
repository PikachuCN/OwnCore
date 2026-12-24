import React from 'react';

interface CellErrorBoundaryProps {
  readonly rowKey: string;
  readonly columnKey: string;
  readonly errorLabel?: string;
  readonly retryLabel?: string;
  readonly onRetryCell?: (rowKey: string, columnKey: string) => void;
  readonly children: React.ReactNode;
}

interface CellErrorBoundaryState {
  readonly hasError: boolean;
  readonly retryEpoch: number;
}

/**
 * 单元格级局部错误隔离边界：
 * 当某一列渲染器或扩展插件单元格抛出异常时，仅在当前单元格显示可读回退与「重试」按钮，
 * 绝不拖垮整行、整张表格或整个工作台壳层。
 */
export class CellErrorBoundary extends React.Component<
  CellErrorBoundaryProps,
  CellErrorBoundaryState
> {
  public constructor(props: CellErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, retryEpoch: 0 };
  }

  public static getDerivedStateFromError(): Partial<CellErrorBoundaryState> {
    return { hasError: true };
  }

  public override componentDidUpdate(prevProps: CellErrorBoundaryProps): void {
    if (
      this.state.hasError &&
      (prevProps.rowKey !== this.props.rowKey || prevProps.columnKey !== this.props.columnKey)
    ) {
      this.setState({ hasError: false });
    }
  }

  private readonly handleRetry = (event: React.MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    const { rowKey, columnKey, onRetryCell } = this.props;
    onRetryCell?.(rowKey, columnKey);
    this.setState((prev) => ({
      hasError: false,
      retryEpoch: prev.retryEpoch + 1,
    }));
  };

  public override render(): React.ReactNode {
    if (this.state.hasError) {
      const { rowKey, columnKey, errorLabel = '单元格加载失败', retryLabel = '重试' } = this.props;
      return (
        <span
          className="inline-flex items-center gap-2 rounded-oc-xs border border-oc-notice-warm-border bg-oc-notice-warm px-2 py-0.5 text-xs text-oc-notice-warm-ink"
          role="status"
          data-testid={`cell-error-fallback-${rowKey}-${columnKey}`}
        >
          <span>{errorLabel}</span>
          <button
            type="button"
            className="cursor-pointer rounded border border-oc-notice-warm-border bg-oc-surface px-1.5 py-0.5 text-xs font-medium text-oc-accent hover:bg-oc-accent-soft"
            data-testid={`cell-retry-btn-${rowKey}-${columnKey}`}
            onClick={this.handleRetry}
          >
            {retryLabel}
          </button>
        </span>
      );
    }

    return <React.Fragment key={this.state.retryEpoch}>{this.props.children}</React.Fragment>;
  }
}
