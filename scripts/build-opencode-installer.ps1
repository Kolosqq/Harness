param(
    [string]$MakeNsis,
    [string]$SevenZip,
    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}/(?!\.{1,2}$)[a-zA-Z0-9._-]{1,100}$')][string]$GitHubRepository
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$upstream = Import-PowerShellDataFile -LiteralPath (Join-Path $root 'opencode\upstream.psd1')
$version = (Get-Content -LiteralPath (Join-Path $root 'opencode\package.json') -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Harness requires a stable X.Y.Z version.' }
$bundle = Join-Path $root 'opencode\dist\gui-experimental.cjs'
if (!(Test-Path -LiteralPath $bundle -PathType Leaf)) { throw 'Run npm --prefix opencode ci and npm --prefix opencode run build first.' }
if (!$MakeNsis) {
    $nsis = Get-Command makensis.exe -ErrorAction SilentlyContinue
    if ($nsis) { $MakeNsis = $nsis.Source }
    else {
        $cache = Join-Path $env:LOCALAPPDATA 'electron-builder\Cache'
        $MakeNsis = Get-ChildItem -LiteralPath $cache -Filter makensis.exe -File -Recurse -ErrorAction SilentlyContinue `
            | Where-Object { $_.Directory.Name -ne 'Bin' } | Select-Object -First 1 -ExpandProperty FullName
    }
}
if (!$MakeNsis) { throw 'Install NSIS or pass -MakeNsis with a path to makensis.exe.' }

$output = Join-Path $root "dist\Harness-OpenCode-Setup-$version-x64.exe"
$temporaryOutput = Join-Path (Split-Path -Parent $output) ('.harness-setup-' + [guid]::NewGuid().ToString('N') + '.exe')
$desktop = & (Join-Path $PSScriptRoot 'prepare-opencode-desktop.ps1') `
    -Destination (Join-Path $root "dist\opencode-desktop-$($upstream.Version)-isolated") -SevenZip $SevenZip
$stage = Join-Path ([System.IO.Path]::GetTempPath()) ('harness-package-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $output), (Join-Path $stage 'scripts'), `
    (Join-Path $stage 'lib'), (Join-Path $stage 'opencode\dist') | Out-Null
try {
    $utf8Bom = [Text.UTF8Encoding]::new($true)
    $compiler = Join-Path ([Environment]::GetFolderPath('Windows')) 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    if (!(Test-Path -LiteralPath $compiler -PathType Leaf)) { throw 'The Windows .NET Framework compiler is required.' }
    $icon = Join-Path $root 'assets\harness.ico'
    $launcher = Join-Path $stage 'Harness.exe'
    & $compiler '/nologo' '/codepage:65001' '/target:winexe' '/platform:x64' '/optimize+' "/out:$launcher" "/win32icon:$icon" (Join-Path $root 'opencode\harness-launcher.cs')
    if ($LASTEXITCODE) { throw "Harness launcher build failed with exit code $LASTEXITCODE." }
    foreach ($script in 'start-opencode.ps1', 'launch-harness.ps1', 'update-harness.ps1') {
        [IO.File]::WriteAllText((Join-Path $stage "scripts\$script"), [IO.File]::ReadAllText((Join-Path $PSScriptRoot $script)), $utf8Bom)
    }
    foreach ($source in 'pc-resources.mjs', 'gguf.mjs', 'ollama.mjs', 'ollama-runtime.mjs', 'ollama-gateway.mjs', `
        'llama-runtime.mjs', 'llama-assets.mjs', 'image-references.mjs', 'image-rank.py', 'image-editor.mjs', 'image-edit.py', 'pc-temperatures.ps1') {
        Copy-Item -LiteralPath (Join-Path $root "lib\$source") -Destination (Join-Path $stage 'lib')
    }
    Get-ChildItem -LiteralPath (Join-Path $root 'lib') -Filter 'comfyui*.mjs' -File | Copy-Item -Destination (Join-Path $stage 'lib')
    foreach ($source in 'package.json', 'upstream.psd1', 'windows.mjs', 'windows-native.mjs', 'windows-helper.cs', 'chat-policy.mjs', 'project-context.mjs') {
        Copy-Item -LiteralPath (Join-Path $root "opencode\$source") -Destination (Join-Path $stage 'opencode')
    }
    Copy-Item -LiteralPath $bundle -Destination (Join-Path $stage 'opencode\dist')
    Copy-Item -LiteralPath $icon -Destination $stage
    if ($GitHubRepository) {
        @{ repository = $GitHubRepository } | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $stage 'Harness-OpenCode.update.json') -Encoding ASCII
    }
    & $MakeNsis '/INPUTCHARSET' 'UTF8' "/DHARNESS_OUTPUT=$temporaryOutput" "/DHARNESS_STAGING=$stage" "/DHARNESS_DESKTOP=$desktop" "/DHARNESS_VERSION=$version" (Join-Path $root 'opencode\installer.nsi')
    if ($LASTEXITCODE) { throw "NSIS failed with exit code $LASTEXITCODE." }
    Move-Item -LiteralPath $temporaryOutput -Destination $output -Force
    $output
} finally {
    if (Test-Path -LiteralPath $temporaryOutput -PathType Leaf) { Remove-Item -LiteralPath $temporaryOutput -Force }
    $resolved = [IO.Path]::GetFullPath($stage)
    $parent = [IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd('\')
    if ((Split-Path -Parent $resolved) -eq $parent -and (Split-Path -Leaf $resolved) -match '^harness-package-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
