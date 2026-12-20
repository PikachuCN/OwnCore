using Microsoft.AspNetCore.Http;
using OwnCore.Core.Security;

namespace OwnCore.Hosting.Security;

/// <summary>
/// 向业务模块端点公开的只读 AccessContext 访问入口（不包含任何构造、收窄或篡改能力）。
/// </summary>
public static class HttpContextAccessReader
{
    internal static readonly object HttpContextItemKey = new();

    public static bool TryGetAccessContext(HttpContext httpContext, out AccessContext? accessContext)
    {
        ArgumentNullException.ThrowIfNull(httpContext);
        if (httpContext.Items.TryGetValue(HttpContextItemKey, out var value) && value is AccessContext ctx)
        {
            accessContext = ctx;
            return true;
        }

        accessContext = null;
        return false;
    }
}

/// <summary>
/// 唯一允许跨程序集构造、收窄并向 HttpContext 挂载可信 AccessContext 的内部签发器。
/// 仅通过 InternalsVisibleTo 对 OwnCore.Host 开放，业务模块无法调用或伪造身份。
/// </summary>
internal static class TrustedAccessContextIssuer
{
    internal static AccessContext CreateAuthenticated(
        Principal principal,
        string entryModule,
        IEnumerable<string> grantedCapabilities,
        ResourceScope authorizedScope,
        ServerProvenance serverProvenance)
    {
        return new AccessContext(
            principal,
            entryModule,
            grantedCapabilities,
            authorizedScope,
            serverProvenance);
    }

    internal static AccessContext NarrowForDownstream(
        AccessContext sourceContext,
        string targetCallerModule,
        IEnumerable<string> allowedCapabilities,
        ResourceScope narrowedScope)
    {
        ArgumentNullException.ThrowIfNull(sourceContext);
        return sourceContext.Narrow(targetCallerModule, allowedCapabilities, narrowedScope);
    }

    internal static void AttachToHttpContext(HttpContext httpContext, AccessContext accessContext)
    {
        ArgumentNullException.ThrowIfNull(httpContext);
        ArgumentNullException.ThrowIfNull(accessContext);
        httpContext.Items[HttpContextAccessReader.HttpContextItemKey] = accessContext;
    }
}
