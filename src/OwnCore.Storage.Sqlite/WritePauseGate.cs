using OwnCore.Hosting.Storage;

namespace OwnCore.Storage.Sqlite;

/// <summary>
/// 全系统一致性备份停写栅栏实现。
/// 拒绝新写入并异步等待在途写事务自然结束（绝不强杀事务）；超时、失败或取消必释放停写。
/// </summary>
public sealed class WritePauseGate : IWritePauseGate
{
    private readonly object _sync = new();
    private bool _isPaused;
    private int _inFlightWrites;
    private TaskCompletionSource<bool>? _drainedTcs;

    public bool IsPaused
    {
        get
        {
            lock (_sync)
            {
                return _isPaused;
            }
        }
    }

    public int InFlightWriteCount
    {
        get
        {
            lock (_sync)
            {
                return _inFlightWrites;
            }
        }
    }

    public bool TryEnterWriteActivity(out IDisposable? writeHandle)
    {
        lock (_sync)
        {
            if (_isPaused)
            {
                writeHandle = null;
                return false;
            }

            _inFlightWrites++;
            writeHandle = new WriteActivityHandle(this);
            return true;
        }
    }

    public async Task<IDisposable> PauseNewWritesAndDrainAsync(
        TimeSpan maxWaitForInFlightWrites,
        CancellationToken ct = default)
    {
        if (maxWaitForInFlightWrites <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(
                nameof(maxWaitForInFlightWrites),
                "Drain timeout must be positive.");
        }

        ct.ThrowIfCancellationRequested();

        Task? drainTask;
        lock (_sync)
        {
            if (_isPaused)
            {
                throw new InvalidOperationException("A consistent backup write-pause is already active.");
            }

            _isPaused = true;
            if (_inFlightWrites == 0)
            {
                drainTask = null;
            }
            else
            {
                _drainedTcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                drainTask = _drainedTcs.Task;
            }
        }

        if (drainTask is null)
        {
            return new PauseLease(this);
        }

        try
        {
            await drainTask.WaitAsync(maxWaitForInFlightWrites, ct).ConfigureAwait(false);
            return new PauseLease(this);
        }
        catch
        {
            ReleasePause();
            throw;
        }
    }

    private void ExitWriteActivity()
    {
        TaskCompletionSource<bool>? toComplete = null;
        lock (_sync)
        {
            if (_inFlightWrites > 0)
            {
                _inFlightWrites--;
            }

            if (_isPaused && _inFlightWrites == 0 && _drainedTcs is not null)
            {
                toComplete = _drainedTcs;
                _drainedTcs = null;
            }
        }

        toComplete?.TrySetResult(true);
    }

    private void ReleasePause()
    {
        lock (_sync)
        {
            _isPaused = false;
            _drainedTcs = null;
        }
    }

    private sealed class WriteActivityHandle : IDisposable
    {
        private WritePauseGate? _gate;

        public WriteActivityHandle(WritePauseGate gate) => _gate = gate;

        public void Dispose()
        {
            var gate = Interlocked.Exchange(ref _gate, null);
            gate?.ExitWriteActivity();
        }
    }

    private sealed class PauseLease : IDisposable
    {
        private WritePauseGate? _gate;

        public PauseLease(WritePauseGate gate) => _gate = gate;

        public void Dispose()
        {
            var gate = Interlocked.Exchange(ref _gate, null);
            gate?.ReleasePause();
        }
    }
}
