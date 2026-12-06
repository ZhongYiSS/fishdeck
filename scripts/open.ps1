# open.ps1 -- open a path, shortcut or URL, the same thing a double-click does
# what: hands the target to the Windows shell (explorer / Start-Process)
# when: a card just needs to launch something and you do not want a wrapper script
# when not: when you need to wait for a result or show progress -- write a real action script
# gotchas: the path must exist; .lnk is opened through the shell so its working dir is respected

param(
    [Parameter(Mandatory = $true)][string]$Target
)

$t = $Target.Trim().Trim('"').Trim("'")

if ($t -match '^https?://') {
    Start-Process $t
    "opened $t"
    exit 0
}

if (-not (Test-Path -LiteralPath $t)) {
    "target not found: $t"
    exit 1
}

Start-Process -FilePath $t
"opened $t"
