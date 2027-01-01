using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace OwnCore.Host.Logging;

/// <summary>
/// 日志脱敏器：在写入磁盘前强制抹除 Bearer 令牌、Cookie、CSRF 头、常见凭据字段、GitHub Token、私钥块以及当前运行期注入的已知明文凭据。
/// </summary>
public sealed class LogRedactor
{
    private const int MaxMessageLength = 4096;

    private static readonly Regex BearerHeaderRegex =
        new(@"(?i)\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/=]{4,}", RegexOptions.Compiled);

    private static readonly Regex CookieHeaderRegex =
        new(@"(?i)\b(Set-Cookie|Cookie|X-CSRF-TOKEN)\s*[:=]\s*[^\r\n;]+", RegexOptions.Compiled);

    private static readonly Regex KeyValueSecretRegex =
        new(@"(?i)(?:""?(?:loginName|currentPassword|newPassword|passwordHash|recoveryHash|recoveryCode|setupCode|verificationCode|credential|password|secret|token|plainTextTokenOnce|apiKey|api_key|authorization|cookie)""?\s*[:=]\s*""?)([^""\s,&;}\r\n]+)", RegexOptions.Compiled);

    private static readonly Regex AgentTokenRegex =
        new(@"\boc_agt_[0-9a-f]{16,}\b", RegexOptions.Compiled | RegexOptions.IgnoreCase);

    private static readonly Regex GitHubTokenRegex =
        new(@"\b(?:gh[posu]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b", RegexOptions.Compiled);

    private static readonly Regex PemBlockRegex =
        new(@"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----", RegexOptions.Compiled);

    private readonly string[] _knownSecrets;

    public LogRedactor(IEnumerable<string?>? knownSecrets = null)
    {
        _knownSecrets = (knownSecrets ?? Array.Empty<string?>())
            .Where(s => !string.IsNullOrEmpty(s) && s.Length >= 4)
            .Select(s => s!)
            .Distinct(StringComparer.Ordinal)
            .OrderByDescending(s => s.Length)
            .ToArray();
    }

    public string Redact(string? input)
    {
        if (string.IsNullOrEmpty(input))
        {
            return string.Empty;
        }

        var text = input;

        foreach (var secret in _knownSecrets)
        {
            if (text.Contains(secret, StringComparison.Ordinal))
            {
                text = text.Replace(secret, "[REDACTED]", StringComparison.Ordinal);
            }
        }

        text = PemBlockRegex.Replace(text, "[REDACTED_PRIVATE_KEY]");
        text = GitHubTokenRegex.Replace(text, "[REDACTED_TOKEN]");
        text = AgentTokenRegex.Replace(text, "[REDACTED_AGENT_TOKEN]");
        text = BearerHeaderRegex.Replace(text, "$1 [REDACTED]");
        text = CookieHeaderRegex.Replace(text, "$1=[REDACTED]");
        text = KeyValueSecretRegex.Replace(text, m =>
        {
            var full = m.Value;
            var val = m.Groups[1].Value;
            var idx = full.LastIndexOf(val, StringComparison.Ordinal);
            return idx >= 0 ? string.Concat(full.AsSpan(0, idx), "[REDACTED]") : "[REDACTED]";
        });

        if (text.Length > MaxMessageLength)
        {
            text = string.Concat(text.AsSpan(0, MaxMessageLength), "...[TRUNCATED]");
        }

        return text;
    }
}

/// <summary>
/// 落盘日志目录或日志文件不可写时抛出的受控初始化异常（继承 IOException 保持调用方兼容），用于 Host 启动期返回确定性非零退出码。
/// </summary>
public sealed class LogStorageInitializationException : IOException
{
    public string LogDirectory { get; }
    public string StreamName { get; }

    public LogStorageInitializationException(string logDirectory, string streamName, string message, Exception innerException)
        : base(message, innerException)
    {
        LogDirectory = logDirectory;
        StreamName = streamName;
    }
}

/// <summary>
/// 线程安全、支持按大小轮转与最大保留文件数限额的 JSONL 落盘写入器。
/// 每次写入立即落盘并保持 FileShare.Read，容器删除后宿主机目录仍完整可查。
/// </summary>
public sealed class RotatingJsonlLogWriter : IDisposable
{
    private readonly string _directory;
    private readonly string _baseFileName;
    private readonly long _maxFileSizeBytes;
    private readonly int _maxRetainedFiles;
    private readonly object _sync = new();
    private FileStream? _stream;
    private long _currentSize;
    private bool _disposed;

