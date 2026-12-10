#Requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $OutputDirectory,
    [string] $ExpectedVersion,
    [string] $Executable = (Join-Path $PSScriptRoot '../native/target/x86_64-pc-windows-msvc/release/edwin.exe')
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$manifest = Get-Content -Raw -LiteralPath (Join-Path $root 'native/Cargo.toml')
$package = [regex]::Match($manifest, '(?ms)^\[package\]\r?\n(.*?)(?=^\[|\z)').Groups[1].Value
$version = [regex]::Match($package, '(?m)^version\s*=\s*"([^"]+)"').Groups[1].Value
if ($version -cnotmatch '\A[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?\z') {
    throw 'Expected a package version in native/Cargo.toml.'
}
if ($PSBoundParameters.ContainsKey('ExpectedVersion') -and $ExpectedVersion -cne $version) {
    throw "Requested version '$ExpectedVersion' does not match native/Cargo.toml ($version)."
}

# Rusty V8 links the dynamic MSVC C++ runtime. Ship the app-local CRT from the build tools,
# not copies from System32, so a machine without the Visual C++ Redistributable can run Edwin.
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if ($LASTEXITCODE -ne 0 -or -not $vs) { throw 'Visual Studio x64 C++ build tools were not found.' }
$crt = Get-ChildItem -Path "$vs/VC/Redist/MSVC/*/x64/Microsoft.VC*.CRT" -Directory |
    Sort-Object { [version]$_.Parent.Parent.Name } -Descending | Select-Object -First 1
if (-not $crt) { throw "The x64 MSVC redistributable files were not found under $vs." }

$shim = @'
@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "ERRORLEVEL="
set "NODE_EXE="
for %%I in (node.exe) do set "NODE_EXE=%%~$PATH:I"
if not defined NODE_EXE (
    >&2 echo edwind requires Node.js 22.19.0 or newer; node.exe was not found on PATH.
    exit /b 1
)
rem The locked pi-ai and pi-agent-core packages need Node 22.19, newer than launch.mts's own minimum.
"%NODE_EXE%" -e "var v=process.versions.node.split('.').map(Number); process.exit(v[0]>22 || (v[0]===22 && v[1]>=19) ? 0 : 1)"
if not "%ERRORLEVEL%"=="0" (
    >&2 echo edwind requires Node.js 22.19.0 or newer; check the version of node.exe on PATH.
    exit /b 1
)
if not defined EDWIND_MEMORY_MIB set "EDWIND_MEMORY_MIB=1024"
set /p "EDWIND_BUILD=" < "%~dp0VERSION"
"%NODE_EXE%" --experimental-strip-types --disallow-code-generation-from-strings --no-warnings=ExperimentalWarning "--max-old-space-size=%EDWIND_MEMORY_MIB%" "%~dp0server\launch.mts" %*
exit /b %ERRORLEVEL%
'@

$out = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
[IO.Directory]::CreateDirectory($out) > $null
$zip = Join-Path $out "edwin-$version-windows-x64.zip"
$stage = [IO.Directory]::CreateTempSubdirectory('edw-').FullName
try {
    Copy-Item -LiteralPath $Executable -Destination (Join-Path $stage 'edwin.exe')
    Copy-Item -Path (Join-Path $crt.FullName '*.dll') -Destination $stage
    Copy-Item -LiteralPath (Join-Path $root 'LICENSE'), (Join-Path $root 'src'), (Join-Path $root 'scm') -Destination $stage -Recurse
    $module = Join-Path $stage 'modules/notmuch/1.0.0'
    [IO.Directory]::CreateDirectory($module) > $null
    Copy-Item -LiteralPath (Join-Path $root 'modules/notmuch/1.0.0/notmuch.scm'), (Join-Path $root 'modules/notmuch/1.0.0/LICENSE') -Destination $module
    $include = Join-Path $stage 'include'
    [IO.Directory]::CreateDirectory($include) > $null
    Copy-Item -LiteralPath (Join-Path $root 'native/include/edwin-module.h') -Destination $include
    $server = Join-Path $stage 'server'
    [IO.Directory]::CreateDirectory($server) > $null
    Copy-Item -Path (Join-Path $root 'server/*.mts') -Destination $server
    Copy-Item -LiteralPath (Join-Path $root 'server/package.json'), (Join-Path $root 'server/node_modules') -Destination $server -Recurse
    Copy-Item -LiteralPath (Join-Path $root 'server/binding.gyp'), (Join-Path $root 'server/rename-noreplace.c') -Destination $server
    $binding = Join-Path $server 'build/Release'
    [IO.Directory]::CreateDirectory($binding) > $null
    Copy-Item -LiteralPath (Join-Path $root 'server/build/Release/rename_noreplace.node') -Destination $binding
    [IO.File]::WriteAllText((Join-Path $stage 'edwind.cmd'), ($shim -replace '\r?\n', "`r`n") + "`r`n")
    [IO.File]::WriteAllText((Join-Path $stage 'VERSION'), "$version`r`n")
    [IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip)
    [IO.File]::WriteAllText("$zip.sha256", (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant())
    $zip
} finally {
    Remove-Item -LiteralPath $stage -Recurse -Force
}
