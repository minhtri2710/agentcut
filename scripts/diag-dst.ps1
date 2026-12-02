# The 2026-11-01 fall-back in America/New_York (06:00 UTC): a suite at 05:59:50Z (01:59:50 EDT) and its child at 06:00:10Z (01:00:10 EST)
tzutil /s "Eastern Standard Time"
[TimeZoneInfo]::ClearCachedData()
"tz: " + [TimeZoneInfo]::Local.Id
foreach ($u in @([DateTime]::new(2026, 11, 1, 5, 59, 50, [DateTimeKind]::Utc), [DateTime]::new(2026, 11, 1, 6, 0, 10, [DateTimeKind]::Utc))) {
  $local = [DateTime]::FromFileTime($u.ToFileTimeUtc())   # how Process.StartTime is built
  $new = [DateTimeOffset]::new($local.ToUniversalTime()).ToUnixTimeMilliseconds()
  $old = ([DateTimeOffset]$local).ToUnixTimeMilliseconds()
  $truth = [DateTimeOffset]::new($u).ToUnixTimeMilliseconds()
  $cim = [DateTime]::new($local.Ticks, [DateTimeKind]::Local)   # a local time from text, as CIM CreationDate gives it: no fall-back flag
  "cim_ok=$(([DateTimeOffset]$cim).ToUnixTimeMilliseconds() -eq $truth) cim=$(([DateTimeOffset]$cim).ToUnixTimeMilliseconds())"
  "utc=$($u.ToString('o')) local=$($local.ToString('yyyy-MM-dd HH:mm:ss')) ambiguous=$([TimeZoneInfo]::Local.IsAmbiguousTime($local)) new_ok=$($new -eq $truth) old_ok=$($old -eq $truth) new=$new old=$old truth=$truth"
}
"process: " + [Diagnostics.Process]::GetCurrentProcess().StartTime.ToUniversalTime().ToString('o')