    public string ActiveFilePath => Path.Combine(_directory, $"{_baseFileName}.jsonl");

    public RotatingJsonlLogWriter(
        string directory,
        string baseFileName,
        long maxFileSizeBytes,
        int maxRetainedFiles)
    {
        if (string.IsNullOrWhiteSpace(directory))
        {
            throw new ArgumentException("Log directory cannot be empty.", nameof(directory));
        }

        if (maxFileSizeBytes < 1024)
        {
            throw new ArgumentOutOfRangeException(nameof(maxFileSizeBytes), "MaxFileSizeBytes must be >= 1024.");
        }

        if (maxRetainedFiles < 1 || maxRetainedFiles > 100)
        {
            throw new ArgumentOutOfRangeException(nameof(maxRetainedFiles), "MaxRetainedFiles must be between 1 and 100.");
        }

        _directory = Path.GetFullPath(directory);
        _baseFileName = baseFileName;
        _maxFileSizeBytes = maxFileSizeBytes;
        _maxRetainedFiles = maxRetainedFiles;

        try
        {
            Directory.CreateDirectory(_directory);
            OpenActiveStreamLocked();
        }
        catch (Exception ex) when (ex is UnauthorizedAccessException or IOException)
        {
            throw new LogStorageInitializationException(
                _directory,
                _baseFileName,
                $"Unable to initialize writable log stream '{_baseFileName}' in directory '{_directory}': {ex.Message}",
                ex);
        }
    }

    public void WriteJsonLine(ReadOnlySpan<byte> utf8JsonPayload)
    {
        lock (_sync)
        {
            if (_disposed)
            {
                return;
            }

            var neededBytes = utf8JsonPayload.Length + 1;
            if (_stream is null)
            {
                OpenActiveStreamLocked();
            }

            if (_currentSize > 0 && _currentSize + neededBytes > _maxFileSizeBytes)
            {
                RotateLocked();
            }

            _stream!.Write(utf8JsonPayload);
            _stream.WriteByte((byte)'\n');
            _stream.Flush(flushToDisk: false);
            _currentSize += neededBytes;
        }
    }

    private void OpenActiveStreamLocked()
    {
        var path = ActiveFilePath;
        _stream = new FileStream(
            path,
            FileMode.Append,
            FileAccess.Write,
            FileShare.Read | FileShare.Delete,
            bufferSize: 4096,
            FileOptions.None);
        _currentSize = _stream.Length;
    }

    private void RotateLocked()
    {
        _stream?.Flush(flushToDisk: false);
        _stream?.Dispose();
        _stream = null;

        // 严格限额：删除超出 MaxRetainedFiles 的最旧历史文件，再依次顺移编号
        var oldestPath = Path.Combine(_directory, $"{_baseFileName}.{_maxRetainedFiles}.jsonl");
        if (File.Exists(oldestPath))
        {
            File.Delete(oldestPath);
        }

        for (var i = _maxRetainedFiles - 1; i >= 1; i--)
        {
            var src = Path.Combine(_directory, $"{_baseFileName}.{i}.jsonl");
            var dst = Path.Combine(_directory, $"{_baseFileName}.{i + 1}.jsonl");
            if (File.Exists(src))
            {
                File.Move(src, dst, overwrite: true);
            }
        }

        var active = ActiveFilePath;
        if (File.Exists(active))
        {
            var firstArchive = Path.Combine(_directory, $"{_baseFileName}.1.jsonl");
            File.Move(active, firstArchive, overwrite: true);
        }

        OpenActiveStreamLocked();
    }

    public void Dispose()
    {
        lock (_sync)
        {
            if (_disposed)
            {
                return;
            }

            _disposed = true;
            _stream?.Flush(flushToDisk: false);
            _stream?.Dispose();
            _stream = null;
        }
    }
}

public sealed class OwnCoreRedactingFileLoggerProvider : ILoggerProvider
{
    private readonly RotatingJsonlLogWriter _writer;
    private readonly LogRedactor _redactor;
    private readonly TimeProvider _timeProvider;
    private readonly LogLevel _minimumLevel;
    private readonly string _instanceName;

    public string ActiveLogFilePath => _writer.ActiveFilePath;

