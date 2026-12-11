try {
    $installDirectory = Split-Path -Parent $PSScriptRoot
    $config = Join-Path $env:LOCALAPPDATA 'Harness\OpenCode\config\opencode\opencode.json'
    $offline = (Test-Path -LiteralPath $config -PathType Leaf) -and
        ((Get-Content -LiteralPath $config -Raw -Encoding UTF8 | ConvertFrom-Json).websearch -eq $false)
    if (!$offline -and (Test-Path -LiteralPath (Join-Path $installDirectory 'Harness-OpenCode.update.json') -PathType Leaf)) {
        try {
            $update = & (Join-Path $PSScriptRoot 'update-harness.ps1') -Mode Prompt -InstallDirectory $installDirectory
            # The installer owns the "Запустить Harness" choice on its finish page.
            if ($update.Status -eq 'Installed') { return }
        } catch {
            Write-Warning ('Обновление Harness: ' + $_.Exception.Message)
        }
    }
    & (Join-Path $PSScriptRoot 'start-opencode.ps1') | Out-Null
} catch {
    Add-Type -AssemblyName PresentationFramework
    [System.Windows.MessageBox]::Show($_.Exception.Message, 'Harness', 'OK', 'Error') | Out-Null
    exit 1
}
