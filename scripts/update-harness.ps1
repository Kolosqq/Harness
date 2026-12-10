param(
    [ValidateSet('Check', 'Prompt', 'Install')][string]$Mode = 'Check',
    [string]$InstallDirectory = (Split-Path -Parent $PSScriptRoot),
    [string]$LocalReleaseDirectory,
    [string]$ExpectedVersion
)

$ErrorActionPreference = 'Stop'

function Read-HarnessVersion([string]$Value) {
    if ($Value -cnotmatch '^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\z') {
        throw 'Требуется стабильная версия Harness в формате X.Y.Z.'
    }
    [version]$Value
}

function Read-InstalledHarnessVersion {
    $package = Join-Path $InstallDirectory 'opencode\package.json'
    Read-HarnessVersion (([IO.File]::ReadAllText($package) | ConvertFrom-Json).version)
}

function Invoke-HarnessCurl {
    param([uri]$Uri, [IO.Stream]$Destination, [long]$MaxBytes, [int]$TimeoutSeconds)

    $curl = Join-Path ([Environment]::SystemDirectory) 'curl.exe'
    if (![IO.File]::Exists($curl)) { throw 'Для обновления Harness нужен системный curl.exe.' }
    # -q must be the first argument to disable the user's curl configuration.
    $arguments = "-q --silent --globoff --proto =https --tlsv1.2 --connect-timeout 5 --max-time $TimeoutSeconds --max-filesize $MaxBytes"
    $arguments += ' --user-agent Harness-Updater --output - --write-out "%{stderr}%{http_code}\n%{redirect_url}" --url "' + $Uri.AbsoluteUri + '"'
    $start = [Diagnostics.ProcessStartInfo]::new($curl, $arguments)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($start)
    try {
        $metadata = $process.StandardError.ReadToEndAsync()
        $source = $process.StandardOutput.BaseStream
        $buffer = [byte[]]::new(65536)
        $received = 0L
        while (($count = $source.Read($buffer, 0, $buffer.Length)) -gt 0) {
            $received += $count
            if ($received -gt $MaxBytes) { throw 'Ответ канала обновлений Harness превышает допустимый размер.' }
            $Destination.Write($buffer, 0, $count)
        }
        $process.WaitForExit()
        if ($process.ExitCode -eq 63) { throw 'Ответ канала обновлений Harness превышает допустимый размер.' }
        if ($process.ExitCode -ne 0) { throw "Ошибка связи с каналом обновлений Harness (curl $($process.ExitCode))." }
        $response = $metadata.GetAwaiter().GetResult() -split '\r?\n', 2
        if ($response.Count -ne 2 -or $response[0] -cnotmatch '^[1-5][0-9]{2}\z') {
            throw 'Канал обновлений Harness вернул неверный HTTP-ответ.'
        }
        [pscustomobject]@{ Status = [int]$response[0]; Redirect = $response[1] }
    } finally {
        try {
            if (!$process.HasExited) {
                try { $process.Kill() } catch [InvalidOperationException] { if (!$process.HasExited) { throw } }
                $process.WaitForExit()
            }
        } finally {
            $process.Dispose()
        }
    }
}

