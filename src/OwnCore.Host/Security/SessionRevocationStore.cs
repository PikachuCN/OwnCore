using System.Security.Cryptography;
using System.Text;

namespace OwnCore.Host.Security;

public sealed record ActiveSessionRecord(
    string SessionId,
    string PrincipalId,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset ExpiresAtUtc)
{
    internal string Row { get; } = Guid.NewGuid().ToString("N");
    internal string View { get; } = Guid.NewGuid().ToString("N");
    internal string Browser { get; init; } = "desktop";
    internal long Generation { get; init; }
    internal DateTimeOffset Seen { get; set; } = CreatedAtUtc;
}

/// <summary>
/// 服务端内存会话与撤销注册表（附过期条目回收）。
/// 刻意不写入业务备份包：备份恢复至新实例时绝不复活任何旧会话或旧测试令牌。
/// </summary>
public sealed class SessionRevocationStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, ActiveSessionRecord> _active = new(StringComparer.Ordinal);
    private readonly HashSet<string> _revokedTokens = new(StringComparer.Ordinal);
    private long _revision;
    private long _fence;
    private long _generation;

    internal long Fence => Interlocked.Read(ref _fence);

    internal void ReplaceGeneration(long generation)
    {
        lock (_gate)
        {
            _generation = generation;
            _active.Clear();
            _revision++;
            Interlocked.Increment(ref _fence);
        }
    }

    internal ActiveSessionRecord? Issue(string? previous, TimeSpan lifetime, DateTimeOffset now, string browser, long generation, long fence)
    {
        lock (_gate)
        {
            Prune(now);
            if (_generation != generation || Fence != fence || _active.Count >= 128) return null;
            if (previous is not null && !_active.Remove(previous)) return null;
            var key = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
            var session = new ActiveSessionRecord(key, OwnCoreAuthConstants.OwnerPrincipalId, now, now.Add(lifetime))
                { Browser = browser, Generation = generation };
            _active.Add(key, session);
            _revision++;
            return session;
        }
    }

    internal ActiveSessionRecord? Find(string? id, DateTimeOffset now)
    {
        lock (_gate)
        {
            if (id is null || !_active.TryGetValue(id, out var record) || record.ExpiresAtUtc <= now
                || record.Generation != _generation || record.PrincipalId != OwnCoreAuthConstants.OwnerPrincipalId)
                return null;
            record.Seen = now;
            return record;
        }
    }

    public bool IsSessionValid(string? sessionId, DateTimeOffset nowUtc) => Find(sessionId, nowUtc) is not null;

    internal object? List(string current, DateTimeOffset now)
    {
        lock (_gate)
        {
            Prune(now);
            if (!_active.ContainsKey(current)) return null;
            return new
            {
                revision = _revision,
                sessions = _active.Values.OrderByDescending(s => s.SessionId == current).ThenByDescending(s => s.CreatedAtUtc)
                    .Select(s => new { reference = s.Row, current = s.SessionId == current, s.Browser,
                        method = "password", s.CreatedAtUtc, lastActiveAtUtc = s.Seen, s.ExpiresAtUtc }).ToArray()
            };
        }
    }

    internal bool Revoke(string current, string scope, string? target, long revision, DateTimeOffset now)
    {
        lock (_gate)
        {
            Prune(now);
            if (!_active.ContainsKey(current) || revision != _revision) return false;
            var ids = _active.Values.Where(s => scope switch
            {
                "one" => target == s.Row && s.SessionId != current,
                "others" => target is null && s.SessionId != current,
                "all" => target is null,
                _ => false
            }).Select(s => s.SessionId).ToArray();
            if (ids.Length == 0) return false;
            foreach (var id in ids) _active.Remove(id);
            _revision++;
            Interlocked.Increment(ref _fence);
            return true;
        }
    }

    public void RevokeSession(string? sessionId, DateTimeOffset nowUtc)
    {
        lock (_gate)
        {
            if (sessionId is not null && _active.Remove(sessionId))
            {
                _revision++;
                Interlocked.Increment(ref _fence);
            }
            Prune(nowUtc);
        }
    }

    private void Prune(DateTimeOffset now)
    {
        foreach (var id in _active.Values.Where(s => s.ExpiresAtUtc <= now).Select(s => s.SessionId).ToArray())
        {
            _active.Remove(id);
            _revision++;
        }
    }

    public void RevokeBearerToken(string rawToken, DateTimeOffset nowUtc)
    {
        if (!string.IsNullOrWhiteSpace(rawToken)) lock (_gate) _revokedTokens.Add(ComputeTokenHashHex(rawToken));
    }

    public bool IsBearerTokenRevoked(string rawToken)
    {
        lock (_gate) return string.IsNullOrWhiteSpace(rawToken) || _revokedTokens.Contains(ComputeTokenHashHex(rawToken));
    }

    public static bool FixedTimeSecretEquals(string? provided, string? expected)
    {
        if (string.IsNullOrEmpty(provided) || string.IsNullOrEmpty(expected))
        {
            return false;
        }

        var left = SHA256.HashData(Encoding.UTF8.GetBytes(provided));
        var right = SHA256.HashData(Encoding.UTF8.GetBytes(expected));
        return CryptographicOperations.FixedTimeEquals(left, right);
    }

    private static string ComputeTokenHashHex(string rawToken)
    {
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(rawToken));
        return Convert.ToHexStringLower(hash);
    }
}

/// <summary>
/// 运行期凭据提供器（来自环境变量或自动化测试注入，绝不从入库配置文件读取）。
/// </summary>
public sealed class RuntimeCredentials
{
    public string? OwnerUnlockCredential { get; }
    public string? OwnerApiToken { get; }
    public string? RestrictedTestToken { get; }
    public bool RestrictedTestTokensEnabled { get; }

    public RuntimeCredentials(
        string? ownerUnlockCredential,
        string? ownerApiToken,
        string? restrictedTestToken,
        bool restrictedTestTokensEnabled)
    {
        OwnerUnlockCredential = ownerUnlockCredential;
        OwnerApiToken = ownerApiToken;
        RestrictedTestToken = restrictedTestTokensEnabled ? restrictedTestToken : null;
        RestrictedTestTokensEnabled = restrictedTestTokensEnabled;
    }
}
