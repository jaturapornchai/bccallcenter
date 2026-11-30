<#
Bring BC Call Center up after a Windows logon (Scheduled Task "BC Call Center Autostart"), or by hand after a crash.

Only what is down gets started, so a run while everything is healthy restarts nothing: server.mjs (3000) and
J.A.R.V.I.S (7861) through restart-services.ps1, which also keeps the public-site SSH tunnel up.
It first waits for what J.A.R.V.I.S needs at start (Brain PostgreSQL in Docker, Ollama): both come up some time
after logon. When the wait runs out it starts anyway and the log names the ports that were still closed.

Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\autostart.ps1 [-DependencyTimeoutSec 300]
       powershell -NoProfile -ExecutionPolicy Bypass -File scripts\autostart.ps1 -Install   (register the task)
The task runs 30 s after logon and again every 5 minutes for 30 minutes, in a console without a window.
Appends one JSON line per run to data\logs\autostart.log. Exit code = the one from restart-services.ps1.
#>
param(
  [switch]$Install,
  [string]$TaskName = "BC Call Center Autostart",
  [int]$DependencyTimeoutSec = 300,
  [int[]]$DependencyPorts = @(5446, 11434)  # Brain PostgreSQL (Docker), Ollama
)
$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

if ($Install) {
  # A logon trigger for the current user only: it needs neither elevation nor a stored password, and the
  # services start in that user's session exactly as a manual start does.
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  # conhost --headless gives the script a console without a window. A windowed PowerShell started by the logon
  # trigger was ended 3 s after launch with 0xC000013A (console closed), before the script had started anything.
  $action = New-ScheduledTaskAction -Execute (Join-Path $env:WINDIR "System32\conhost.exe") -WorkingDirectory $Root `
    -Argument "--headless `"$(Join-Path $PSHOME "powershell.exe")`" -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
  $trigger.Delay = "PT30S"
  # One run at logon is not enough when that run is lost: the trigger repeats for a while, and a run that finds
  # everything up restarts nothing (it only checks the tunnel).
  $trigger.Repetition = (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5) `
    -RepetitionDuration (New-TimeSpan -Minutes 30)).Repetition
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal `
    -Settings $settings -Description "Start BC Call Center (server, J.A.R.V.I.S, public tunnel) after logon." -Force | Out-Null
  "registered scheduled task: $TaskName"
  exit 0
}

function Test-Port([int]$Port) {
  $client = New-Object System.Net.Sockets.TcpClient
  try { return $client.ConnectAsync("127.0.0.1", $Port).Wait(1000) -and $client.Connected }
  catch { return $false }
  finally { $client.Dispose() }
}

$deadline = (Get-Date).AddSeconds($DependencyTimeoutSec)
do {
  $missing = @($DependencyPorts | Where-Object { -not (Test-Port $_) })
  if (-not $missing) { break }
  Start-Sleep -Seconds 5
} while ((Get-Date) -lt $deadline)

$serverUp = Test-Port 3000
$jarvisUp = Test-Port 7861
$target = if ($serverUp -and $jarvisUp) { "tunnel" } elseif ($serverUp) { "jarvis" } elseif ($jarvisUp) { "server" } else { "all" }

$shell = Join-Path $PSHOME "powershell.exe"
$output = & $shell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "restart-services.ps1") -Target $target
$code = $LASTEXITCODE

$logDir = Join-Path $Root "data\logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$last = $output | Select-Object -Last 1
$entry = [ordered]@{
  at = (Get-Date).ToUniversalTime().ToString("o"); target = $target; missingPorts = $missing; exit = $code
  result = $(try { $last | ConvertFrom-Json } catch { "$last" })
}
[IO.File]::AppendAllText((Join-Path $logDir "autostart.log"), ($entry | ConvertTo-Json -Compress) + "`r`n")
exit $code
