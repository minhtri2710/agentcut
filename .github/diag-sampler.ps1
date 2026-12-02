while ($true) {
  $t = Get-Date -Format o
  $os = Get-CimInstance Win32_OperatingSystem
  "== $t freeMB=$([int]($os.FreePhysicalMemory/1024)) totalMB=$([int]($os.TotalVisibleMemorySize/1024)) procs=$((Get-Process).Count)" | Add-Content diag/samples.txt
  Get-CimInstance Win32_Process | Sort-Object WorkingSetSize -Descending | Select-Object -First 40 | ForEach-Object {
    $c = ($_.CommandLine + '') -replace '\s+', ' '
    "{0} {1} ppid={2} wsMB={3} handles={4} {5}" -f $_.Name, $_.ProcessId, $_.ParentProcessId, [int]($_.WorkingSetSize / 1MB), $_.HandleCount, $c.Substring(0, [Math]::Min(160, $c.Length))
  } | Add-Content diag/samples.txt
  Start-Sleep -Seconds 5
}
