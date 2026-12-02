# diag (not for merge): every 15 s, the machine's state as a commit status (it survives a runner that is lost with its log) and on stdout.
# Free RAM, processes, live ffmpeg / bun, the suite running (from bun's command lines), the test log's line count and its last finished row.
param([string]$Repo, [string]$Sha, [string]$Context, [string]$Log)
while ($true) {
  try {
    $os = Get-CimInstance Win32_OperatingSystem
    $procs = Get-CimInstance Win32_Process
    $ff = @($procs | Where-Object { $_.Name -eq 'ffmpeg.exe' }).Count
    $bun = @($procs | Where-Object { $_.Name -eq 'bun.exe' }).Count
    $suite = (@($procs | Where-Object { $_.CommandLine -match 'tests[\\/]([\w-]+)\.ts' } | ForEach-Object { [regex]::Match($_.CommandLine, 'tests[\\/]([\w-]+)\.ts').Groups[1].Value }) | Select-Object -Unique) -join ','
    $lines = @(Get-Content -LiteralPath $Log -Encoding UTF8 -ErrorAction SilentlyContinue)
    $row = ($lines | Where-Object { $_ -match '^\s+[\u2713\u2717] |^\S+: \d+ failures|^\s+tests[\\/]' } | Select-Object -Last 1)
    $row = if ($row) { ($row.Trim() -replace '\s+', ' ') } else { '-' }
    $d = "{0} f{1} p{2} ff{3} b{4} {5} L{6} {7}" -f (Get-Date).ToUniversalTime().ToString('HH:mm:ss'),
      [int]($os.FreePhysicalMemory / 1024), $procs.Count, $ff, $bun, ($suite -replace '^ffmpeg-version,?', ''), $lines.Count, $row
  } catch { $d = "monitor error: $($_.Exception.Message)" }
  if ($d.Length -gt 140) { $d = $d.Substring(0, 140) }
  Write-Output "[mon] $d"
  gh api "repos/$Repo/statuses/$Sha" -f state=pending -f context=$Context -f description=$d *> $null
  Start-Sleep -Seconds 15
}
