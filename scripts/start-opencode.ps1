param(
    [string]$Profile = (Join-Path $env:LOCALAPPDATA 'Harness\OpenCode'),
    [string]$DesktopExe,
    [string]$PluginDirectory = (Join-Path $PSScriptRoot '..\opencode'),
    [switch]$EnableWindows,
    [ValidateSet('exa', 'tinyfish', 'tavily', 'firecrawl', 'parallel', 'offline')][string]$SearchProvider
)

$ErrorActionPreference = 'Stop'
$Profile = [IO.Path]::GetFullPath($Profile)
$PluginDirectory = [IO.Path]::GetFullPath($PluginDirectory)
if (!(Test-Path -LiteralPath (Join-Path $PluginDirectory 'dist\gui-experimental.cjs') -PathType Leaf)) {
    throw 'Не найдена сборка плагина Harness.'
}

$upstream = Import-PowerShellDataFile -LiteralPath (Join-Path $PluginDirectory 'upstream.psd1')
$appVersion = $upstream.Version
if (!$DesktopExe) {
    $bundled = Join-Path $PSScriptRoot "..\opencode-desktop\OpenCode.exe"
    $managed = Join-Path $Profile "desktop-app\$appVersion"
    $DesktopExe = if (Test-Path -LiteralPath $bundled -PathType Leaf) {
        [IO.Path]::GetFullPath($bundled)
    } elseif (Test-Path -LiteralPath (Join-Path $managed 'OpenCode.exe') -PathType Leaf) {
        Join-Path $managed 'OpenCode.exe'
    } else {
        $prepared = & (Join-Path $PSScriptRoot 'prepare-opencode-desktop.ps1') -Destination $managed
        Join-Path $prepared 'OpenCode.exe'
    }
}

$requireVersion = Join-Path (Split-Path -Parent $DesktopExe) 'resources\opencode-cli.version'
if (!(Test-Path -LiteralPath $requireVersion -PathType Leaf) -or (Get-Content -LiteralPath $requireVersion -Raw).Trim() -ne $appVersion) {
    throw "Для этой сборки Harness требуется OpenCode Desktop $appVersion."
}

$configDirectory = Join-Path $Profile 'config\opencode'
New-Item -ItemType Directory -Force -Path $configDirectory | Out-Null
$tokenFile = Join-Path $Profile 'ollama-token'
if (!(Test-Path -LiteralPath $tokenFile)) {
    $tokenBytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($tokenBytes) } finally { $rng.Dispose() }
    $token = ([BitConverter]::ToString($tokenBytes)).Replace('-', '').ToLowerInvariant()
    [IO.File]::WriteAllText($tokenFile, $token)
}
$gatewayPort = if ($env:HARNESS_OLLAMA_GATEWAY_PORT) { [int]$env:HARNESS_OLLAMA_GATEWAY_PORT } else { 11437 }
$llamaGatewayPort = if ($env:HARNESS_LLAMA_GATEWAY_PORT) { [int]$env:HARNESS_LLAMA_GATEWAY_PORT } else { 11439 }
$config = Join-Path $configDirectory 'opencode.json'
$serviceConfig = Join-Path $configDirectory 'service.json'
if (!(Test-Path -LiteralPath $serviceConfig)) {
    $servicePort = if ($env:HARNESS_OPENCODE_SERVICE_PORT) { [int]$env:HARNESS_OPENCODE_SERVICE_PORT } else { 29143 }
    if ($servicePort -lt 1024 -or $servicePort -gt 65535) { throw 'Некорректный порт OpenCode Server.' }
    [IO.File]::WriteAllText($serviceConfig, "{`"hostname`":`"127.0.0.1`",`"port`":$servicePort}", [Text.UTF8Encoding]::new($false))
}
$chatPermissions = @(
    @{action = '*'; resource = '*'; effect = 'deny'},
    @{action = 'websearch'; resource = '*'; effect = 'allow'},
    @{action = 'webfetch'; resource = '*'; effect = 'allow'}
)
$chatDescription = 'Переписка и поиск актуальных сведений в интернете'
$chatSystem = 'Ты локальный ассистент. Отвечай кратко и на языке пользователя. ' +
    'Для текущей погоды и других сведений, которые могут измениться, сразу используй поиск в интернете. ' +
    'При неясных сокращениях сначала проверь исходное написание через поиск или уточни место у пользователя. ' +
    'Для прогноза проверь совпадение города и местной даты в источнике. Если данных в результатах мало, открой найденный источник. ' +
    'Укажи дату или время прогноза и ссылку на источник. Если проверить сведения не удалось, скажи об этом.'
