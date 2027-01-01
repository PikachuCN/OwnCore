using System.Security.AccessControl;
using System.Security.Principal;
using OwnCore.Host.Orchestration;

namespace OwnCore.Host.Security;

internal static class LocalPermissions
{
    // Modify only the dedicated non-portable state directory, never inherited deployment/backup trees.
    internal static void Protect(string state)
    {
        ContentPaths.NoLinks(state);
        if (OperatingSystem.IsWindows())
        {
            var user = WindowsIdentity.GetCurrent().User ?? throw new UnauthorizedAccessException();
            var acl = new DirectorySecurity();
            acl.SetAccessRuleProtection(true, false);
            acl.AddAccessRule(new FileSystemAccessRule(user, FileSystemRights.FullControl,
                InheritanceFlags.ObjectInherit | InheritanceFlags.ContainerInherit, PropagationFlags.None, AccessControlType.Allow));
            var dir = Directory.CreateDirectory(state);
            dir.SetAccessControl(acl);
        }
        else
        {
            const UnixFileMode owner = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;
            Directory.CreateDirectory(state, owner);
            File.SetUnixFileMode(state, owner);
        }
    }

    internal static void Check(string state)
    {
        ContentPaths.NoLinks(state);
        if (OperatingSystem.IsWindows())
        {
            var user = WindowsIdentity.GetCurrent().User ?? throw new UnauthorizedAccessException();
            var security = new DirectoryInfo(state).GetAccessControl();
            if (!security.AreAccessRulesProtected) throw new UnauthorizedAccessException("Unsafe inherited permissions.");
            foreach (FileSystemAccessRule rule in security.GetAccessRules(true, true, typeof(SecurityIdentifier)))
                if (rule.AccessControlType == AccessControlType.Allow && !rule.IdentityReference.Equals(user)
                    && !rule.IdentityReference.Equals(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null))
                    && !rule.IdentityReference.Equals(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null)))
                    throw new UnauthorizedAccessException("Unsafe authentication directory permissions.");
        }
        else if ((File.GetUnixFileMode(state) & (UnixFileMode.GroupRead | UnixFileMode.GroupWrite | UnixFileMode.GroupExecute
            | UnixFileMode.OtherRead | UnixFileMode.OtherWrite | UnixFileMode.OtherExecute)) != 0)
            throw new UnauthorizedAccessException("Unsafe authentication directory permissions.");
    }
}
