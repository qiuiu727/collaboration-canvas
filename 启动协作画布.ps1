param(
    [ValidateRange(1024,65535)]
    [int]$Port = 47624,
    [switch]$ServerOnly
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
if (!$ServerOnly) {
    $delivery = Join-Path $root '交付'
    $runtime = Join-Path $delivery '运行版'
    $direct = Get-Item -LiteralPath (Join-Path $runtime '协作画布.exe') -ErrorAction SilentlyContinue
    if ($direct -and !(Test-Path -LiteralPath (Join-Path $runtime 'resources/app.asar') -PathType Leaf)) {
        throw "应用目录缺少资源，请完整解压协作画布发布包到 $runtime。"
    }
    $legacy = Get-ChildItem -LiteralPath $delivery -File -Filter '协作画布*.exe' -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^协作画布(?:-\d+\.\d+\.\d+)?\.exe$' -and $_.VersionInfo.ProductVersion -match '^\d+\.\d+\.\d+(?:\.\d+)?$' } |
        Sort-Object -Property @{ Expression = { [version]$_.VersionInfo.ProductVersion }; Descending = $true },
            @{ Expression = { $_.Name -eq '协作画布.exe' }; Descending = $true } |
        Select-Object -First 1
    $executable = if ($direct) { $direct } else { $legacy }
    if (!$executable) { throw "找不到 $delivery 中的协作画布桌面程序。" }
    $workingDirectory = if ($direct) { $runtime } else { $root }
    $start = @{ FilePath = $executable.FullName; WorkingDirectory = $workingDirectory }
    if ($PSBoundParameters.ContainsKey('Port')) {
        $start.ArgumentList = "--port=$Port"
    }
    Start-Process @start
    return
}
$node = Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1
if ([int]((& $node.Source -p "process.versions.node.split('.')[0]")) -lt 22) {
    throw '协作画布需要 Node.js 22 或更新版本。'
}
$base = "http://127.0.0.1:$Port"

function Read-CanvasHealth {
    try { Invoke-RestMethod -Uri "$base/api/health" -NoProxy -TimeoutSec 1 } catch { $null }
}

$health = Read-CanvasHealth
if ($health -and ($health.app -ne 'collaboration-canvas' -or $health.directory -ne $root)) {
    throw "端口 $Port 由另一服务占用，请传入新的 -Port。"
}
if ($health) {
    $serviceVersion = $null
    if (![version]::TryParse($health.version, [ref]$serviceVersion) -or $serviceVersion -lt [version]'0.2.1') {
        throw "端口 $Port 正在运行旧版协作画布。请直接打开新版 EXE，或通过 -Port 选择另一个开发端口。"
    }
}
if (!$health) {
    $data = Join-Path $root '数据'
    New-Item -ItemType Directory -Path $data -Force | Out-Null
    $server = Join-Path $root 'src/server.mjs'
    $process = Start-Process -FilePath $node.Source -ArgumentList ('"{0}" --port {1}' -f $server,$Port) -WorkingDirectory $root -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $data "server-$Port.log") -RedirectStandardError (Join-Path $data "server-$Port.error.log")
    for ($attempt = 0; $attempt -lt 32; $attempt++) {
        $health = Read-CanvasHealth
        if ($health) { break }
        $process.Refresh()
        if ($process.HasExited) { break }
        Start-Sleep -Milliseconds 200
    }
    if (!$health -or $health.app -ne 'collaboration-canvas' -or $health.directory -ne $root) {
        throw "本机服务启动失败。请查看 数据/server-$Port.error.log，也可以换用 -Port。"
    }
}
"协作画布已启动 $base"