$thinkingVariant = @{id = 'thinking'; body = @{chat_template_kwargs = @{enable_thinking = $true}}}
$llamaModel = 'qwen3.8-27b-q6_k'
$settings = [ordered]@{
    autoupdate = $false
    plugins = @($PluginDirectory)
    model = "harness-llama/$llamaModel"
    default_agent = 'Чат'
    compaction = @{auto = $true; background = $true; buffer = '18%'; keep = @{tokens = 15000}}
    providers = @{
        ollama = @{settings = @{baseURL = "http://127.0.0.1:$gatewayPort/v1"; apiKey = "{file:$tokenFile}"}}
        'harness-llama' = @{
            name = 'Harness · llama.cpp'
            package = '@opencode/ai/providers/openai-compatible'
            settings = @{baseURL = "http://127.0.0.1:$llamaGatewayPort/v1"; apiKey = "{file:$tokenFile}"}
            models = @{$llamaModel = @{
                name = 'Qwen 3.8 27B UD-Q6_K'
                capabilities = @{tools = $true; input = @('text'); output = @('text')}
                limit = @{context = 65536; input = 65536; output = 8192}
                body = @{chat_template_kwargs = @{enable_thinking = $false}}
                variants = @($thinkingVariant)
            }}
        }
    }
    policies = @(
        @{action = 'provider.use'; resource = '*'; effect = 'deny'},
        @{action = 'provider.use'; resource = 'ollama'; effect = 'allow'},
        @{action = 'provider.use'; resource = 'harness-llama'; effect = 'allow'},
        @{action = 'experimental.server.pair'; resource = '*'; effect = 'deny'}
    )
    websearch = @{provider = 'tinyfish'}
    permissions = @(
        @{action = '*'; resource = '*'; effect = 'ask'},
        @{action = 'external_directory'; resource = '*'; effect = 'deny'},
        @{action = 'question'; resource = '*'; effect = 'allow'}
    )
    agents = [ordered]@{
        'Чат' = @{mode = 'primary'; description = $chatDescription; system = $chatSystem; permissions = $chatPermissions}
        build = @{hidden = $true}
        plan = @{hidden = $true}
        'Агент' = @{mode = 'primary'; description = 'Работа с проектами, браузером и инструментами'; system = 'Ты локальный агент разработки. Учитывай инструкции проекта, проверяй изменения и соблюдай запрошенные разрешения.'}
        'harness-developer' = @{name = 'Разработчик'; mode = 'subagent'; description = 'Реализует изменения и запускает проверки'; system = 'Изучи проект, внеси необходимые изменения и проверь их.'}
        'harness-analyst' = @{name = 'Аналитик'; mode = 'subagent'; description = 'Уточняет требования и критерии приёмки'; system = 'Проверь сценарии и граничные случаи. Оставь файлы как есть.'}
        'harness-designer' = @{name = 'Дизайнер'; mode = 'subagent'; description = 'Проверяет дизайн и доступность'; system = 'Оцени интерфейс, взаимодействие и доступность. Оставь файлы как есть.'}
        'harness-tester' = @{name = 'Тестировщик'; mode = 'subagent'; description = 'Проверяет сценарии и регрессии'; system = 'Воспроизведи сценарии и сообщи о проверенных результатах.'}
        'harness-reviewer' = @{name = 'Ревьюер'; mode = 'subagent'; description = 'Проводит независимое ревью'; system = 'Найди дефекты в изменениях. Оставь файлы как есть.'}
    }
}
foreach ($role in 'harness-analyst', 'harness-designer', 'harness-reviewer') {
    $settings.agents[$role].permissions = @(
        @{action = 'edit'; resource = '*'; effect = 'deny'},
        @{action = 'bash'; resource = '*'; effect = 'deny'},
        @{action = 'shell'; resource = '*'; effect = 'deny'}
    )
}
if (!(Test-Path -LiteralPath $config)) {
    [IO.File]::WriteAllText($config, ($settings | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
}
function Set-ConfigField($Object, [string]$Name, $Value) {
    Add-Member -InputObject $Object -MemberType NoteProperty -Name $Name -Value $Value -Force
}
$pluginStamp = Join-Path $Profile 'plugin-location'
$previousPlugin = if (Test-Path -LiteralPath $pluginStamp) { [IO.File]::ReadAllText($pluginStamp) } else { $null }
$current = Get-Content -Raw -Encoding UTF8 -LiteralPath $config | ConvertFrom-Json
$before = $current | ConvertTo-Json -Compress -Depth 100
if (!$current.agents) { Set-ConfigField $current 'agents' ([pscustomobject]@{}) }
if (!$current.agents.plan) { Set-ConfigField $current.agents 'plan' ([pscustomobject]@{}) }
Set-ConfigField $current.agents.plan 'hidden' $true
if ($current.default_agent -eq 'plan') { Set-ConfigField $current 'default_agent' 'Чат' }
if (!$current.agents.'Чат') { Set-ConfigField $current.agents 'Чат' ([pscustomobject]$settings.agents['Чат']) }
$chat = $current.agents.'Чат'
Set-ConfigField $chat 'permissions' $chatPermissions
if (!$chat.description -or $chat.description -eq 'Переписка без инструментов и доступа к рабочей папке') {
    Set-ConfigField $chat 'description' $chatDescription
}
if (!$chat.system -or $chat.system -eq 'Ты локальный ассистент. Отвечай на языке пользователя.') {
    Set-ConfigField $chat 'system' $chatSystem
}
$modelConfig = $current.providers.'harness-llama'.models.$llamaModel
if ($modelConfig) {
    if (!$modelConfig.body) { Set-ConfigField $modelConfig 'body' ([pscustomobject]@{}) }
    if (!$modelConfig.body.chat_template_kwargs) {
        Set-ConfigField $modelConfig.body 'chat_template_kwargs' ([pscustomobject]@{})
    }
    Set-ConfigField $modelConfig.body.chat_template_kwargs 'enable_thinking' $false
    if ($modelConfig.variants.id -notcontains $thinkingVariant.id) {
        Set-ConfigField $modelConfig 'variants' (@($modelConfig.variants | Where-Object { $_ }) + @($thinkingVariant))
    }
}
if ($previousPlugin -ne $PluginDirectory) {
    Set-ConfigField $current 'plugins' (@($current.plugins | Where-Object { $_ -ne $previousPlugin -and $_ -ne $PluginDirectory }) + @($PluginDirectory))
}
if ($SearchProvider) {
    $websearch = if ($SearchProvider -eq 'offline') { $false } else { @{provider = $SearchProvider} }
    Set-ConfigField $current 'websearch' $websearch
    $permissions = @($current.permissions | Where-Object { $_.action -notin 'webfetch', 'browser' -or $_.resource -ne '*' -or $_.effect -ne 'deny' })
    if ($SearchProvider -eq 'offline') {
        $permissions += @{action = 'webfetch'; resource = '*'; effect = 'deny'}, @{action = 'browser'; resource = '*'; effect = 'deny'}
    }
    Set-ConfigField $current 'permissions' $permissions
}
if ($before -cne ($current | ConvertTo-Json -Compress -Depth 100)) {
    [IO.File]::WriteAllText($config, ($current | ConvertTo-Json -Depth 100), [Text.UTF8Encoding]::new($false))
}
if ($previousPlugin -ne $PluginDirectory) {
    [IO.File]::WriteAllText($pluginStamp, $PluginDirectory)
}
$launchEnv = @{
    OPENCODE_DESKTOP_TEST_ROOT = $Profile
    OPENCODE_DISABLE_MODELS_FETCH = 'true'
    OPENCODE_CONFIG_PROJECT_DISABLE = 'true'
    OPENCODE_CONFIG_DIR = $configDirectory
    HARNESS_OPENCODE_PROFILE = $Profile
    HARNESS_HOST_HOME = $env:USERPROFILE
    HARNESS_OPENCODE_PLUGIN = $PluginDirectory
    HARNESS_OPENCODE_WINDOWS = if ($EnableWindows) { '1' } else { '0' }
    USERPROFILE = $Profile
    APPDATA = Join-Path $Profile 'AppData\Roaming'
    LOCALAPPDATA = Join-Path $Profile 'AppData\Local'
}
$originalEnv = @{}
try {
    New-Item -ItemType Directory -Force -Path $launchEnv.APPDATA,$launchEnv.LOCALAPPDATA | Out-Null
    foreach ($key in $launchEnv.Keys) {
        $originalEnv[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
        [Environment]::SetEnvironmentVariable($key, $launchEnv[$key], 'Process')
    }
    $process = Start-Process -FilePath $DesktopExe -PassThru
} finally {
    foreach ($key in $originalEnv.Keys) { [Environment]::SetEnvironmentVariable($key, $originalEnv[$key], 'Process') }
}
$process.Id
