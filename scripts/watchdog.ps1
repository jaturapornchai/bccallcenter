<#
24/7 Watchdog for BC Call Center (Scheduled Task "BC Call Center Watchdog").

Runs every 2 minutes silently via conhost --headless, monitors:
  1. Docker bccallcenter-pg (TCP 127.0.0.1:5446)
  2. J.A.R.V.I.S Voice Agent (HTTP 200 on 127.0.0.1:7861 and 127.0.0.1:7860)
  3. Next.js + SIP Server (GET 127.0.0.1:3000/api/internal/idle)
  4. SIP Trunk registration (registered & registerAgeSec <= SipMaxAgeSec)
  5. Public website & Reverse SSH tunnel (if PUBLIC_SITE_SSH is configured in .env.local)

Safety rules:
  - Skips if restart-services.ps1, autostart.ps1, or next build is currently running.
  - Respects startup grace periods for newly launched server.mjs and voice_agent.py.
  - Never interrupts a live call: delegates restarts to restart-services.ps1 without -Force.
  - Enforces RecoveryCooldownSec between service restarts and logs to data\watchdog-state.json & data\logs\watchdog.log.

Usage:
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\watchdog.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\watchdog.ps1 -Install
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\watchdog.ps1 -Uninstall
#>
param(
  [switch]$Install,
  [switch]$Uninstall,
  [string]$TaskName = "BC Call Center Watchdog",
  [int]$IntervalMinutes = 2,
  [string]$PublicUrl = "https://callcenter.bcsmethai.com/",
  [int]$SipMaxAgeSec = 300,
  [int]$ServerGraceSec = 60,
  [int]$JarvisGraceSec = 180,
  [int]$RecoveryCooldownSec = 180
)
$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$DataDir = Join-Path $Root "data"
$LogDir = Join-Path $DataDir "logs"
$StatePath = Join-Path $DataDir "watchdog-state.json"
$LogPath = Join-Path $LogDir "watchdog.log"

if ($Uninstall) {
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($existing) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Output "unregistered scheduled task: $TaskName"
  } else {
    Write-Output "scheduled task not found: $TaskName"
  }
  exit 0
}

if ($Install) {
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  $action = New-ScheduledTaskAction -Execute (Join-Path $env:WINDIR "System32\conhost.exe") -WorkingDirectory $Root `
    -Argument "--headless `"$(Join-Path $PSHOME "powershell.exe")`" -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
  $triggerTime = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes)
  $triggerLogon = New-ScheduledTaskTrigger -AtLogOn -User $user
  $triggerLogon.Delay = "PT3M"
  $triggerLogon.Repetition = $triggerTime.Repetition
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($triggerTime, $triggerLogon) `
    -Principal $principal -Settings $settings `
    -Description "24/7 Watchdog for BC Call Center (server, J.A.R.V.I.S, SIP, Brain PG, public tunnel)." -Force | Out-Null
  Write-Output "registered scheduled task: $TaskName"
  exit 0
}

function Get-HttpStatus([string]$Url, [int]$MaxTimeSec = 6) {
  $code = & curl.exe -s -o NUL -w "%{http_code}" --max-time $MaxTimeSec $Url 2>$null
  if ($code -match "^\d+$") { return [int]$code }
  return 0
}

function Test-TcpPort([int]$Port) {
  $client = New-Object System.Net.Sockets.TcpClient
  try { return $client.ConnectAsync("127.0.0.1", $Port).Wait(1000) -and $client.Connected }
  catch { return $false }
  finally { $client.Dispose() }
}

function Get-LocalSetting([string]$Key) {
  $file = Join-Path $Root ".env.local"
  if (-not (Test-Path $file)) { return "" }
  $line = Get-Content $file | Where-Object { $_ -match "^\s*$Key\s*=" } | Select-Object -First 1
  if (-not $line) { return "" }
  return ($line -split "=", 2)[1].Trim().Trim('"')
}

