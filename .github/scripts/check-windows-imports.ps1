# Fails when a Windows binary imports the Visual C++ runtime DLLs.
#
# Parley links the C and C++ runtimes statically on Windows (.cargo/config.toml,
# src-tauri/cmake/), so it starts on a PC without the Visual C++ Redistributable.
# A clean Windows has neither MSVCP140*.dll nor VCRUNTIME140*.dll; the Universal
# CRT (api-ms-win-crt-*, ucrtbase.dll) ships with Windows 10 and later and is
# expected. Prints each binary's `dumpbin /dependents` so the log shows the full
# list either way.
#
#   pwsh .github/scripts/check-windows-imports.ps1 -Dumpbin <dumpbin.exe> <binary>...
param(
    [Parameter(Mandatory = $true)] [string] $Dumpbin,
    [Parameter(Mandatory = $true, ValueFromRemainingArguments = $true)] [string[]] $Binaries
)

$ErrorActionPreference = 'Stop'
$failed = @()
foreach ($binary in $Binaries) {
    if (-not (Test-Path $binary)) {
        Write-Host "::error::$binary was not built"
        $failed += $binary
        continue
    }
    $output = & $Dumpbin /nologo /dependents $binary
    if ($LASTEXITCODE -ne 0) { throw "dumpbin failed on $binary ($LASTEXITCODE)" }
    Write-Host "== $binary"
    $output | ForEach-Object { Write-Host $_ }
    $runtime = $output | Where-Object { $_ -match '^\s*(MSVCP140\S*|VCRUNTIME140\S*)\.dll\s*$' }
    if ($runtime) {
        Write-Host "::error::$binary imports the Visual C++ runtime: $(($runtime | ForEach-Object { $_.Trim() }) -join ', ')"
        $failed += $binary
    }
}
if ($failed.Count -gt 0) { exit 1 }
