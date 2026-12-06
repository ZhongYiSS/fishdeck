# example-status.ps1 -- sample action script for FishDeck
# what: prints a few lines so you can see how a card surfaces script output
# when: trying FishDeck for the first time, or as a template for your own scripts
# when not: do not use this as a real service controller
# gotchas: output is captured as plain text; keep it short, the card footer shows the last line

param(
    [string]$Action = 'status',
    [string]$Name = 'world',
    [int]$Times = 1
)

switch ($Action) {
    'hello' {
        "Hello from FishDeck. $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')"
    }
    'greet' {
        if ($Times -lt 1) { $Times = 1 }
        if ($Times -gt 10) { $Times = 10 }
        for ($i = 1; $i -le $Times; $i++) { "Hello, $Name ($i/$Times)" }
    }
    'disk' {
        Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object {
            '{0}  free {1:N1} GB / total {2:N1} GB' -f $_.DeviceID, ($_.FreeSpace / 1GB), ($_.Size / 1GB)
        }
    }
    default {
        "FishDeck example script is alive. $(Get-Date -Format 'HH:mm:ss')"
    }
}