    public OwnCoreRedactingFileLoggerProvider(
        string logDirectory,
        string instanceName,
        long maxFileSizeBytes,
        int maxRetainedFiles,
        LogLevel minimumLevel,
        LogRedactor redactor,
        TimeProvider timeProvider)
    {
        _instanceName = instanceName;
        _minimumLevel = minimumLevel;
        _redactor = redactor;
        _timeProvider = timeProvider;
        _writer = new RotatingJsonlLogWriter(logDirectory, "runtime", maxFileSizeBytes, maxRetainedFiles);
    }

    public ILogger CreateLogger(string categoryName) =>
        new OwnCoreFileLogger(categoryName, _instanceName, _minimumLevel, _redactor, _timeProvider, _writer);

    public void Dispose() => _writer.Dispose();

    private sealed class OwnCoreFileLogger : ILogger
    {
        private readonly string _category;
        private readonly string _instanceName;
        private readonly LogLevel _minLevel;
        private readonly LogRedactor _redactor;
        private readonly TimeProvider _timeProvider;
        private readonly RotatingJsonlLogWriter _writer;

        public OwnCoreFileLogger(
            string category,
            string instanceName,
            LogLevel minLevel,
            LogRedactor redactor,
            TimeProvider timeProvider,
            RotatingJsonlLogWriter writer)
        {
            _category = category;
            _instanceName = instanceName;
            _minLevel = minLevel;
            _redactor = redactor;
            _timeProvider = timeProvider;
            _writer = writer;
        }

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => logLevel >= _minLevel && logLevel != LogLevel.None;

        public void Log<TState>(
            LogLevel logLevel,
            EventId eventId,
            TState state,
            Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            if (!IsEnabled(logLevel))
            {
                return;
            }

            var rawMsg = formatter(state, exception);
            var safeMsg = _redactor.Redact(rawMsg);
            var safeException = exception is null
                ? null
                : $"{exception.GetType().Name}: {_redactor.Redact(exception.Message)}";

            var entry = new
            {
                timestampUtc = _timeProvider.GetUtcNow().ToString("O"),
                stream = "runtime",
                instanceName = _instanceName,
                level = logLevel.ToString(),
                category = _category,
                eventId = eventId.Id,
                message = safeMsg,
                exception = safeException
            };

            var bytes = JsonSerializer.SerializeToUtf8Bytes(entry);
            _writer.WriteJsonLine(bytes);
        }
    }
}

/// <summary>
/// 独立审计日志落盘器（audit.jsonl），记录认证解锁、退出、受保护端点访问与备份/迁移运维事件；强制脱敏且支持轮转限额。
/// </summary>
public sealed class OwnCoreAuditLogger : IDisposable
{
    private readonly RotatingJsonlLogWriter? _writer;
    private readonly LogRedactor _redactor;
    private readonly TimeProvider _timeProvider;
    private readonly string _instanceName;

    public string? ActiveAuditFilePath => _writer?.ActiveFilePath;

    public OwnCoreAuditLogger(
        string? logDirectory,
        bool enabled,
        string instanceName,
        long maxFileSizeBytes,
        int maxRetainedFiles,
        LogRedactor redactor,
        TimeProvider timeProvider)
    {
        _instanceName = instanceName;
        _redactor = redactor;
        _timeProvider = timeProvider;
        if (enabled && !string.IsNullOrWhiteSpace(logDirectory))
        {
            _writer = new RotatingJsonlLogWriter(logDirectory, "audit", maxFileSizeBytes, maxRetainedFiles);
        }
    }

    public void Record(
        string action,
        string outcome,
        string? principalKind = null,
        string? authScheme = null,
        string? detail = null,
        string? correlationId = null)
    {
        if (_writer is null)
        {
            return;
        }

        var entry = new
        {
            timestampUtc = _timeProvider.GetUtcNow().ToString("O"),
            stream = "audit",
            instanceName = _instanceName,
            action = _redactor.Redact(action),
            outcome = _redactor.Redact(outcome),
            principalKind = principalKind ?? "Anonymous",
            authScheme = authScheme ?? "None",
            correlationId,
            detail = string.IsNullOrEmpty(detail) ? null : _redactor.Redact(detail)
        };

        var bytes = JsonSerializer.SerializeToUtf8Bytes(entry);
        _writer.WriteJsonLine(bytes);
    }

    public void Dispose() => _writer?.Dispose();
}
