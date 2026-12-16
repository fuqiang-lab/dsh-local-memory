# Test-only cleanup through the Windows Shell recycle bin.
# There is deliberately no permanent-removal fallback. Only a freshly created
# fixture directory under the system temp directory can be recycled.
param(
  [Parameter(Mandatory=$true, Position=0)][ValidateNotNullOrEmpty()][string]$Target,
  [Parameter(Mandatory=$true, Position=1)][ValidateNotNullOrEmpty()][string]$Root,
  [Parameter(Mandatory=$true, Position=2)][ValidateNotNullOrEmpty()][string]$Prefix
)
$ErrorActionPreference = 'Stop'
if ($Prefix -notmatch '^dsh-mem-[A-Za-z0-9]+-$') { throw 'Unexpected fixture prefix.' }
$temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$rootFull = [IO.Path]::GetFullPath($Root).TrimEnd('\')
if (-not $rootFull.StartsWith("$temp\", [StringComparison]::OrdinalIgnoreCase)) { throw 'Fixture must live under the system temp directory.' }
$leaf = [IO.Path]::GetFileName($rootFull)
if (-not $leaf.StartsWith($Prefix, [StringComparison]::Ordinal)) { throw 'Unexpected fixture name.' }
if ($leaf -notmatch '^dsh-mem-[A-Za-z0-9]+-(?:[0-9a-f]{18}-[A-Za-z0-9]{6}|[0-9a-f]{6}-[A-Za-z0-9]{2}[0-9a-f]{12})$') { throw 'Unexpected fixture name.' }
if ($env:DSH_FIXTURE_TAG -and $leaf -notlike "*-$($env:DSH_FIXTURE_TAG)-*") { throw 'Fixture does not belong to this process.' }
$rootItem = Get-Item -LiteralPath $rootFull -Force
if (-not $rootItem.PSIsContainer -or $rootItem.LinkType -or ($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Fixture root must be a real directory.' }
$targetFull = [IO.Path]::GetFullPath($Target)
if ($targetFull -ine $rootFull -and -not $targetFull.StartsWith("$rootFull\", [StringComparison]::OrdinalIgnoreCase)) { throw 'Target must be the fixture root or a child of it.' }
if (-not (Test-Path -LiteralPath $targetFull)) { throw 'Nothing to recycle at the requested fixture path.' }
$reparse = $rootItem.EnumerateFileSystemInfos('*', [IO.SearchOption]::AllDirectories) |
  Where-Object { $_.LinkType -or ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) } |
  Select-Object -First 1
if ($reparse) { throw 'Fixture contains a link; refusing to recycle it.' }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FixtureRecycle {
  [DllImport("shell32.dll", CharSet=CharSet.Unicode)]
  public static extern int SHFileOperation(ref FileOperation op);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct FileOperation {
    public IntPtr hwnd;
    public uint wFunc;
    [MarshalAs(UnmanagedType.LPWStr)] public string from;
    [MarshalAs(UnmanagedType.LPWStr)] public string to;
    public ushort flags;
    [MarshalAs(UnmanagedType.Bool)] public bool aborted;
    [MarshalAs(UnmanagedType.LPWStr)] public string mapping;
    [MarshalAs(UnmanagedType.LPWStr)] public string title;
    public uint progress;
    public int effects;
  }
  public static void Recycle(string path) {
    // FO_DELETE with FOF_ALLOWUNDO sends the item to the recycle bin.
    var op = new FileOperation { wFunc = 3, from = path + "\0\0", flags = 0x40 | 0x10 | 0x4 | 0x400 };
    int result = SHFileOperation(ref op);
    if (result != 0 || op.aborted) throw new COMException("Shell recycle failed; fixture left in place.", result);
  }
}
'@
[FixtureRecycle]::Recycle($targetFull)
if (Test-Path -LiteralPath $targetFull) { throw 'Fixture still exists after the recycle request.' }
