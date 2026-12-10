$ErrorActionPreference = 'Stop'
$result = @{}

function Add-Temperature([string]$Name, [double]$Value, [switch]$Hottest) {
    if ($Value -le 0 -or $Value -gt 150 -or [double]::IsNaN($Value)) { return }
    if (!$result.ContainsKey($Name) -or ($Hottest -and $Value -gt $result[$Name])) {
        $result[$Name] = [Math]::Round($Value)
    }
}

function Read-HwInfoString($View, [long]$Offset) {
    $buffer = [byte[]]::new(128)
    $null = $View.ReadArray($Offset, $buffer, 0, $buffer.Length)
    [Text.Encoding]::ASCII.GetString($buffer).Split([char]0)[0]
}

function Read-HwInfoTemperatures {
    try { $mapping = [IO.MemoryMappedFiles.MemoryMappedFile]::OpenExisting('Global\HWiNFO_SENS_SM2', 'Read') }
    catch { return }
    try {
        $view = $mapping.CreateViewAccessor(0, 0, 'Read')
        try {
            if ($view.Capacity -lt 44 -or $view.ReadUInt32(0) -ne 0x53695748) { return }
            $poll = $view.ReadInt64(12)
            if ([Math]::Abs([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - $poll) -gt 30) { return }
            $groups = [long]$view.ReadUInt32(20)
            $groupSize = [long]$view.ReadUInt32(24)
            $groupCount = [long]$view.ReadUInt32(28)
            $readings = [long]$view.ReadUInt32(32)
            $readingSize = [long]$view.ReadUInt32(36)
            $readingCount = [long]$view.ReadUInt32(40)
            if ($groups -lt 44 -or $readings -lt 44 -or $groupSize -lt 264 -or $readingSize -lt 316 -or
                $groupCount -gt 1024 -or $readingCount -gt 4096 -or
                $groups + $groupSize * $groupCount -gt $view.Capacity -or
                $readings + $readingSize * $readingCount -gt $view.Capacity) { return }
            $nvidiaGroup = -1
            for ($index = 0; $index -lt $readingCount; $index++) {
                $record = $readings + $index * $readingSize
                if ($view.ReadUInt32($record) -ne 1) { continue }
                $group = [long]$view.ReadUInt32($record + 4)
                if ($group -ge $groupCount) { continue }
                $label = Read-HwInfoString $view ($record + 12)
                $device = Read-HwInfoString $view ($groups + $group * $groupSize + 8)
                $value = $view.ReadDouble($record + 284)
                if ($device -match '^CPU' -and $label -match '^CPU (Package|\(Tctl/Tdie\))$') {
                    Add-Temperature 'cpu' $value -Hottest
                }
                if ($device -match '^GPU.*(NVIDIA|GeForce)') {
                    if ($nvidiaGroup -eq -1) { $nvidiaGroup = $group }
                    if ($nvidiaGroup -ne $group) { continue }
                    if ($label -eq 'GPU Temperature') { Add-Temperature 'gpu' $value }
                    if ($label -match '^GPU Memory (Junction )?Temperature$') { Add-Temperature 'vram' $value }
                }
                if ($device -match '\b(DIMM|DDR[345]|SPD)\b' -and $label -match 'Temperature') {
                    Add-Temperature 'ram' $value -Hottest
                }
            }
        } finally { $view.Dispose() }
    } finally { $mapping.Dispose() }
}

try { Read-HwInfoTemperatures } catch {}
try {
    $sensors = Get-CimInstance -Namespace root/LibreHardwareMonitor -ClassName Sensor -Filter "SensorType='Temperature'" -OperationTimeoutSec 2
    foreach ($sensor in $sensors) {
        $label = $sensor.Name
        $id = $sensor.Identifier
        if ($id -match '^/(intelcpu|amdcpu)/' -and $label -match '^CPU (Package|Core \(Tctl/Tdie\))$') { Add-Temperature 'cpu' $sensor.Value -Hottest }
        if ($id -match '^/gpu-nvidia/0/' -and $label -eq 'GPU Core') { Add-Temperature 'gpu' $sensor.Value }
        if ($id -match '^/gpu-nvidia/0/' -and $label -match 'GPU Memory( Junction)?$') { Add-Temperature 'vram' $sensor.Value }
        if ($id -match '^/(ram|memory|dimm)/') { Add-Temperature 'ram' $sensor.Value -Hottest }
    }
} catch {}
$result | ConvertTo-Json -Compress