function Get-NewestProcessAgeSec([string]$Pattern) {
  $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match $Pattern -and $_.CreationDate }
  if (-not $procs) { return $null }
  $newest = ($procs | Sort-Object CreationDate -Descending | Select-Object -First 1).CreationDate
  if (-not $newest) { return $null }
  return [Math]::Max(0, [int]((Get-Date) - $newest).TotalSeconds)
}

function Load-WatchdogState {
  $defaults = [ordered]@{
    sipFailStreak = 0
    publicFailStreak = 0
    totalRecoveries = 0
    lastRecoveryAt = $null
    lastHeartbeatAt = $null
  }
  if (-not (Test-Path $StatePath)) { return $defaults }
  try {
    $raw = Get-Content $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($k in @($defaults.Keys)) {
      if ($null -ne $raw.$k) { $defaults[$k] = $raw.$k }
    }
  } catch {}
  return $defaults
}

function Save-WatchdogState([System.Collections.IDictionary]$Obj) {
  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
  $tmp = "$StatePath.tmp"
  $json = $Obj | ConvertTo-Json -Depth 6 -Compress
  [IO.File]::WriteAllText($tmp, $json + "`r`n", [Text.UTF8Encoding]::new($false))
  Move-Item -Force $tmp $StatePath
}

function Write-WatchdogLog([System.Collections.IDictionary]$Entry) {
  New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
  if ((Test-Path $LogPath) -and (Get-Item $LogPath).Length -gt 2MB) {
    Move-Item -Force $LogPath "$LogPath.1"
  }
  $line = ($Entry | ConvertTo-Json -Depth 6 -Compress) + "`r`n"
  [IO.File]::AppendAllText($LogPath, $line, [Text.UTF8Encoding]::new($false))
}

$now = (Get-Date).ToUniversalTime()
$nowIso = $now.ToString("o")
$prev = Load-WatchdogState

$state = [ordered]@{
  checkedAt = $nowIso
  healthy = $true
  skipped = $null
  pgStatus = "ok"
  pgAction = $null
  jarvisStatus = "ok"
  serverStatus = "ok"
  idle = $null
  activeCalls = 0
  trunkStatus = $null
  registerAgeSec = $null
  sipAction = $null
  publicStatus = "skipped"
  tunnelAction = $null
  recoveryTarget = $null
  recoveryAction = $null
  sipFailStreak = [int]$prev.sipFailStreak
  publicFailStreak = [int]$prev.publicFailStreak
  totalRecoveries = [int]$prev.totalRecoveries
  lastRecoveryAt = $prev.lastRecoveryAt
  lastHeartbeatAt = $prev.lastHeartbeatAt
}

# Collision guard: skip if restart-services, autostart, or next build is running
$busyProcs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
  Where-Object {
    $_.ProcessId -ne $PID -and
    $_.CommandLine -match 'restart-services\.ps1|autostart\.ps1|next(\.cmd)?\s+build|next\\dist\\bin\\next.*build'
  }
if ($busyProcs) {
  $state.skipped = "ops_in_progress"
  Save-WatchdogState $state
  $state | ConvertTo-Json -Compress
  exit 0
}

$anyIssue = $false
$anyAction = $false
$exitCode = 0

# 1. Check Docker bccallcenter-pg (TCP 5446)
if (-not (Test-TcpPort 5446)) {
  $anyIssue = $true
  $dockerOk = $false
  try {
    & docker info 1>$null 2>$null
    if ($LASTEXITCODE -eq 0) { $dockerOk = $true }
  } catch {}
  if ($dockerOk) {
    $state.pgStatus = "down"
    try {
      & docker compose --env-file (Join-Path $Root ".env.local") -f (Join-Path $Root "docker-compose.brain.yml") up -d 1>$null 2>$null
      Start-Sleep -Seconds 5
      if (Test-TcpPort 5446) {
        $state.pgStatus = "ok"
        $state.pgAction = "started"
        $state.totalRecoveries += 1
        $state.lastRecoveryAt = $nowIso
        $anyAction = $true
      } else {
        $state.pgAction = "start_failed"
        $state.healthy = $false
      }
    } catch {
      $state.pgAction = "start_failed"
      $state.healthy = $false
    }
  } else {
    $state.pgStatus = "docker_unavailable"
    $state.healthy = $false
  }
}

