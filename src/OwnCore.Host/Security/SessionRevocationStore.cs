using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;

namespace OwnCore.Host.Security;

public sealed record ActiveSessionRecord(
    string SessionId,
    string PrincipalId,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset ExpiresAtUtc);

/// <summary>
/// 服务端内存会话与撤销注册表（附过期条目回收）。
/// 刻意不写入业务备份包：备份恢复至新实例时绝不复活任何旧会话或旧测试令牌。
/// </summary>
public sealed class SessionRevocationStore
{
    private readonly ConcurrentDictionary<string, ActiveSessionRecord> _activeSessions = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, DateTimeOffset> _revokedSessionExpiries = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, DateTimeOffset> _revokedTokenHashes = new(StringComparer.Ordinal);

    public ActiveSessionRecord CreateSession(string principalId, TimeSpan lifetime, DateTimeOffset nowUtc)
    {
        PruneExpired(nowUtc);
        var sessionId = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(24));
        var record = new ActiveSessionRecord(sessionId, principalId, nowUtc, nowUtc.Add(lifetime));
        _activeSessions[sessionId] = record;
        return record;
    }

    public bool IsSessionValid(string? sessionId, DateTimeOffset nowUtc)
    {
        if (string.IsNullOrWhiteSpace(sessionId))
        {
            return false;
        }

        if (_revokedSessionExpiries.ContainsKey(sessionId))
        {
            return false;
        }

        if (!_activeSessions.TryGetValue(sessionId, out var record))
        {
            return false;
        }

        if (record.ExpiresAtUtc <= nowUtc)
        {
            _activeSessions.TryRemove(sessionId, out _);
            return false;
        }

        return true;
    }

    public void RevokeSession(string? sessionId, DateTimeOffset nowUtc)
    {
        if (string.IsNullOrWhiteSpace(sessionId))
        {
            return;
        }

        var expiry = nowUtc.AddHours(24);
        if (_activeSessions.TryRemove(sessionId, out var active) && active.ExpiresAtUtc > nowUtc)
        {
            expiry = active.ExpiresAtUtc;
        }

        _revokedSessionExpiries[sessionId] = expiry;
        PruneExpired(nowUtc);
    }

    public void RevokeBearerToken(string rawToken, DateTimeOffset nowUtc)
    {
        if (string.IsNullOrWhiteSpace(rawToken))
        {
            return;
        }

        _revokedTokenHashes[ComputeTokenHashHex(rawToken)] = nowUtc;
    }

    public bool IsBearerTokenRevoked(string rawToken)
    {
        if (string.IsNullOrWhiteSpace(rawToken))
        {
            return true;
        }

        return _revokedTokenHashes.ContainsKey(ComputeTokenHashHex(rawToken));
    }

    private void PruneExpired(DateTimeOffset nowUtc)
    {
        foreach (var kv in _activeSessions)
        {
            if (kv.Value.ExpiresAtUtc <= nowUtc)
            {
                _activeSessions.TryRemove(kv.Key, out _);
            }
        }

        foreach (var kv in _revokedSessionExpiries)
        {
            if (kv.Value <= nowUtc)
            {
                _revokedSessionExpiries.TryRemove(kv.Key, out _);
            }
        }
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