function Receive-HarnessReleaseFile {
    param([uri]$Uri, [IO.Stream]$Destination, [long]$MaxBytes, [int]$TimeoutSeconds)

    $hosts = 'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    for ($redirects = 0; $redirects -le 4; $redirects++) {
        if (!$Uri.IsAbsoluteUri -or $Uri.Scheme -ne 'https' -or !$Uri.IsDefaultPort -or $Uri.UserInfo -or
            $Uri.Fragment -or $Uri.Host -notin $hosts -or $Uri.AbsoluteUri -match '["\\\s]') {
            throw 'GitHub перенаправил загрузку на недоверенный адрес.'
        }
        $remaining = $TimeoutSeconds - $clock.Elapsed.TotalSeconds
        if ($remaining -le 0) { throw 'Истекло время загрузки обновления Harness.' }
        $Destination.SetLength(0)
        $Destination.Position = 0
        $response = Invoke-HarnessCurl -Uri $Uri -Destination $Destination -MaxBytes $MaxBytes `
            -TimeoutSeconds ([int][Math]::Ceiling($remaining))
        if ($response.Status -eq 200) { return }
        if ($response.Status -notin 301, 302, 303, 307, 308) {
            throw "Канал обновлений Harness вернул HTTP $($response.Status)."
        }
        if ($redirects -eq 4 -or !$response.Redirect -or
            ![uri]::TryCreate($Uri, $response.Redirect, [ref]$Uri)) {
            throw 'Неожиданное перенаправление канала обновлений Harness.'
        }
    }
}

function Get-HarnessRelease([string]$Repository, [version]$CurrentVersion) {
    if ($LocalReleaseDirectory) {
        $manifest = Get-Item -LiteralPath (Join-Path $LocalReleaseDirectory 'release.json')
        if ($manifest.Length -gt 1MB) { throw 'Манифест обновления Harness слишком велик.' }
        $release = [IO.File]::ReadAllText($manifest.FullName) | ConvertFrom-Json
    } else {
        $metadata = [IO.MemoryStream]::new()
        try {
            Receive-HarnessReleaseFile -Uri "https://github.com/$Repository/releases/latest/download/Harness-OpenCode.update-release.json" `
                -Destination $metadata -MaxBytes 1MB -TimeoutSeconds 8
            $release = [Text.Encoding]::UTF8.GetString($metadata.ToArray()) | ConvertFrom-Json
        } finally {
            $metadata.Dispose()
        }
    }
    if ($release.draft -isnot [bool] -or $release.draft -or $release.prerelease -isnot [bool] -or $release.prerelease -or
        $release.tag_name -isnot [string] -or !$release.tag_name.StartsWith('v', [StringComparison]::Ordinal)) {
        throw 'Канал обновлений Harness не вернул стабильный релиз.'
    }
    $version = Read-HarnessVersion $release.tag_name.Substring(1)
    if ($version -le $CurrentVersion) { return }

    $name = "Harness-OpenCode-Setup-$version-x64.exe"
    $assets = @($release.assets | Where-Object { $_.name -ceq $name })
    if ($assets.Count -ne 1) { throw "В релизе Harness $version должен быть один установщик x64." }
    $asset = $assets[0]
    if ($asset.state -cne 'uploaded' -or $asset.digest -cnotmatch '^sha256:[a-fA-F0-9]{64}\z' -or
        ($asset.size -isnot [int] -and $asset.size -isnot [long]) -or $asset.size -lt 1 -or $asset.size -gt 2GB) {
        throw 'В релизе Harness нет размера и SHA-256 готового установщика.'
    }
    $url = "https://github.com/$Repository/releases/download/$($release.tag_name)/$name"
    if (!$LocalReleaseDirectory -and $asset.browser_download_url -ne $url) {
        throw 'Адрес установщика Harness не соответствует заданному репозиторию.'
    }
    [pscustomobject]@{ Version = $version; Name = $name; Size = [long]$asset.size; Sha256 = $asset.digest.Substring(7); Url = $url }
}

