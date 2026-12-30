param(
    [string]$Proxy = $env:HTTPS_PROXY,
    [string]$OutputDirectory,
    [string]$ElectronDist
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$work = Join-Path $root '.package-work'
$package = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
$version = $package.version
$electronVersion = $package.devDependencies.electron
$builder = Join-Path $root 'node_modules/electron-builder/cli.js'
$builderPackage = Join-Path $root 'node_modules/electron-builder/package.json'
$node = Get-Command node -CommandType Application | Select-Object -First 1 -ExpandProperty Source

if (!$OutputDirectory) {
    $OutputDirectory = Join-Path $work ("output-$version-" + [Guid]::NewGuid().ToString('N'))
}
$output = [IO.Path]::GetFullPath($OutputDirectory, $root)
if ((Split-Path -Parent $output) -ne $work -or (Test-Path -LiteralPath $output)) {
    throw '请为 -OutputDirectory 指定 .package-work 下尚未创建的一级目录。'
}
if (Test-Path -LiteralPath $work -PathType Container) {
    if ((Get-Item -LiteralPath $work -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw '.package-work 必须是项目内的普通目录。'
    }
}
if (!$Proxy) {
    throw '请使用 -Proxy 指定仅供本次打包调用的代理地址。'
}
if (!(Test-Path -LiteralPath $builder -PathType Leaf) -or
    (Get-Content -LiteralPath $builderPackage -Raw | ConvertFrom-Json).version -ne $package.devDependencies.'electron-builder') {
    throw '请先使用项目的 package-lock.json 准备本地构建依赖。'
}
if (!(Test-Path -LiteralPath (Join-Path $root $package.main) -PathType Leaf) -or
    !(Test-Path -LiteralPath (Join-Path $root $package.build.win.icon) -PathType Leaf)) {
    throw '找不到桌面应用入口或 Windows 应用图标。'
}

$filename = "electron-v$electronVersion-win32-x64.zip"
$download = "https://github.com/electron/electron/releases/download/v$electronVersion"
$dist = if ($ElectronDist) { [IO.Path]::GetFullPath($ElectronDist, $root) } else { Join-Path $work 'electron' }
$archive = Join-Path $dist $filename
$envNames = @('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'ELECTRON_BUILDER_CACHE',
    'CSC_IDENTITY_AUTO_DISCOVERY', 'ELECTRON_BUILDER_BINARIES_MIRROR')
$saved = @{}
foreach ($name in $envNames) {
    $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}

Push-Location -LiteralPath $root
try {
    $env:HTTP_PROXY = $Proxy
    $env:HTTPS_PROXY = $Proxy
    $env:ALL_PROXY = $Proxy
    $env:NO_PROXY = '127.0.0.1,localhost'
    $env:ELECTRON_BUILDER_CACHE = Join-Path $work 'builder'
    $env:ELECTRON_BUILDER_BINARIES_MIRROR =
        'https://github.com/electron-userland/electron-builder-binaries/releases/download/'
    $env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'

    $hashLines = & curl.exe --proxy $Proxy --noproxy ' ' --fail --silent --show-error --location `
        --connect-timeout 10 --max-time 55 --retry 2 "$download/SHASUMS256.txt"
    if ($LASTEXITCODE -ne 0) { throw '无法下载 Electron 官方 SHA-256 清单。' }
    $hashLine = $hashLines | Where-Object { $_ -match "\s+\*?$([regex]::Escape($filename))$" } |
        Select-Object -First 1
    $expected = ($hashLine -split '\s+')[0]
    if ($expected -notmatch '^[a-fA-F0-9]{64}$') { throw 'Electron 发布清单缺少目标文件。' }

    if ($ElectronDist) {
        if (!(Test-Path -LiteralPath $archive -PathType Leaf) -or
            (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expected) {
            throw '指定的 Electron 归档不存在或 SHA-256 与官方发布清单不一致。'
        }
    } elseif (!(Test-Path -LiteralPath $archive -PathType Leaf)) {
        New-Item -Path $dist -ItemType Directory -Force | Out-Null
        $partial = Join-Path $dist ($filename + '.' + [Guid]::NewGuid().ToString('N') + '.download')
        try {
            & curl.exe --proxy $Proxy --noproxy ' ' --fail --silent --show-error --location `
                --connect-timeout 10 --max-time 240 --retry 2 --output $partial "$download/$filename"
            if ($LASTEXITCODE -ne 0) { throw '无法下载 Electron Windows x64 运行时。' }
            if ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne $expected) {
                throw 'Electron 运行时的 SHA-256 与官方发布清单不一致。'
            }
            [IO.File]::Move($partial, $archive)
        } finally {
            if (Test-Path -LiteralPath $partial -PathType Leaf) { Remove-Item -LiteralPath $partial -Force }
        }
    } elseif ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expected) {
        throw '缓存的 Electron 运行时 SHA-256 不一致，请指定已校验的 -ElectronDist。'
    }
    Write-Output "已核对 Electron $electronVersion Windows x64 SHA-256 $expected"

    & $node $builder --win zip --x64 --publish never "--config.electronDist=$dist" "--config.directories.output=$output"
    if ($LASTEXITCODE -ne 0) { throw '构建 Windows 应用目录和 ZIP 失败。' }

    $artifact = Get-Item -LiteralPath (Join-Path $output "collaboration-canvas-$version-win-x64.zip")
    $runtime = Join-Path $output 'win-unpacked'
    . (Join-Path $root '发布归档校验.ps1')
    if ($artifact.Length -lt 20MB -or !(Test-CanvasZipRuntime $artifact.FullName $runtime)) {
        throw 'Windows 发布 ZIP 与应用目录的内容不一致。'
    }
    [pscustomobject]@{
        RuntimeDirectory = $runtime
        Executable = Join-Path $runtime '协作画布.exe'
        Archive = $artifact.FullName
        Bytes = $artifact.Length
        SHA256 = (Get-FileHash -LiteralPath $artifact.FullName -Algorithm SHA256).Hash
    }
} finally {
    Pop-Location
    foreach ($name in $envNames) {
        [Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process')
    }
}