# 2. Check J.A.R.V.I.S (7861 & 7860)
$jarvisDown = $false
$j7861 = Get-HttpStatus "http://127.0.0.1:7861/" 6
$j7860 = Get-HttpStatus "http://127.0.0.1:7860/" 6
if ($j7861 -ne 200 -or $j7860 -ne 200) {
  $jAge = Get-NewestProcessAgeSec "voice_agent\.py"
  if ($null -ne $jAge -and $jAge -lt $JarvisGraceSec) {
    $state.jarvisStatus = "starting"
  } else {
    $state.jarvisStatus = "down"
    $jarvisDown = $true
    $anyIssue = $true
  }
}

# 3. Check Server (127.0.0.1:3000/api/internal/idle)
$serverDown = $false
$idleInfo = $null
try {
  $idleInfo = Invoke-RestMethod -Uri "http://127.0.0.1:3000/api/internal/idle" -Method Get -TimeoutSec 5
  $state.idle = [bool]$idleInfo.idle
  $state.activeCalls = [int]$idleInfo.activeCalls
  $state.trunkStatus = $idleInfo.trunkStatus
  $state.registerAgeSec = $idleInfo.registerAgeSec
} catch {
  $sAge = Get-NewestProcessAgeSec "server\.mjs"
  if ($null -ne $sAge -and $sAge -lt $ServerGraceSec) {
    $state.serverStatus = "starting"
  } else {
    $state.serverStatus = "down"
    $serverDown = $true
    $anyIssue = $true
  }
}

# 4. Check SIP Registration (only when server is up and past startup grace)
$sipNeedsServerRestart = $false
if (-not $serverDown -and $null -ne $idleInfo) {
  $uptimeSec = if ($null -ne $idleInfo.uptimeSec) { [int]$idleInfo.uptimeSec } else { $ServerGraceSec }
  if ($uptimeSec -lt $ServerGraceSec) {
    $state.serverStatus = "starting"
  } else {
    $regAge = if ($null -ne $idleInfo.registerAgeSec) { [int]$idleInfo.registerAgeSec } else { $SipMaxAgeSec + 1 }
    $sipOk = ($idleInfo.trunkStatus -eq "registered") -and ($null -ne $idleInfo.registerAgeSec) -and ($regAge -le $SipMaxAgeSec)
    if ($sipOk) {
      $state.sipFailStreak = 0
    } else {
      $anyIssue = $true
      $state.sipFailStreak += 1
      if ($state.idle) {
        if ($state.sipFailStreak -eq 1) {
          try {
            Invoke-RestMethod -Uri "http://127.0.0.1:3000/api/internal/sip-reregister" -Method Post -TimeoutSec 5 | Out-Null
            Start-Sleep -Seconds 8
            $recheck = Invoke-RestMethod -Uri "http://127.0.0.1:3000/api/internal/idle" -Method Get -TimeoutSec 5
            $state.trunkStatus = $recheck.trunkStatus
            $state.registerAgeSec = $recheck.registerAgeSec
            $reAge = if ($null -ne $recheck.registerAgeSec) { [int]$recheck.registerAgeSec } else { $SipMaxAgeSec + 1 }
            if ($recheck.trunkStatus -eq "registered" -and $null -ne $recheck.registerAgeSec -and $reAge -le $SipMaxAgeSec) {
              $state.sipFailStreak = 0
              $state.sipAction = "reregistered"
              $state.totalRecoveries += 1
              $state.lastRecoveryAt = $nowIso
              $anyAction = $true
            } else {
              $state.sipAction = "reregister_pending"
            }
          } catch {
            $state.sipAction = "reregister_error"
          }
        } elseif ($state.sipFailStreak -ge 2) {
          $sipNeedsServerRestart = $true
        }
      } else {
        $state.sipAction = "skipped_active_call"
      }
    }
  }
}

