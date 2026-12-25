# Copies the newest backup of the bot from the server to this PC, so that a copy exists
# outside the server. Run it on Windows (PowerShell 7). The backups hold secrets: keep
# -Destination outside any git repository and on a disk that only you can read.
#   pwsh scripts/backup-pull.ps1 -Server admin@203.0.113.10 -KeyPath ~/.ssh/id_ed25519 -Destination D:\rs-bot-backups
# It keeps the newest -Keep files in -Destination. The server makes one backup a day
# (deploy/systemd/rs-backup.timer). To run it each day, add it to Task Scheduler.
# It warns when the newest backup on the server is older than 72 hours, and still ends with 0.
param(
  [Parameter(Mandatory)] [string] $Server,
  [Parameter(Mandatory)] [string] $KeyPath,
  [Parameter(Mandatory)] [string] $Destination,
  [ValidateRange(1, 10000)] [int] $Keep = 30
)
$ErrorActionPreference = 'Stop'

$Destination = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Destination)
if (Test-Path -LiteralPath $Destination -PathType Leaf) {
  throw "Destination exists and is a file, not a directory ($Destination)."
}

# Refuse to place secret backups inside a git working tree (following any junctions/symlinks).
$pending = [System.Collections.Generic.Stack[string]]::new()
$seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
$pending.Push([System.IO.Path]::GetFullPath($Destination))
while ($pending.Count -gt 0) {
  $checkDir = $pending.Pop()
  while ($checkDir) {
    if (-not $seen.Add($checkDir)) { break }
    if (Test-Path -LiteralPath (Join-Path $checkDir '.git')) {
      throw "Refusing to store backups inside a git repository ($checkDir)."
    }
    $dirInfo = [System.IO.DirectoryInfo]::new($checkDir)
    if ($dirInfo.Exists -and (($dirInfo.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
      $resolved = $null
      try { $resolved = $dirInfo.ResolveLinkTarget($true) } catch { $resolved = $null }
      if ($null -ne $resolved) {
        $pending.Push($resolved.FullName)
      } elseif ($dirInfo.LinkTarget) {
        $targetPath = if ([System.IO.Path]::IsPathRooted($dirInfo.LinkTarget)) {
          $dirInfo.LinkTarget
        } elseif ($dirInfo.Parent) {
          [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($dirInfo.Parent.FullName, $dirInfo.LinkTarget))
        } else {
          $null
        }
        if ($targetPath) { $pending.Push($targetPath) }
      }
    }
    $parent = Split-Path -Parent $checkDir
    if ($parent -eq $checkDir) { break }
    $checkDir = $parent
  }
}

$ssh = @('-n', '-i', $KeyPath, '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '--', $Server)
$remoteListCmd = @'
bash -o pipefail -c 'sudo -n find /var/backups/rs-discord-bot -maxdepth 1 -type f \( -name "rs-discord-bot-*.tar.gz" -o -name "rs-discord-bot-*.tar.gz.age" \) -printf "%f\n" | sort | tail -n 1'
'@
$nameOut = (& ssh @ssh $remoteListCmd)
if ($LASTEXITCODE -ne 0) { throw "Failed to list backups on the server (ssh exit $LASTEXITCODE)." }
$name = "$nameOut".Trim()
if ($name -notmatch '^rs-discord-bot-([0-9]{8}T[0-9]{6}Z)\.tar\.gz(\.age)?$') { throw "No backup found on the server (got '$name')." }
# The same limit as MAX_AGE_H in scripts/server-restore-test.sh. The name holds the time in UTC.
$made = [datetime]::ParseExact($Matches[1], "yyyyMMdd'T'HHmmss'Z'", [cultureinfo]::InvariantCulture, [System.Globalization.DateTimeStyles]'AssumeUniversal, AdjustToUniversal')
$ageHours = [math]::Floor(([datetime]::UtcNow - $made).TotalHours)
if ($ageHours -ge 72) { Write-Warning "On the server, the newest backup is $ageHours h old (limit 72 h). Read there: systemctl status rs-backup.timer rs-backup.service" }
if (-not (Test-Path -LiteralPath $Destination)) { [void][System.IO.Directory]::CreateDirectory($Destination) }

# Restrict NTFS ACLs on $Destination to the current user only.
$acl = Get-Acl -LiteralPath $Destination
$acl.SetAccessRuleProtection($true, $false)
foreach ($rule in @($acl.Access)) { [void]$acl.RemoveAccessRule($rule) }
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
  $me,
  [System.Security.AccessControl.FileSystemRights]::FullControl,
  ([System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit),
  [System.Security.AccessControl.PropagationFlags]::None,
  [System.Security.AccessControl.AccessControlType]::Allow
))
Set-Acl -LiteralPath $Destination -AclObject $acl

$target = Join-Path $Destination $name
if (Test-Path -LiteralPath $target) { Write-Output "Already here: $target"; exit 0 }
$tmp = "$target.part"
# Binary-safe copy without shell quoting.
$psi = [System.Diagnostics.ProcessStartInfo]::new('ssh')
$psi.UseShellExecute = $false
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
foreach ($arg in @('-n', '-i', $KeyPath, '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '--', $Server, "sudo -n cat /var/backups/rs-discord-bot/$name")) {
  [void]$psi.ArgumentList.Add($arg)
}
$proc = [System.Diagnostics.Process]::Start($psi)
try {
  $proc.StandardInput.Close()
  $fs = [System.IO.FileStream]::new($tmp, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
  try {
    $proc.StandardOutput.BaseStream.CopyTo($fs)
  } finally {
    $fs.Dispose()
  }
  $proc.WaitForExit()
  if ($proc.ExitCode -ne 0) { throw "Copy failed (ssh exit $($proc.ExitCode))." }
} catch {
  Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  throw
} finally {
  $proc.Dispose()
}
$remoteHashOut = (& ssh @ssh "bash -o pipefail -c 'sudo -n sha256sum /var/backups/rs-discord-bot/$name'")
if ($LASTEXITCODE -ne 0) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue; throw "Failed to hash remote backup (ssh exit $LASTEXITCODE)." }
if ("$remoteHashOut".Trim() -notmatch '^([0-9a-fA-F]{64})\s') { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue; throw "Invalid remote sha256sum output." }
$remoteHash = $Matches[1].ToLowerInvariant()
$localHash = (Get-FileHash -LiteralPath $tmp -Algorithm SHA256).Hash.ToLowerInvariant()
if ($localHash -ne $remoteHash) {
  Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  throw "SHA-256 differs from the server copy (local $localHash != remote $remoteHash)."
}
$size = (Get-Item -LiteralPath $tmp).Length
Move-Item -LiteralPath $tmp -Destination $target -Force
Get-ChildItem -LiteralPath $Destination -File -Filter 'rs-discord-bot-*.tar.gz*' | Where-Object { $_.Name -match '^rs-discord-bot-[0-9TZ]+\.tar\.gz(\.age)?$' } | Sort-Object Name -Descending | Select-Object -Skip $Keep | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force }
Write-Output "Copied $name ($size bytes, sha256 $localHash) to $Destination"
