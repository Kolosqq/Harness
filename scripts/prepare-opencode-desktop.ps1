param(
    [Parameter(Mandatory)][string]$Destination,
    [string]$SevenZip
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$upstream = Import-PowerShellDataFile -LiteralPath (Join-Path $root 'opencode\upstream.psd1')
$Destination = [IO.Path]::GetFullPath($Destination)
$versionFile = Join-Path $Destination 'resources\opencode-cli.version'
function Disable-ProtocolRegistration([string]$Desktop) {
    & node (Join-Path $PSScriptRoot 'patch-opencode-desktop.mjs') (Join-Path $Desktop 'resources\app.asar')
    if ($LASTEXITCODE) { throw 'Не удалось изолировать привязку ссылок OpenCode Desktop.' }
}
if ((Test-Path -LiteralPath (Join-Path $Destination 'OpenCode.exe') -PathType Leaf) -and
    (Test-Path -LiteralPath $versionFile -PathType Leaf) -and (Get-Content -Raw -LiteralPath $versionFile).Trim() -eq $upstream.Version) {
    Disable-ProtocolRegistration $Destination
    return $Destination
}
if (Test-Path -LiteralPath $Destination) { throw "Папка OpenCode занята незавершённой установкой: $Destination" }
if (!$SevenZip) {
    $command = Get-Command 7z.exe -ErrorAction SilentlyContinue
    $SevenZip = if ($command) { $command.Source } else { Join-Path $env:ProgramFiles '7-Zip\7z.exe' }
}
if (!(Test-Path -LiteralPath $SevenZip -PathType Leaf)) { throw 'Для сборки из исходников нужен 7-Zip.' }

$cache = Join-Path $env:LOCALAPPDATA 'Harness\OpenCode\downloads'
$parent = Split-Path -Parent $Destination
New-Item -ItemType Directory -Force -Path $cache,$parent | Out-Null
$installer = Join-Path $cache "OpenCode-$($upstream.Version)-x64.exe"
$curl = Join-Path $env:SystemRoot 'System32\curl.exe'
if (!(Test-Path -LiteralPath $installer -PathType Leaf)) {
    $partial = "$installer.part"
    & $curl --fail --location --retry 2 --continue-at - --output $partial `
        "https://github.com/anomalyco/opencode/releases/download/v$($upstream.Version)/opencode-desktop-win-x64.exe"
    if ($LASTEXITCODE) { throw 'Не удалось скачать OpenCode Desktop.' }
    if ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne $upstream.WindowsX64Sha256) { throw 'SHA-256 OpenCode Desktop не совпадает.' }
    Move-Item -LiteralPath $partial -Destination $installer
}
if ((Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -ne $upstream.WindowsX64Sha256) { throw 'SHA-256 OpenCode Desktop не совпадает.' }

$stage = Join-Path $parent ('.opencode-stage-' + [guid]::NewGuid().ToString('N'))
$outer = Join-Path $stage 'nsis'
$inner = Join-Path $stage 'desktop'
New-Item -ItemType Directory -Path $outer,$inner | Out-Null
try {
    & $SevenZip x -y -bso0 -bsp0 "-o$outer" $installer '-ir!app-64.7z'
    if ($LASTEXITCODE) { throw 'Не удалось прочитать официальный пакет OpenCode.' }
    $archive = @(Get-ChildItem -LiteralPath $outer -Filter 'app-64.7z' -File -Recurse)
    if ($archive.Count -ne 1) { throw 'Не найден архив OpenCode Desktop x64.' }
    & $SevenZip x -y -bso0 -bsp0 "-o$inner" $archive[0].FullName
    if ($LASTEXITCODE) { throw 'Не удалось распаковать OpenCode Desktop.' }
    $marker = Join-Path $inner 'resources\opencode-cli.version'
    if (!(Test-Path -LiteralPath (Join-Path $inner 'OpenCode.exe') -PathType Leaf) -or
        !(Test-Path -LiteralPath $marker -PathType Leaf) -or (Get-Content -Raw -LiteralPath $marker).Trim() -ne $upstream.Version) {
        throw 'Распакованный пакет OpenCode не соответствует закреплённой версии.'
    }
    $feed = Join-Path $inner 'resources\app-update.yml'
    if (Test-Path -LiteralPath $feed -PathType Leaf) { Move-Item -LiteralPath $feed -Destination "$feed.harness-disabled" }
    & $curl --fail --location --silent --show-error --output (Join-Path $inner 'OpenCode-LICENSE.txt') `
        "https://raw.githubusercontent.com/anomalyco/opencode/$($upstream.Revision)/LICENSE"
    if ($LASTEXITCODE) { throw 'Не удалось получить лицензию исходного релиза OpenCode.' }
    Disable-ProtocolRegistration $inner
    Move-Item -LiteralPath $inner -Destination $Destination
    return $Destination
} finally {
    if ((Split-Path -Parent ([IO.Path]::GetFullPath($stage))) -eq $parent -and (Split-Path -Leaf $stage) -match '^\.opencode-stage-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
}