# 5. Check Public Site & Reverse SSH Tunnel (if configured and server is not down)
$tunnelNeedsStart = $false
$sshTarget = Get-LocalSetting "PUBLIC_SITE_SSH"
if ($sshTarget -and -not $serverDown -and $state.serverStatus -eq "ok") {
  $pubCode = Get-HttpStatus $PublicUrl 8
  if ($pubCode -eq 200) {
    $state.publicStatus = "ok"
    $state.publicFailStreak = 0
  } else {
    $anyIssue = $true
    $state.publicStatus = "down($pubCode)"
    $state.publicFailStreak += 1
    $forward = "127.0.0.1:13000:127.0.0.1:3000"
    $sshProcs = Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -like "*$forward*" }
    if (-not $sshProcs) {
      $tunnelNeedsStart = $true
    } elseif ($state.publicFailStreak -ge 2) {
      foreach ($p in $sshProcs) {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
      }
      $state.tunnelAction = "killed_hung_ssh"
      $tunnelNeedsStart = $true
      $anyAction = $true
    }
  }
}

# 6. Dispatch recovery via restart-services.ps1 (without -Force, so live calls are never interrupted)
$target = if ($serverDown -and $jarvisDown) { "all" }
          elseif ($jarvisDown) { "jarvis" }
          elseif ($serverDown -or $sipNeedsServerRestart) { "server" }
          elseif ($tunnelNeedsStart) { "tunnel" }
          else { $null }

if ($target) {
  $state.recoveryTarget = $target
  $inCooldown = $false
  if ($target -in @("all", "server", "jarvis") -and $prev.lastRecoveryAt) {
    try {
      $sinceSec = ($now - [DateTimeOffset]::Parse($prev.lastRecoveryAt).UtcDateTime).TotalSeconds
      if ($sinceSec -lt $RecoveryCooldownSec) { $inCooldown = $true }
    } catch {}
  }

  if ($inCooldown) {
    $state.recoveryAction = "cooldown_skip"
    $state.healthy = $false
    $anyAction = $true
  } else {
    $shell = Join-Path $PSHOME "powershell.exe"
    $restartOut = & $shell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "restart-services.ps1") -Target $target
    $rCode = $LASTEXITCODE
    $anyAction = $true
    if ($rCode -eq 0) {
      $state.recoveryAction = "recovered"
      $state.totalRecoveries += 1
      $state.lastRecoveryAt = $nowIso
      if ($target -in @("all", "server")) {
        $state.serverStatus = "ok"
        $state.sipFailStreak = 0
      }
      if ($target -in @("all", "jarvis")) { $state.jarvisStatus = "ok" }
      try {
        $rObj = ($restartOut | Select-Object -Last 1) | ConvertFrom-Json
        if ($rObj.public) {
          $state.publicStatus = "ok"
          $state.publicFailStreak = 0
        }
      } catch {}
    } elseif ($rCode -eq 2) {
      $state.recoveryAction = "skipped_live_call"
      $state.healthy = $false
    } else {
      $state.recoveryAction = "failed"
      $state.healthy = $false
      $exitCode = 1
    }
  }
} elseif ($state.pgStatus -eq "down" -or $state.pgStatus -eq "docker_unavailable" -or $state.sipFailStreak -gt 0 -or $state.publicFailStreak -gt 0) {
  if ($state.sipAction -eq "reregistered" -and $state.pgStatus -eq "ok" -and $state.publicFailStreak -eq 0) {
    $state.healthy = $true
  } else {
    $state.healthy = $false
  }
}

# 7. Persist state & log on issues/actions or hourly heartbeat
$shouldHeartbeat = $true
if ($prev.lastHeartbeatAt) {
  try {
    $hbAgeMin = ($now - [DateTimeOffset]::Parse($prev.lastHeartbeatAt).UtcDateTime).TotalMinutes
    if ($hbAgeMin -lt 60) { $shouldHeartbeat = $false }
  } catch {}
}

if ($anyIssue -or $anyAction -or $shouldHeartbeat) {
  $state.lastHeartbeatAt = $nowIso
  Write-WatchdogLog $state
}

Save-WatchdogState $state
$state | ConvertTo-Json -Compress
exit $exitCode
