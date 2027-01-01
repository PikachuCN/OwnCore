using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Options;

namespace OwnCore.Host.Security;

// Only the local password method is available. No registration, portable user table or password-based encryption.
internal sealed class OwnerPasswords
{
    private const string Subject = OwnCoreAuthConstants.OwnerPrincipalId;
    private readonly IPasswordHasher<string> _hasher = new PasswordHasher<string>(
        Options.Create(new PasswordHasherOptions { IterationCount = 220_000 }));

    internal static string RandomCode() => WebEncoders.Base64UrlEncode(RandomNumberGenerator.GetBytes(18));

    internal static string? Name(string? value)
    {
        if (string.IsNullOrEmpty(value) || value.Length > 256) return null;
        var name = value.Normalize();
        var count = 0;
        foreach (var rune in name.EnumerateRunes())
        {
            if (++count > 64 || !(Rune.IsLetterOrDigit(rune) || rune.Value is '.' or '-' or '_')) return null;
        }
        return count >= 2 ? name : null;
    }

    internal static string? Normalize(string? value)
    {
        if (string.IsNullOrEmpty(value) || value.Length > 512) return null;
        var password = value.Normalize(NormalizationForm.FormC);
        return password.EnumerateRunes().Count() is >= 15 and <= 128 ? password : null;
    }

    internal static bool IsWeak(string name, string password, params string?[] excluded)
    {
        if (excluded.Any(s => s is not null && password == s.Normalize())) return true;
        var folded = string.Concat(password.Where(char.IsLetterOrDigit)).ToLowerInvariant();
        // Small, local policy for obvious repeats, keyboard sequences and product/account defaults.
        if (password.EnumerateRunes().Distinct().Take(4).Count() < 4 || folded.Length == 0) return true;
        var account = string.Concat(name.Where(char.IsLetterOrDigit)).ToLowerInvariant();
        if (folded == account || folded.TrimEnd("0123456789".ToCharArray()) is
            "password" or "passwordpassword" or "p4ssw0rd" or "passw0rd" or "letmein" or "iloveyou" or
            "qwerty" or "qwertyuiop" or "administrator" or "admin" or "owncore" or "changeme" or "密码") return true;
        if (folded.Length >= 8 && (account.Length > 0 && folded.TrimEnd("0123456789".ToCharArray()) == account
            || "12345678901234567890123456789098765432109876543210".Contains(folded, StringComparison.Ordinal)
            || "qwertyuiopasdfghjklzxcvbnm".Contains(folded, StringComparison.Ordinal)
            || "abcdefghijklmnopqrstuvwxyz".Contains(folded, StringComparison.Ordinal))) return true;
        return Enumerable.Range(1, Math.Min(12, password.Length / 2))
            .Any(n => password.Length % n == 0 && password.AsSpan(n).SequenceEqual(password.AsSpan(0, password.Length - n)));
    }

    internal string Hash(string normalized) => _hasher.HashPassword(Subject, normalized);

    internal PasswordVerificationResult Verify(string hash, string? normalized)
    {
        // Even a malformed name or password incurs one real verification.
        var result = _hasher.VerifyHashedPassword(Subject, hash, normalized ?? string.Empty);
        return normalized is null ? PasswordVerificationResult.Failed : result;
    }

    internal static bool KnownFormat(string hash)
    {
        // Reject damaged/unknown Identity records before passing them to the framework.
        // No salt, subkey or password algorithm is implemented here.
        Span<byte> data = stackalloc byte[256];
        if (hash.Length > 344 || !Convert.TryFromBase64String(hash, data, out int size)) return false;
        return size == 49 && data[0] == 0 || size == 61 && data[0] == 1
            && System.Buffers.Binary.BinaryPrimitives.ReadUInt32BigEndian(data[1..]) <= 2
            && System.Buffers.Binary.BinaryPrimitives.ReadUInt32BigEndian(data[5..]) is > 0 and <= 2_000_000
            && System.Buffers.Binary.BinaryPrimitives.ReadUInt32BigEndian(data[9..]) == 16;
    }
}
