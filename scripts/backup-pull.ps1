# Copies the newest backup of the bot from the server to this PC, so that a copy exists
# outside the server. Run it on Windows (PowerShell 7). The backups hold secrets: keep
# -Destination outside any git repository and on a disk that only you can read.
#   pwsh scripts/backup-pull.ps1 -Server admin@203.0.113.10 -KeyPath ~/.ssh/id_ed25519 -Destination D:\rs-bot-backups
# It keeps the newest -Keep files in -Destination. The server makes one backup a day
# (deploy/systemd/rs-backup.timer). To run it each day, add it to Task Scheduler.
param(
  [Parameter(Mandatory)] [string] $Server,
  [Parameter(Mandatory)] [string] $KeyPath,
  [Parameter(Mandatory)] [string] $Destination,
  [ValidateRange(1, 10000)] [int] $Keep = 30
)
$ErrorActionPreference = 'Stop'
$ssh = @('-i', $KeyPath, '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '--', $Server)
$nameOut = (& ssh @ssh 'sudo ls -1t /var/backups/rs-discord-bot/ | head -n 1')
if ($LASTEXITCODE -ne 0) { throw "Failed to list backups on the server (ssh exit $LASTEXITCODE)." }
$name = "$nameOut".Trim()
if ($name -notmatch '^rs-discord-bot-[0-9TZ]+\.tar\.gz$') { throw "No backup found on the server (got '$name')." }
New-Item -ItemType Directory -Force -Path $Destination | Out-Null
$target = Join-Path $Destination $name
if (Test-Path $target) { Write-Output "Already here: $target"; exit 0 }
$tmp = "$target.part"
# Binary-safe copy without shell quoting.
$psi = [System.Diagnostics.ProcessStartInfo]::new('ssh')
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
foreach ($arg in @('-i', $KeyPath, '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '--', $Server, "sudo cat /var/backups/rs-discord-bot/$name")) {
  [void]$psi.ArgumentList.Add($arg)
}
$proc = [System.Diagnostics.Process]::Start($psi)
try {
  $fs = [System.IO.FileStream]::new($tmp, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
  try {
    $proc.StandardOutput.BaseStream.CopyTo($fs)
  } finally {
    $fs.Dispose()
  }
  $proc.WaitForExit()
  if ($proc.ExitCode -ne 0) { throw "Copy failed (ssh exit $($proc.ExitCode))." }
} catch {
  Remove-Item -Force $tmp -ErrorAction SilentlyContinue
  throw
} finally {
  $proc.Dispose()
}
$remoteSizeOut = (& ssh @ssh "sudo stat -c %s /var/backups/rs-discord-bot/$name")
if ($LASTEXITCODE -ne 0) { Remove-Item -Force $tmp -ErrorAction SilentlyContinue; throw "Failed to stat remote backup (ssh exit $LASTEXITCODE)." }
$remoteSize = [int64]("$remoteSizeOut".Trim())
if ((Get-Item $tmp).Length -ne $remoteSize) { Remove-Item -Force $tmp -ErrorAction SilentlyContinue; throw "Size differs from the server copy." }
Move-Item -Force $tmp $target
Get-ChildItem $Destination -Filter 'rs-discord-bot-*.tar.gz' | Sort-Object Name -Descending | Select-Object -Skip $Keep | Remove-Item -Force
Write-Output "Copied $name ($remoteSize bytes) to $Destination"