function Test-HarnessIsRunning {
    $prefix = $InstallDirectory + [IO.Path]::DirectorySeparatorChar
    foreach ($process in Get-Process) {
        try {
            $path = $process.Path
            if ($path -and $path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { return $true }
        } catch [System.ComponentModel.Win32Exception] {
            # Windows hides executable paths of some processes belonging to other users.
        } finally {
            $process.Dispose()
        }
    }
    return $false
}

function Install-HarnessRelease($Release) {
    $stage = Join-Path ([IO.Path]::GetTempPath()) ('harness-update-' + [guid]::NewGuid().ToString('N'))
    [IO.Directory]::CreateDirectory($stage) | Out-Null
    $installer = Join-Path $stage $Release.Name
    try {
        $output = [IO.File]::Open($installer, 'CreateNew', 'Write', 'None')
        try {
            if ($LocalReleaseDirectory) {
                $source = [IO.File]::OpenRead((Join-Path $LocalReleaseDirectory $Release.Name))
                try {
                    if ($source.Length -ne $Release.Size) { throw 'Размер установщика Harness не совпадает с манифестом.' }
                    $source.CopyTo($output)
                } finally {
                    $source.Dispose()
                }
            } else {
                Receive-HarnessReleaseFile -Uri $Release.Url -Destination $output -MaxBytes $Release.Size -TimeoutSeconds 900
            }
        } finally {
            $output.Dispose()
        }

        $verifiedFile = [IO.File]::Open($installer, 'Open', 'Read', 'Read')
        try {
            $sha256 = [Security.Cryptography.SHA256]::Create()
            try {
                $digest = [BitConverter]::ToString($sha256.ComputeHash($verifiedFile)).Replace('-', '')
            } finally {
                $sha256.Dispose()
            }
            if ($verifiedFile.Length -ne $Release.Size -or $digest -ne $Release.Sha256) {
                throw 'Размер или SHA-256 установщика Harness не совпадает. Установщик не запущен.'
            }
            if (Test-HarnessIsRunning) { throw 'Закройте запущенный Harness из этой папки и повторите обновление.' }
            if ((Read-InstalledHarnessVersion) -ge $Release.Version) { throw 'Установленная версия Harness уже изменилась. Проверьте обновления снова.' }
            # NSIS requires /D to be the last argument and to contain the unquoted absolute path.
            $process = Start-Process -FilePath $installer -ArgumentList "/D=$InstallDirectory" -WorkingDirectory $stage -PassThru
            try {
                $process.WaitForExit()
                if ($process.ExitCode -ne 0) { throw "Установщик Harness завершился с кодом $($process.ExitCode)." }
            } finally {
                $process.Dispose()
            }
        } finally {
            $verifiedFile.Dispose()
        }
        if ((Read-InstalledHarnessVersion) -ne $Release.Version) { throw 'Установщик не подтвердил версию Harness из релиза.' }
    } finally {
        if ([IO.File]::Exists($installer)) { [IO.File]::Delete($installer) }
        if ([IO.Directory]::Exists($stage) -and ![IO.Directory]::GetFileSystemEntries($stage).Length) { [IO.Directory]::Delete($stage) }
    }
}

$InstallDirectory = [IO.Path]::GetFullPath($InstallDirectory).TrimEnd('\', '/')
$marker = Join-Path $InstallDirectory 'Harness-OpenCode.install'
if (!(Test-Path -LiteralPath $marker -PathType Leaf) -or [IO.File]::ReadAllText($marker).Trim() -cne 'Harness OpenCode') {
    throw 'Указанная папка не содержит установленный Harness.'
}
$channel = Join-Path $InstallDirectory 'Harness-OpenCode.update.json'
$repository = $null
if (!$LocalReleaseDirectory) {
    if (!(Test-Path -LiteralPath $channel -PathType Leaf)) { return [pscustomobject]@{ Status = 'Disabled' } }
    $repository = ([IO.File]::ReadAllText($channel) | ConvertFrom-Json).repository
    if ($repository -isnot [string] -or $repository -cnotmatch '^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}/(?!\.{1,2}\z)[a-zA-Z0-9._-]{1,100}\z') {
        throw 'Некорректный репозиторий в канале обновлений Harness.'
    }
}

$hasher = [Security.Cryptography.SHA256]::Create()
try {
    $identifier = [BitConverter]::ToString($hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($InstallDirectory.ToUpperInvariant()))).Replace('-', '')
} finally {
    $hasher.Dispose()
}
$mutex = [Threading.Mutex]::new($false, "Local\Harness-Update-$identifier")
$ownsMutex = $false
try {
    try { $ownsMutex = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $ownsMutex = $true }
    if (!$ownsMutex) { return [pscustomobject]@{ Status = 'Busy' } }

    $current = Read-InstalledHarnessVersion
    $release = Get-HarnessRelease $repository $current
    $result = [pscustomobject]@{ Status = 'Current'; CurrentVersion = $current.ToString(); ReleaseVersion = $null }
    if (!$release) { return $result }

    $result.Status = 'Available'
    $result.ReleaseVersion = $release.Version.ToString()
    if ($Mode -eq 'Check') { return $result }
    if ($ExpectedVersion -and (Read-HarnessVersion $ExpectedVersion) -ne $release.Version) {
        throw 'Версия доступного обновления изменилась. Проверьте обновления снова.'
    }
    if ($Mode -eq 'Prompt') {
        Add-Type -AssemblyName PresentationFramework
        $answer = [System.Windows.MessageBox]::Show("Установить Harness $($release.Version)?", 'Обновление Harness', 'YesNo', 'Question', 'No')
        if ($answer -ne 'Yes') {
            $result.Status = 'Declined'
            return $result
        }
    }
    if (Test-HarnessIsRunning) { throw 'Закройте запущенный Harness из этой папки и повторите обновление.' }
    Install-HarnessRelease $release
    $result.Status = 'Installed'
    $result
} finally {
    if ($ownsMutex) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
