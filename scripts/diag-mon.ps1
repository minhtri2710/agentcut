# diag (not for merge): every 30 s, the machine's state as a commit status (it survives a runner that is lost with its log) and on stdout.
# Free RAM, commit charge / limit, processes, handles, live ffmpeg / bun, and the suite running (from bun's command lines).
param([string]$Repo, [string]$Sha, [string]$Context)
while ($true) {
  try {
    $os = Get-CimInstance Win32_OperatingSystem
    $mem = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory
    $procs = Get-CimInstance Win32_Process
    $handles = ($procs | Measure-Object -Property HandleCount -Sum).Sum
    $ff = @($procs | Where-Object { $_.Name -eq 'ffmpeg.exe' }).Count
    $bun = @($procs | Where-Object { $_.Name -eq 'bun.exe' }).Count
    $suite = (@($procs | Where-Object { $_.CommandLine -match 'tests[\\/]([\w-]+)\.ts' } | ForEach-Object { [regex]::Match($_.CommandLine, 'tests[\\/]([\w-]+)\.ts').Groups[1].Value }) | Select-Object -Unique) -join ','
    $d = "{0} free {1}MB/{2}MB commit {3}MB/{4}MB procs {5} handles {6} ffmpeg {7} bun {8} suite {9}" -f (Get-Date).ToUniversalTime().ToString('HH:mm:ss'),
      [int]($os.FreePhysicalMemory / 1024), [int]($os.TotalVisibleMemorySize / 1024), [int]($mem.CommittedBytes / 1MB), [int]($mem.CommitLimit / 1MB),
      $procs.Count, $handles, $ff, $bun, $suite
  } catch { $d = "monitor error: $($_.Exception.Message)" }
  if ($d.Length -gt 140) { $d = $d.Substring(0, 140) }
  Write-Output "[mon] $d"
  gh api "repos/$Repo/statuses/$Sha" -f state=pending -f context=$Context -f description=$d *> $null
  Start-Sleep -Seconds 30
}
