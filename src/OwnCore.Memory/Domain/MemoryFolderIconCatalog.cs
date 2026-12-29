using System.Collections.Frozen;
using OwnCore.Memory.Contracts;

namespace OwnCore.Memory.Domain;

/// <summary>
/// 记忆空间与多级分类文件夹内置离线矢量图标白名单目录（WS-13 #4/#5）：
/// - 严格限定为语义化内置离线矢量图标键值，拒绝任意外链 URL、data URI、内联脚本或未注册键值；
/// - 写入侧（创建/更新）遇到非 null 且不在白名单内的键值一律 Fail-Closed 抛出 422 INVALID_FOLDER_ICON_KEY；
/// - 读取侧（数据库旧记录或存量未知键值）遇到未识别键值安全归一化回落为 null（默认文件夹图标），确保零崩溃与平滑演进。
/// </summary>
internal static class MemoryFolderIconCatalog
{
    public static readonly FrozenSet<string> AllowedCustomIconKeys = new[]
    {
        "folder-life",
        "folder-family",
        "folder-travel",
        "folder-work",
        "folder-project",
        "folder-study",
        "folder-health",
        "folder-finance",
        "folder-media"
    }.ToFrozenSet(StringComparer.Ordinal);

    public static bool IsValidCustomIconKey(string? rawIconKey) =>
        !string.IsNullOrEmpty(rawIconKey) && AllowedCustomIconKeys.Contains(rawIconKey);

    public static string? ValidateWriteIconKeyOrThrow(
        string? rawIconKey,
        string? spaceId = null,
        string? folderId = null)
    {
        if (rawIconKey is null)
        {
            return null;
        }

        if (!AllowedCustomIconKeys.Contains(rawIconKey))
        {
            throw new MemoryDomainException(
                422,
                MemoryContractErrorCodes.InvalidFolderIconKey,
                $"Invalid folder iconKey '{rawIconKey}'. Must be null (default icon) or one of the built-in offline vector icon keys.",
                spaceId: spaceId,
                folderId: folderId);
        }

        return rawIconKey;
    }

    public static string? NormalizeReadIconKeyOrNull(string? dbValue) =>
        dbValue is not null && AllowedCustomIconKeys.Contains(dbValue)
            ? dbValue
            : null;
}
