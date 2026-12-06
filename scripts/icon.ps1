# 干什么：把一个文件/快捷方式/程序的关联图标导出成 PNG，给卡片台当快捷方式卡的图标用。
# 什么时候用：卡片台请求 /api/icon 且缓存里没有这张图时（由 server.mjs 调起）。
# 什么时候别用：别拿它批量抽整个目录（每个都是一次进程启动）；别对网络地址用。
# 常见坑：.lnk 要先解析 TargetPath 才有图标；没有关联图标的文件（.txt/.zip）会返回非 0，属正常。
param([Parameter(Mandatory=$true)][string]$Target, [Parameter(Mandatory=$true)][string]$Out)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$t = $Target
if ($t -like '*.lnk') {
  $sh = New-Object -ComObject WScript.Shell
  $t = $sh.CreateShortcut($Target).TargetPath
}
if ([string]::IsNullOrWhiteSpace($t) -or -not (Test-Path -LiteralPath $t)) { exit 2 }
$ico = [System.Drawing.Icon]::ExtractAssociatedIcon($t)
if ($null -eq $ico) { exit 3 }
$dir = Split-Path -Parent $Out
if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
$bmp = $ico.ToBitmap()
try { $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png) } finally { $bmp.Dispose(); $ico.Dispose() }
exit 0
