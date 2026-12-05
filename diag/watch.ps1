# DIAG (do not merge): one long-lived watcher. Each round it first posts a commit status (no process start, no WMI), then times
# starting a process and a WMI query, so a stall of either shows as the phase it stopped in. Log: $env:RUNNER_TEMP\watch.log
$ErrorActionPreference = 'Continue'
$log = Join-Path $env:RUNNER_TEMP 'watch.log'
$mark = Join-Path $env:RUNNER_TEMP 'mark'
$uri = "https://api.github.com/repos/$env:REPO/statuses/$env:HEAD_SHA"
$hdr = @{ Authorization = "Bearer $env:GH_TOKEN"; Accept = 'application/vnd.github+json' }
$spawnMs = -1; $wmiMs = -1; $i = 0
while ($true) {
  $i++
  $ps = Get-Process
  $cnt = { param($n) @($ps | Where-Object ProcessName -eq $n).Count }
  $wt = @($ps | Where-Object ProcessName -eq 'WindowsTerminal')
  $wtH = ($wt | Measure-Object HandleCount -Sum).Sum
  $m = if (Test-Path $mark) { (Get-Content $mark -Raw).Trim() } else { '' }
  $d = "$env:REP $((Get-Date).ToUniversalTime().ToString('HH:mm:ss')) sp=$spawnMs wmi=$wmiMs wt=$($wt.Count)/h$wtH oc=$(& $cnt 'OpenConsole') ch=$(& $cnt 'conhost') pw=$(& $cnt 'powershell') bun=$(& $cnt 'bun') ff=$(& $cnt 'ffmpeg') n=$($ps.Count) | $m"
  Add-Content $log $d
  try { Invoke-RestMethod -Method Post -Uri $uri -Headers $hdr -Body (@{ state = 'pending'; context = "diag-r$env:REP"; description = $d.Substring(0, [Math]::Min(139, $d.Length)) } | ConvertTo-Json) -TimeoutSec 10 | Out-Null } catch { Add-Content $log "post failed: $_" }
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $p = Start-Process -FilePath cmd.exe -ArgumentList '/c', 'exit' -WindowStyle Hidden -PassThru
  if ($p.WaitForExit(60000)) { $spawnMs = $sw.ElapsedMilliseconds } else { $spawnMs = 99999 }
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $null = Get-CimInstance Win32_OperatingSystem -OperationTimeoutSec 60
  $wmiMs = $sw.ElapsedMilliseconds
  Start-Sleep -Seconds 2
}
