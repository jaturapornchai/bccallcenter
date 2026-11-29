<#
Restart BC Call Center services for an unattended deploy (Dev on the Fly), only while no call is live.

Processes are created through WMI, so they belong to no console or job of the caller: a review session that
ends right after a deploy must not take the production server down with it. Output goes to log files because
such a process has no visible console (server: data\logs\server.log, J.A.R.V.I.S: jarvis\logs\voice_agent.log).

Every run also makes sure the public-site reverse SSH tunnel is up (-Target tunnel does only that, even during a
call): Caddy on PUBLIC_SITE_SSH (user@host, set in .env.local) proxies the site to its 127.0.0.1:13000 and the
tunnel brings that back to port 3000 here. Without that key the tunnel is left alone.

Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\restart-services.ps1 -Target all|server|jarvis|tunnel [-Force]
Prints one JSON line. Exit: 0 healthy, 1 unhealthy after restart, 2 skipped because a call is live.
#>
param(
  [ValidateSet("all", "server", "jarvis", "tunnel")][string]$Target = "all",
  [switch]$Force,
  [int]$JarvisTimeoutSec = 300,
  [int]$ServerTimeoutSec = 90,
  [string]$PublicUrl = "https://callcenter.bcsmethai.com/",
  [int]$TunnelRemotePort = 13000
)
$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$result = [ordered]@{ ok = $false; target = $Target }

function Get-HttpStatus([string]$Url) {
  $code = & curl.exe -s -o NUL -w "%{http_code}" --max-time 8 $Url 2>$null
  if ($code -match "^\d+$") { return [int]$code }
  return 0
}

function Wait-Http([string]$Url, [int]$TimeoutSec) {
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    if ((Get-HttpStatus $Url) -eq 200) { return $true }
    Start-Sleep -Seconds 2
  }
  return $false
}

function Stop-Listeners([int[]]$Ports) {
  $owners = Get-NetTCPConnection -LocalPort $Ports -State Listen -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty OwningProcess -Unique
  foreach ($owner in $owners) { Stop-Process -Id $owner -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 2
}

function Start-Detached([string]$CommandLine) {
  $hidden = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
  $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = $CommandLine; CurrentDirectory = $Root; ProcessStartupInformation = $hidden
  }
  if ($created.ReturnValue -ne 0) { throw "Win32_Process.Create failed ($($created.ReturnValue)): $CommandLine" }
  return $created.ProcessId
}

function Get-LocalSetting([string]$Key) {
  $file = Join-Path $Root ".env.local"
  if (-not (Test-Path $file)) { return "" }
  $line = Get-Content $file | Where-Object { $_ -match "^\s*$Key\s*=" } | Select-Object -First 1
  if (-not $line) { return "" }
  return ($line -split "=", 2)[1].Trim().Trim('"')
}

function Start-PublicTunnel {
  # The tunnel used to be opened by hand, so a reboot or a dropped ssh left the public site on 502 while every
  # local service was healthy. One self-redialling loop per machine: a second one would fight it for the port.
  $sshTarget = Get-LocalSetting "PUBLIC_SITE_SSH"
  if (-not $sshTarget) { return "not configured" }
  if ($sshTarget -notmatch "^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$") { return "invalid PUBLIC_SITE_SSH" }
  $forward = "127.0.0.1:${TunnelRemotePort}:127.0.0.1:3000"
  $holders = Get-CimInstance Win32_Process -Filter "Name='ssh.exe' OR Name='powershell.exe'" |
    Where-Object { $_.CommandLine -like "*$forward*" }
  if ($holders) { return "running" }
  $shell = Join-Path $PSHOME "powershell.exe"
  $loop = "while (`$true) { ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 " +
    "-o ServerAliveCountMax=3 -R $forward $sshTarget; Start-Sleep -Seconds 5 }"
  Start-Detached "`"$shell`" -NoProfile -WindowStyle Hidden -Command `"$loop`"" | Out-Null
  return "started"
}

function Complete([int]$ExitCode) {
  $result | ConvertTo-Json -Compress
  exit $ExitCode
}

if (-not $Force -and $Target -ne "tunnel") {
  $idle = & node (Join-Path $Root "scripts\dev-on-the-fly-scan.mjs") --check-idle | Out-String | ConvertFrom-Json
  if (-not $idle.idle) {
    $result.reason = "call in progress"
    $result.activeCalls = $idle.activeCalls
    Complete 2
  }
}

$healthy = $true

if ($Target -eq "all" -or $Target -eq "jarvis") {
  Stop-Listeners 7860, 7861
  $shell = Join-Path $PSHOME "powershell.exe"
  $result.jarvisPid = Start-Detached "`"$shell`" -NoProfile -ExecutionPolicy Bypass -File `"$Root\scripts\start-jarvis.ps1`""
  $result.jarvis = (Wait-Http "http://127.0.0.1:7861/" $JarvisTimeoutSec) -and (Wait-Http "http://127.0.0.1:7860/" 30)
  $healthy = $healthy -and $result.jarvis
}

if ($Target -eq "all" -or $Target -eq "server") {
  $logDir = Join-Path $Root "data\logs"
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  $log = Join-Path $logDir "server.log"
  if ((Test-Path $log) -and (Get-Item $log).Length -gt 10MB) { Move-Item -Force $log "$log.1" }
  $node = (Get-Command node).Source
  Stop-Listeners 3000
  $result.serverPid = Start-Detached "cmd.exe /d /s /c `"set NODE_ENV=production&& `"$node`" server.mjs >> `"$log`" 2>&1`""
  $result.server = Wait-Http "http://127.0.0.1:3000/" $ServerTimeoutSec
  $healthy = $healthy -and $result.server
}

$result.tunnel = Start-PublicTunnel
$result.public = Wait-Http $PublicUrl 40
$result.ok = $healthy -and $result.public
if ($result.ok) { Complete 0 } else { Complete 1 }
