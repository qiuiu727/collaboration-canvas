[CmdletBinding()]
param(
    [string]$Executable,
    [string]$Archive,
    [string]$CaptureFolder,
    [switch]$KeepFixture,
    [switch]$ProjectDeliveryLayout,
    [switch]$CheckGoogleDrive,
    [switch]$CheckCloudSync,
    [switch]$CheckCodexPicker,
    [switch]$CheckAntigravitySetup
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Add-Type -AssemblyName UIAutomationTypes, UIAutomationClient

function Confirm-Check {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw $Message }
}

function Wait-Check {
    param([scriptblock]$Probe, [string]$Description, [int]$Seconds = 18)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $detail = ''
    while ($timer.Elapsed.TotalSeconds -lt $Seconds) {
        try {
            $value = & $Probe
            if ($value) { return $value }
        } catch { $detail = $_.Exception.Message }
        Start-Sleep -Milliseconds 125
    }
    throw "等待 $Description 超时。$detail"
}

function Read-JsonFile {
    param([string]$File)
    if (Test-Path -LiteralPath $File -PathType Leaf) {
        $share = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
        $inputStream = [IO.FileStream]::new($File, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share)
        try {
            $reader = [IO.StreamReader]::new($inputStream, [Text.Encoding]::UTF8)
            try { $reader.ReadToEnd() | ConvertFrom-Json }
            finally { $reader.Dispose() }
        } finally { $inputStream.Dispose() }
    }
}

function Get-RunFiles {
    $folder = Join-Path $testData 'runs'
    if (Test-Path -LiteralPath $folder) {
        Get-ChildItem -LiteralPath $folder -Filter '*.json' -File -Recurse |
            ForEach-Object { Read-JsonFile $_.FullName }
    }
}

function Get-TestWindow {
    param([int]$OwnerId)
    $owner = Get-Process -Id $OwnerId -ErrorAction SilentlyContinue
    if ($owner) {
        $owner.Refresh()
        if ($owner.MainWindowHandle -ne [IntPtr]::Zero -and $owner.MainWindowTitle -like '*协作画布*') {
            [System.Windows.Automation.AutomationElement]::FromHandle($owner.MainWindowHandle)
        }
    }
}

function Find-NamedElement {
    param($Window, [string]$Name, $ControlType)
    $automation = [System.Windows.Automation.AutomationElement]
    $nameCondition = [System.Windows.Automation.PropertyCondition]::new($automation::NameProperty, $Name)
    $condition = $nameCondition
    if ($ControlType) {
        $typeCondition = [System.Windows.Automation.PropertyCondition]::new($automation::ControlTypeProperty, $ControlType)
        $condition = [System.Windows.Automation.AndCondition]::new($nameCondition, $typeCondition)
    }
    $Window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
}

function Invoke-Button {
    param($Window, [string]$Name, [switch]$ContentOnly)
    $button = Wait-Check {
        if ($ContentOnly) {
            $automation = [System.Windows.Automation.AutomationElement]
            $conditions = [System.Windows.Automation.AndCondition]::new(
                [System.Windows.Automation.PropertyCondition]::new($automation::NameProperty, $Name),
                [System.Windows.Automation.PropertyCondition]::new($automation::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
            )
            $contentStart = $Window.Current.BoundingRectangle.Top + 70
            $Window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $conditions) |
                Where-Object { $_.Current.IsEnabled -and $_.Current.BoundingRectangle.Top -ge $contentStart } |
                Select-Object -First 1
        } else {
            $control = Find-NamedElement $Window $Name ([System.Windows.Automation.ControlType]::Button)
            if ($control -and $control.Current.IsEnabled) { $control }
        }
    } "界面按钮 [$Name]"
    Invoke-AccessibleButton $button $Name
}

function Invoke-AccessibleButton {
    param($Button, [string]$Name)
    $action = $null
    if ($Button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$action)) {
        $action.Invoke()
    } elseif ($Button.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$action)) {
        $action.Toggle()
    } else {
        throw "按钮 [$Name] 没有可用的 UIA 操作。"
    }
}

function Find-Handoff {
    param($Window, [int]$Round, [string]$Title)
    $condition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button
    )
    $roundText = '第\s*' + $Round + '\s*轮'
    $Window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition) |
        Where-Object {
            $_.Current.IsEnabled -and $_.Current.Name.StartsWith($Title, [StringComparison]::Ordinal) -and
            $_.Current.Name -match $roundText
        } |
        Select-Object -First 1
}

function Get-TextField {
    param($Window, [string]$Name)
    $field = Find-NamedElement $Window $Name ([System.Windows.Automation.ControlType]::Edit)
    if ($field) {
        $pattern = $null
        if ($field.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) { $pattern }
    }
}

function New-IsolatedProject {
    param($Window, [string]$ProjectDirectory, [string]$Name)
    Invoke-Button $Window '新建项目'
    $nameField = Wait-Check { Get-TextField $Window '项目名称' } '新项目名称输入框'
    $nameField.SetValue($Name)
    Confirm-Check (-not (Find-NamedElement $Window '包含演示节点和连线')) '新建项目仍包含演示模板选项。'
    Invoke-Button $Window '新建'
    $created = Wait-Check {
        Get-ChildItem -LiteralPath $ProjectDirectory -Filter '*.json' -File |
            ForEach-Object { Read-JsonFile $_.FullName } |
            Where-Object name -eq $Name |
            Select-Object -First 1
    } '新建真实项目落盘'
    [void](Wait-Check {
        -not (Find-NamedElement $Window '新建' ([System.Windows.Automation.ControlType]::Button))
    } '新建对话完成并切换到当前项目')
    return $created
}

function Find-ProjectDeletionDialog {
    param($Window)
    $condition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::NameProperty, '删除项目'
    )
    foreach ($region in $Window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)) {
        if (Find-NamedElement $region '取消' ([System.Windows.Automation.ControlType]::Button)) { return $region }
    }
}

function Write-FixtureJson {
    param([string]$File, $Value)
    [IO.File]::WriteAllText($File, ($Value | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
}

function Normalize-AccessibleText {
    param([string]$Value)
    if ($null -eq $Value) { return '' }
    $line = [Environment]::NewLine
    $Value.Replace($line, [string][char]10).TrimEnd([char[]]@([char]10, [char]13))
}

function Find-VisiblePrompt {
    param($Window, [string]$Expected)
    $automation = [System.Windows.Automation.AutomationElement]
    $trueCondition = [System.Windows.Automation.Condition]::TrueCondition
    $scope = [System.Windows.Automation.TreeScope]::Descendants
    $target = Normalize-AccessibleText $Expected
    $label = '完整实际提示词'
    $labelCondition = [System.Windows.Automation.PropertyCondition]::new($automation::NameProperty, $label)
    foreach ($region in $Window.FindAll($scope, $labelCondition)) {
        $parts = [Collections.Generic.List[string]]::new()
        foreach ($node in @($region) + @($region.FindAll($scope, $trueCondition))) {
            $pattern = $null
            if ($node.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) {
                if ((Normalize-AccessibleText $pattern.DocumentRange.GetText(-1)) -ceq $target) { return $true }
            }
            $name = $node.Current.Name
            if ((Normalize-AccessibleText $name) -ceq $target) { return $true }
            if ($node.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text -and $name -and
                $name -cne $label) { $parts.Add($name) }
        }
        if ((Normalize-AccessibleText ($parts -join [char]10)) -ceq $target) { return $true }
    }
    $textType = [System.Windows.Automation.PropertyCondition]::new(
        $automation::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text
    )
    foreach ($fragment in $Window.FindAll($scope, $textType)) {
        if ((Normalize-AccessibleText $fragment.Current.Name) -ceq $target) { return $true }
    }
    return $false
}

function Start-Desktop {
    $start = [Diagnostics.ProcessStartInfo]::new($standalone)
    $start.WorkingDirectory = $launchFolder
    $start.UseShellExecute = $false
    $start.Environment['PATH'] = $systemPath
    $start.Environment['TEMP'] = $testTemp
    $start.Environment['TMP'] = $testTemp
    $start.Environment['APPDATA'] = $testRoaming
    $start.Environment['LOCALAPPDATA'] = $testLocal
    foreach ($name in @('PORTABLE_EXECUTABLE_DIR', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_ENABLE_LOGGING')) {
        [void]$start.Environment.Remove($name)
    }
    foreach ($argument in @('--port=0', '--force-renderer-accessibility')) {
        $start.ArgumentList.Add($argument)
    }
    $launch = [Diagnostics.Process]::Start($start)
    $info = [pscustomobject]@{ Launcher = $launch; RuntimeId = 0; Window = $null }
    $script:launches.Add($info)
    $descriptor = Wait-Check { Read-JsonFile $marker } '独立桌面服务启动凭据' 45
    $info.RuntimeId = [int]$descriptor.pid
    Confirm-Check (
        $descriptor.desktop -and $descriptor.app -eq 'collaboration-canvas' -and
        [IO.Path]::GetFullPath($descriptor.dataDirectory) -eq $testData -and
        $descriptor.origin -match '^http://127\.0\.0\.1:\d+$'
    ) '启动描述符与隔离数据目录不匹配。'
    $healthResponse = Invoke-RestMethod -Uri ($descriptor.origin + '/api/health') -NoProxy -TimeoutSec 5
    Confirm-Check (
        $healthResponse.desktop -and $healthResponse.realRunsOnly -and $healthResponse.pid -eq $info.RuntimeId
    ) '本机健康检查未识别出独立程序服务。'
    $info.Window = Wait-Check { Get-TestWindow $info.RuntimeId } '原生协作画布窗口' 25
    return $info
}

function Get-ProcessFamily {
    param($Info)
    $all = Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine
    $ids = [Collections.Generic.HashSet[int]]::new()
    [void]$ids.Add($Info.Launcher.Id)
    [void]$ids.Add($Info.RuntimeId)
    do {
        $prior = $ids.Count
        foreach ($item in $all) {
            if ($ids.Contains([int]$item.ParentProcessId)) { [void]$ids.Add([int]$item.ProcessId) }
        }
    } while ($prior -ne $ids.Count)
    $all | Where-Object { $ids.Contains([int]$_.ProcessId) }
}

function Describe-NativeRuntime {
    param($Info)
    $processes = @(Get-ProcessFamily $Info)
    $runtime = $processes | Where-Object { $_.ProcessId -eq $Info.RuntimeId } | Select-Object -First 1
    Confirm-Check ([bool]$runtime.ExecutablePath) '找不到打包运行时进程的可执行文件。'
    Confirm-Check (
        $Info.Launcher.Id -eq $Info.RuntimeId -and
        [IO.Path]::GetFullPath($runtime.ExecutablePath) -eq [IO.Path]::GetFullPath($standalone)
    ) '实际窗口与服务应由所启动的应用 EXE 直接承载。'
    $relative = [IO.Path]::GetRelativePath($fixture, $runtime.ExecutablePath)
    Confirm-Check (
        -not $relative.StartsWith('..') -and -not [IO.Path]::IsPathRooted($relative)
    ) '运行时来自隔离测试目录以外。'
    $resources = Join-Path (Split-Path -Parent $runtime.ExecutablePath) 'resources\app.asar'
    Confirm-Check (Test-Path -LiteralPath $resources -PathType Leaf) '运行时没有加载包内应用资源。'
    Confirm-Check (
        @($processes | Where-Object { $_.Name -in @('node.exe', 'msedge.exe', 'chrome.exe', 'pwsh.exe', 'powershell.exe') }).Count -eq 0
    ) '隔离程序运行时树出现外部 Node、浏览器或 PowerShell。'
    $renderer = @($processes | Where-Object { $_.ExecutablePath -eq $runtime.ExecutablePath -and $_.CommandLine -match '--type=renderer(?:\s|$)' })
    Confirm-Check ($renderer.Count -gt 0) '没有观察到由包内可执行文件承载的渲染器。'
    [pscustomobject]@{
        title = $Info.Window.Current.Name
        image = $runtime.Name
        launcherIsRuntime = $true
        packagedRuntimePath = $relative
        packagedResources = $true
        packagedResourcesSha256 = (Get-FileHash -LiteralPath $resources).Hash
        packagedRendererCount = $renderer.Count
        processImages = @($processes.Name | Sort-Object -Unique)
    }
}

function Close-Desktop {
    param($Info)
    if ($Info.RuntimeId -le 0) { return $false }
    $owner = Get-Process -Id $Info.RuntimeId -ErrorAction SilentlyContinue
    if ($owner -and $owner.MainWindowHandle -ne [IntPtr]::Zero) {
        [void]$owner.CloseMainWindow()
    }
    try {
        [void](Wait-Check {
            $current = Get-Process -Id $Info.RuntimeId -ErrorAction SilentlyContinue
            $Info.Launcher.Refresh()
            -not $current -and $Info.Launcher.HasExited -and -not (Test-Path -LiteralPath $marker)
        } '窗口和独立服务正常退出' 16)
        return $true
    } catch {
        Write-Warning $_.Exception.Message
        return $false
    }
}

if ($CaptureFolder) {
    Add-Type -AssemblyName System.Drawing.Common
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CanvasNativeCapture {
    [StructLayout(LayoutKind.Sequential)]
    public struct Bounds {
        public int Left, Top, Right, Bottom;
    }
    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr window, out Bounds bounds);
    [DllImport("user32.dll")]
    public static extern bool PrintWindow(IntPtr window, IntPtr context, uint flags);
}
'@
}

function Save-WindowImage {
    param($Info, [string]$Name)
    if (-not $CaptureFolder) { return }
    $path = Join-Path $CaptureFolder $Name
    try {
        $owner = Get-Process -Id $Info.RuntimeId
        $handle = $owner.MainWindowHandle
        $bounds = [CanvasNativeCapture+Bounds]::new()
        Confirm-Check ([CanvasNativeCapture]::GetWindowRect($handle, [ref]$bounds)) '无法读取独立窗口的尺寸。'
        $bitmap = [Drawing.Bitmap]::new($bounds.Right - $bounds.Left, $bounds.Bottom - $bounds.Top)
        try {
            $drawing = [Drawing.Graphics]::FromImage($bitmap)
            try {
                $context = $drawing.GetHdc()
                try {
                    Confirm-Check ([CanvasNativeCapture]::PrintWindow($handle, $context, 2)) '独立窗口未返回图像。'
                } finally {
                    $drawing.ReleaseHdc($context)
                }
            } finally {
                $drawing.Dispose()
            }
            $colors = [Collections.Generic.HashSet[int]]::new()
            for ($y = 35; $y -lt $bitmap.Height - 10; $y += 24) {
                for ($x = 20; $x -lt $bitmap.Width - 10; $x += 24) {
                    [void]$colors.Add($bitmap.GetPixel($x, $y).ToArgb())
                }
            }
            Confirm-Check ($colors.Count -ge 12) '图像缺少可见的应用内容。'
            New-Item -ItemType Directory -Path $CaptureFolder -Force | Out-Null
            $bitmap.Save($path, [Drawing.Imaging.ImageFormat]::Png)
            Write-Host "已截取独立窗口 $path"
            return $true
        } finally {
            $bitmap.Dispose()
        }
    } catch {
        Write-Warning $_.Exception.Message
        return $false
    }
}

$project = Split-Path -Parent $PSScriptRoot
if ($Archive -and $Executable) { throw '请只指定 -Archive 或 -Executable。' }
if ($Archive) {
    $archivePath = (Resolve-Path -LiteralPath $Archive).Path
} else {
    if (-not $Executable) { $Executable = Join-Path $project '交付/运行版/协作画布.exe' }
    $source = (Resolve-Path -LiteralPath $Executable).Path
    $sourceFolder = Split-Path -Parent $source
    $sourceResources = Join-Path $sourceFolder 'resources/app.asar'
    Confirm-Check (Test-Path -LiteralPath $sourceResources -PathType Leaf) '请选择应用目录中的协作画布 EXE。'
}
$isolated = [IO.Path]::GetFullPath((Split-Path -Parent $project))
$fixture = Join-Path $isolated ('协作画布-desktop-accept-' + [Guid]::NewGuid().ToString('N'))
$launchFolder = if ($ProjectDeliveryLayout) { Join-Path $fixture '交付/运行版' } else { Join-Path $fixture '程序 应用目录' }
$testData = if ($ProjectDeliveryLayout) { Join-Path $fixture '数据' } else { Join-Path $launchFolder '协作画布数据' }
$testTemp = Join-Path $fixture '临时'
$testRoaming = Join-Path $fixture 'Roaming'
$testLocal = Join-Path $fixture 'Local'
$standalone = Join-Path $launchFolder '协作画布.exe'
$marker = Join-Path $testData '.canvas-service.json'
$systemPath = (Join-Path $env:SystemRoot 'System32') + ';' + $env:SystemRoot
$launches = [Collections.Generic.List[object]]::new()
$initial = $null
$reopened = $null
$evidence = $null

try {
    foreach ($path in @($launchFolder, $testTemp, $testRoaming, $testLocal)) {
        New-Item -ItemType Directory -Path $path -Force | Out-Null
    }
    if ($ProjectDeliveryLayout) {
        New-Item -ItemType File -Path (Join-Path $fixture '项目简介.md'), (Join-Path $fixture '启动协作画布.ps1') | Out-Null
    }
    if ($Archive) {
        [IO.Compression.ZipFile]::ExtractToDirectory($archivePath, $launchFolder)
    } else {
        Get-ChildItem -LiteralPath $sourceFolder -Force | Where-Object Name -ne '协作画布数据' | ForEach-Object {
            Copy-Item -LiteralPath $_.FullName -Destination $launchFolder -Recurse
        }
        Confirm-Check ((Get-FileHash -LiteralPath $source).Hash -eq (Get-FileHash -LiteralPath $standalone).Hash) '隔离复制件的 EXE SHA-256 不匹配。'
        Confirm-Check (
            (Get-FileHash -LiteralPath $sourceResources).Hash -eq
            (Get-FileHash -LiteralPath (Join-Path $launchFolder 'resources/app.asar')).Hash
        ) '隔离复制件的应用资源 SHA-256 不匹配。'
    }
    Confirm-Check (
        (Test-Path -LiteralPath $standalone -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path $launchFolder 'resources/app.asar') -PathType Leaf) -and
        -not (Test-Path -LiteralPath $testData)
    ) '应以完整且没有运行数据的独立应用目录开始测试。'
    $expectedLaunchItems = @(Get-ChildItem -LiteralPath $launchFolder -Force -Name)
    if (!$ProjectDeliveryLayout) { $expectedLaunchItems += '协作画布数据' }

    $initial = Start-Desktop
    $projectsFolder = Join-Path $testData 'projects'
    [void](Wait-Check { Find-NamedElement $initial.Window '还没有项目' } '首次启动的空工作区')
    Confirm-Check (@(Get-ChildItem -LiteralPath $projectsFolder -Filter '*.json' -File).Count -eq 0) '首次启动不应自动新建项目。'
    $disposable = New-IsolatedProject $initial.Window $projectsFolder '待删除的空白验收项目'
    $disposableFile = Join-Path $projectsFolder ($disposable.id + '.json')
    Confirm-Check (Test-Path -LiteralPath $disposableFile) '手动创建项目未落盘。'
    $goalInput = Wait-Check { Get-TextField $initial.Window '输入' } '单次工作流的左侧输入框'
    Confirm-Check (-not (Get-TextField $initial.Window '成品输出')) '单次工作流不应显示成品输出框。'
    [void](Wait-Check {
        Find-NamedElement $initial.Window '输入' ([System.Windows.Automation.ControlType]::Button)
    } '单次工作流的左侧输入端口')
    [void](Wait-Check {
        Find-NamedElement $initial.Window '输出' ([System.Windows.Automation.ControlType]::Button)
    } '单次工作流的右侧输出端口')
    Confirm-Check (-not (Find-NamedElement $initial.Window '完成输出')) '单次工作流不应显示顶部完成输出端口。'
    Confirm-Check (-not (Find-NamedElement $initial.Window '本机演示')) '窗口仍显示本机演示标记。'
    Confirm-Check (
        $disposable.mode -eq 'real' -and $disposable.workflowMode -eq 'single' -and
        @($disposable.nodes).Count -eq 0 -and @($disposable.edges).Count -eq 0 -and
        !$goalInput.Current.Value -and -not (Find-NamedElement $initial.Window '编辑分工 Codex')
    ) '手动创建应得到空白真实项目。'
    [void](Wait-Check { Find-NamedElement $initial.Window '设置项目目标' ([System.Windows.Automation.ControlType]::Button) } '画布的设置项目目标入口')
    [void](Wait-Check { Find-NamedElement $initial.Window '新增提示词' ([System.Windows.Automation.ControlType]::Button) } '画布的新增提示词入口')
    Confirm-Check (-not (Find-NamedElement $initial.Window '添加节点')) '画布仍显示旧的添加节点标题。'

    [void](Wait-Check {
        Find-NamedElement $initial.Window '添加项目文件夹' ([System.Windows.Automation.ControlType]::Button)
    } '项目栏中的文件夹入口')
    Invoke-Button $initial.Window '重命名'
    $renameField = Wait-Check { Get-TextField $initial.Window '项目名称' } '侧栏改名输入框'
    Confirm-Check ($renameField.Current.Value -eq $disposable.name) '改名输入框未显示原名称。'
    $renamed = '已改名的隔离验收项目'
    $renameField.SetValue($renamed)
    Invoke-Button $initial.Window '保存'
    [void](Wait-Check {
        $entry = Read-JsonFile $disposableFile
        $entry -and $entry.name -eq $renamed -and $entry.id -eq $disposable.id -and
        (Find-NamedElement $initial.Window $renamed)
    } '新名称落在原项目并刷新导航')

    # 确认框和删除只在当前隔离目录的末项上操作。
    Invoke-Button $initial.Window '删除项目'
    $deleteDialog = Wait-Check { Find-ProjectDeletionDialog $initial.Window } '删除项目的确认对话框'
    Invoke-Button $deleteDialog '取消'
    [void](Wait-Check { -not (Find-ProjectDeletionDialog $initial.Window) } '取消后关闭删除确认框')
    Confirm-Check (Test-Path -LiteralPath $disposableFile -PathType Leaf) '取消删除不应影响项目。'
    Invoke-Button $initial.Window '删除项目'
    $deleteDialog = Wait-Check { Find-ProjectDeletionDialog $initial.Window } '第二次删除确认'
    Invoke-Button $deleteDialog '删除项目'
    [void](Wait-Check {
        !(Test-Path -LiteralPath $disposableFile) -and !(Find-ProjectDeletionDialog $initial.Window)
    } '确认后只删除所选验收项目')
    [void](Wait-Check { Find-NamedElement $initial.Window '还没有项目' } '删除末项后的空工作区')
    Confirm-Check (@(Get-ChildItem -LiteralPath $projectsFolder -Filter '*.json' -File).Count -eq 0) '删除末项后不应自动新建项目。'
    Confirm-Check (Close-Desktop $initial) '空工作区关闭失败。'
    $initial = Start-Desktop
    [void](Wait-Check { Find-NamedElement $initial.Window '还没有项目' } '重开后的空工作区')
    Confirm-Check (@(Get-ChildItem -LiteralPath $projectsFolder -Filter '*.json' -File).Count -eq 0) '重开空工作区不应自动新建项目。'

    $created = New-IsolatedProject $initial.Window $projectsFolder '首页方案验收'
    Confirm-Check ($created.id -ne $disposable.id -and $created.mode -eq 'real' -and @($created.nodes).Count -eq 0) '重开后应能手动创建无预置节点的真实项目。'
    $projectFile = Join-Path $projectsFolder ($created.id + '.json')
    $inputText = @('从首页规划开始。', '交互须同时适合键盘和鼠标。') -join [char]10
    $startupGuidance = @('请总控先核对页面的信息层级。', '保留键盘访问路径。') -join [char]10
    $goal = @('整理可直接评审的首页方案。', '交付信息层级、主要操作和验证步骤。') -join [char]10
    $criteria = '键盘可切换表格行，且详情跟随当前行。'
    $goalInput = Wait-Check { Get-TextField $initial.Window '输入' } '新项目的单次输入框'
    $goalInput.SetValue($inputText)
    Invoke-Button $initial.Window '保存输入'
    [void](Wait-Check {
        $entry = Read-JsonFile $projectFile
        $entry -and $entry.workflowMode -eq 'single' -and $entry.workflowPrompt -ceq $inputText -and !$entry.goal
    } '多行输入独立保存为单次工作流输入')

    $modePicker = Wait-Check {
        Find-NamedElement $initial.Window '工作流模式' ([System.Windows.Automation.ControlType]::ComboBox)
    } '工作流模式下拉框'
    $modePicker.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Expand()
    $goalModeOption = Wait-Check { Find-NamedElement $initial.Window '面向目标工作流' } '可选择面向目标工作流'
    $goalModeOption.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select()
    $topGoal = Wait-Check { Get-TextField $initial.Window '项目目标' } '目标工作流的上方目标输入'
    $goalCriteria = Wait-Check { Get-TextField $initial.Window '完成标准' } '上方完成标准输入'
    $goalGuideField = Wait-Check { Get-TextField $initial.Window '启动引导' } '目标工作流的左侧启动引导框'
    [void](Wait-Check { Find-NamedElement $initial.Window '接收方 · 总控' } '目标工作流默认将引导发送给总控')
    $goalGuideField.SetValue($startupGuidance)
    Invoke-Button $initial.Window '保存引导'
    [void](Wait-Check {
        Find-NamedElement $initial.Window '需要设置总控'
    } '画布上的待设置总控位置')
    Confirm-Check (-not (Find-NamedElement $initial.Window '总控' ([System.Windows.Automation.ControlType]::ComboBox))) '总控入口应在画布内。'
    $topGoal.SetValue($goal)
    $goalCriteria.SetValue($criteria)
    Invoke-Button $initial.Window '保存设置'
    $stored = Wait-Check {
        $entry = Read-JsonFile $projectFile
        if ($entry -and $entry.workflowMode -eq 'goal' -and $entry.goal -ceq $goal -and $entry.goalCriteria -ceq $criteria -and
            $entry.goalGuidance -ceq $startupGuidance) {
            $entry
        }
    } '目标和完成标准与左侧启动引导分别保存'
    Confirm-Check (
        !(Get-TextField $initial.Window '输入') -and
        !(Get-TextField $initial.Window '提示词输入') -and
        !(Find-NamedElement $initial.Window '输入' ([System.Windows.Automation.ControlType]::Button)) -and
        !(Find-NamedElement $initial.Window '提示词输入' ([System.Windows.Automation.ControlType]::Button)) -and
        !(Find-NamedElement $initial.Window '输出' ([System.Windows.Automation.ControlType]::Button)) -and
        $stored.workflowPrompt -ceq $inputText
    ) '目标工作流应切换为启动引导并隐藏两侧端口，保留切回后所需的单次输入。'
    Invoke-Button $initial.Window '开始协作'
    [void](Wait-Check {
        Find-NamedElement $initial.Window '请先填写或选择总控会话，再开始面向目标工作流。'
    } '缺少总控时回到工作流设置')
    Confirm-Check (@(Get-RunFiles).Count -eq 0) '目标模式缺少总控时不应派发。'

    if ($CheckGoogleDrive) {
        Invoke-Button $initial.Window 'Google Drive'
        [void](Wait-Check { Find-NamedElement $initial.Window '在浏览器授权并选择文件夹' } '真实 Drive 授权入口')
        Confirm-Check (-not (Find-NamedElement $initial.Window '打开演示文件夹')) 'Drive 菜单仍包含本机演示入口。'
        Confirm-Check (-not (Test-Path -LiteralPath (Join-Path $testData 'google-drive'))) '打开 Drive 菜单时不应创建授权。'
        Invoke-Button $initial.Window '关闭' -ContentOnly
    }
    if ($CheckCloudSync) {
        Invoke-Button $initial.Window '项目设置'
        [void](Wait-Check { Find-NamedElement $initial.Window '项目云同步' } '独立的项目云同步区域')
        [void](Wait-Check { Find-NamedElement $initial.Window '授权并启用' } '云同步的显式授权入口')
        [void](Wait-Check { Find-NamedElement $initial.Window '已关闭' } '项目云同步默认关闭')
        Confirm-Check (-not (Test-Path -LiteralPath (Join-Path $testData 'project-sync'))) '只查看设置时不应创建同步凭据。'
        Invoke-Button $initial.Window '关闭' -ContentOnly
    }
    if ($CheckCodexPicker) {
        Invoke-Button $initial.Window '开始配对'
        [void](Wait-Check { Find-NamedElement $initial.Window '反重力' ([System.Windows.Automation.ControlType]::Button) } '与 Codex 共用的反重力入口')
        Confirm-Check (-not (Find-NamedElement $initial.Window '演示')) '接入界面仍允许选择演示。'
        Invoke-Button $initial.Window 'Codex'
        Invoke-Button $initial.Window '选择 Codex 程序'
        $automation = [System.Windows.Automation.AutomationElement]
        $matchingPicker = [System.Windows.Automation.AndCondition]::new(
            [System.Windows.Automation.PropertyCondition]::new($automation::NameProperty, '选择 Codex 命令行程序 codex.exe'),
            [System.Windows.Automation.PropertyCondition]::new($automation::ProcessIdProperty, $initial.RuntimeId)
        )
        $picker = Wait-Check {
            $candidate = $initial.Window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $matchingPicker)
            if ($candidate) { $candidate }
            else { $automation::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $matchingPicker) }
        } '原生 Codex 程序选择窗口'
        $picker.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern).Close()
        [void](Wait-Check {
            $button = Find-NamedElement $initial.Window '选择 Codex 程序' ([System.Windows.Automation.ControlType]::Button)
            $button -and $button.Current.IsEnabled
        } '取消后可重新选择 Codex 程序')
        Confirm-Check (-not (Test-Path -LiteralPath (Join-Path $testData '插件配置'))) '取消浏览不应生成配对文件。'
        Invoke-Button $initial.Window '关闭' -ContentOnly
    }
    if ($CheckAntigravitySetup) {
        Confirm-Check (-not (Find-NamedElement $initial.Window '接入反重力' ([System.Windows.Automation.ControlType]::Button))) '侧栏仍有单独的反重力配对入口。'
        Invoke-Button $initial.Window '开始配对'
        [void](Wait-Check { Find-NamedElement $initial.Window 'Codex' ([System.Windows.Automation.ControlType]::Button) } '与反重力共用的 Codex 入口')
        Invoke-Button $initial.Window '反重力'
        [void](Wait-Check { Find-NamedElement $initial.Window '尚未设置' } '首次配对跳到反重力工作区设置')
        Invoke-Button $initial.Window '选择文件夹'
        $automation = [System.Windows.Automation.AutomationElement]
        $matchingFolderPicker = [System.Windows.Automation.AndCondition]::new(
            [System.Windows.Automation.PropertyCondition]::new($automation::NameProperty, '选择项目目录'),
            [System.Windows.Automation.PropertyCondition]::new($automation::ProcessIdProperty, $initial.RuntimeId)
        )
        $folderPicker = Wait-Check {
            $candidate = $initial.Window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $matchingFolderPicker)
            if ($candidate) { $candidate }
            else { $automation::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $matchingFolderPicker) }
        } '原生反重力项目文件夹选择窗口'
        $folderPicker.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern).Close()
        Confirm-Check (-not (Test-Path -LiteralPath (Join-Path $testData '插件配置'))) '取消选择不应生成配对插件。'
        $workspace = (New-Item -ItemType Directory -Path (Join-Path $fixture '反重力隔离工作区')).FullName
        Invoke-Button $initial.Window '选择文件夹'
        $folderPicker = Wait-Check {
            $candidate = $initial.Window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $matchingFolderPicker)
            if ($candidate) { $candidate }
            else { $automation::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $matchingFolderPicker) }
        } '重新打开原生反重力项目文件夹选择窗口'
        $folderField = Wait-Check {
            $edits = $folderPicker.FindAll([System.Windows.Automation.TreeScope]::Descendants,
                [System.Windows.Automation.PropertyCondition]::new($automation::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit))
            foreach ($edit in $edits) {
                if ($edit.Current.AutomationId -ne '1001' -and $edit.Current.Name -notmatch '^(?:文件夹|Folder)\s*[:：]?\s*$') { continue }
                $value = $null
                if ($edit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$value)) { return $value }
            }
        } '原生选择窗口的文件夹输入'
        $folderField.SetValue($workspace)
        Invoke-Button $folderPicker '选择文件夹'
        [void](Wait-Check { Find-NamedElement $initial.Window '等待反重力配对' } '工作区就绪后的反重力配对向导')
        [void](Wait-Check { Find-NamedElement $initial.Window '在要接入的反重力对话发送 @协作。' } '@协作 配对提示')
        [void](Wait-Check { Find-NamedElement $initial.Window '打开反重力' ([System.Windows.Automation.ControlType]::Button) } '反重力客户端按钮')
        Confirm-Check (-not (Find-NamedElement $initial.Window '复制确认短语')) '新配对向导仍要求复制编号。'
        Confirm-Check (-not (Find-NamedElement $initial.Window '打开配对目录')) '新配对向导仍要求手动打开说明目录。'
        $plugins = @(Get-ChildItem -LiteralPath (Join-Path $workspace '.agents/plugins') -Directory)
        Confirm-Check ($plugins.Count -eq 1) '隔离工作区应只安装一个可复用的反重力插件。'
        $manifest = Read-JsonFile (Join-Path $plugins[0].FullName 'plugin.json')
        Confirm-Check ($manifest.name -ceq $plugins[0].Name -and $manifest.displayName -ceq '协作') '隔离工作区缺少可通过 @协作 选择的项目级插件。'
        if ($CaptureFolder) {
            Confirm-Check (Save-WindowImage $initial '反重力界面配对-独立程序.png') '未能截取反重力图形配对向导。'
        }
        Invoke-Button $initial.Window '关闭' -ContentOnly
    }
    Confirm-Check (@(Get-RunFiles).Count -eq 0) '编辑目标或查看连接不应启动协作。'
    $runtime = Describe-NativeRuntime $initial
    Confirm-Check (Close-Desktop $initial) '首次运行未正常退出。'

    # 只在已关闭的隔离数据目录写入可回读的真实模式项目和已完成记录。
    $roleText = '汇整首页信息、操作入口和验证步骤。'
    $stored.controllerId = 'codex'
    $stored.nodes = @(
        @{ id='codex'; type='session'; provider='codex'; x=194; y=120; title='验收总控'; text=$roleText; inputs=@('in','workflow-in'); outputs=@('out') }
        @{ id='worker'; type='session'; provider='antigravity'; x=488; y=275; title='入口设计'; text='交付首页信息层级和入口设计。'; inputs=@('in'); outputs=@('out') }
        @{ id='review'; type='session'; provider='codex'; x=790; y=380; title='核对方案'; text='检查主要操作和验证步骤。'; inputs=@('in'); outputs=@('out') }
    )
    $branchPortId = [Guid]::NewGuid().ToString()
    $stored.edges = @(
        @{ id='dispatch'; kind='control-out'; from='codex'; to='worker' }
        @{ id='handoff'; kind='control-in'; from='worker'; to='codex' }
        @{ id='normal-review'; from='worker'; fromPort='out'; to='review'; toPort='in'; branchPorts=@($branchPortId) }
        @{ id='retry'; from='worker'; fromPort='out'; to='codex'; toPort='in'; branchOf='normal-review'; branchPortId=$branchPortId; condition='验收未通过，需要协调修订' }
    )
    Write-FixtureJson $projectFile $stored

    $reopened = Start-Desktop
    [void](Wait-Check {
        $field = Get-TextField $reopened.Window '项目目标'
        $field -and (Normalize-AccessibleText $field.Current.Value) -ceq $goal -and
            !(Get-TextField $reopened.Window '输入')
    } '重开后恢复顶部目标并隐藏单次输入框')
    $outputField = Wait-Check { Get-TextField $reopened.Window '成品输出' } '重开后的成品输出框'
    Confirm-Check (!$outputField.Current.Value) '没有完成运行前不应出现成品。'
    [void](Wait-Check {
        Find-NamedElement $reopened.Window '目标输入' ([System.Windows.Automation.ControlType]::Button)
    } '顶部目标输入端口')
    [void](Wait-Check {
        Find-NamedElement $reopened.Window '完成输出' ([System.Windows.Automation.ControlType]::Button)
    } '顶部完成输出端口')
    Confirm-Check (-not (Find-NamedElement $reopened.Window '需要设置总控')) '重开后应恢复已指定的总控。'
    [void](Wait-Check {
        Find-NamedElement $reopened.Window '已连接的分支口' ([System.Windows.Automation.ControlType]::Button)
    } '重开后恢复主线上的分支口')
    Invoke-Button $reopened.Window '开始协作'
    [void](Wait-Check {
        Find-NamedElement $reopened.Window '请先连接工作流输入和输出。'
    } '既有画布没有自动分配边界连线')
    Confirm-Check (@(Get-RunFiles).Count -eq 0) '未连接输入和输出时不应派发。'
    Invoke-Button $reopened.Window '目标输入'
    Invoke-Button $reopened.Window '验收总控 输入口 2'
    [void](Wait-Check {
        $entry = Read-JsonFile $projectFile
        $entry.workflowConnections.goal.input.nodeId -eq 'codex' -and
            $entry.workflowConnections.goal.input.portId -eq 'workflow-in'
    } '目标输入连到总控的空闲输入口')
    Invoke-Button $reopened.Window '验收总控 输出口'
    Invoke-Button $reopened.Window '完成输出'
    [void](Wait-Check {
        $entry = Read-JsonFile $projectFile
        $entry.workflowConnections.goal.output.nodeId -eq 'codex' -and
            $entry.workflowConnections.goal.output.portId -eq 'out'
    } '总控输出连到工作流完成输出')
    if ($CaptureFolder) {
        [void](Wait-Check { Find-NamedElement $reopened.Window '编辑分工 验收总控' } '真实工作流画布')
        [void](Wait-Check {
            -not (Find-NamedElement $reopened.Window '请先连接工作流输入和输出。')
        } '刚刚完成的连线提示消失')
        try { $reopened.Window.SetFocus() } catch {}
        Confirm-Check (Save-WindowImage $reopened '流程画布-独立程序.png') '未能截取真实工作流画布。'
    }
    Confirm-Check (Close-Desktop $reopened) '恢复项目的独立程序未正常退出。'

    $product = @(
        '交付物：单页首页实施说明'
        ''
        '【信息层级】项目 > 待办 > 当前交接'
        '【主要操作】在首页表格选择项目，右侧查看交接详情。'
        '【验收】键盘切换表格行后，详情跟随当前行更新。'
    ) -join [char]10
    $finalPrompt = @('按已记录的项目目标输出完整成品。', $goal) -join [char]10
    $runId = [Guid]::NewGuid().ToString('N')
    $taskId = [Guid]::NewGuid().ToString('N')
    $when = [DateTime]::UtcNow.ToString('o')
    $session = @{ id='codex'; title='验收总控'; provider='codex' }
    $reviewReply = @{ decision='complete'; output=$product } | ConvertTo-Json -Compress
    $run = [ordered]@{
        id = $runId
        projectId = $stored.id
        projectName = $stored.name
        mode = 'real'
        workflowMode = 'goal'
        protocol = 2
        originId = $session.id
        outputId = $session.id
        origin = $session
        startedAt = $when
        updatedAt = $when
        endedAt = $when
        status = 'completed'
        maxRounds = $stored.maxRounds
        timeoutSeconds = $stored.timeoutSeconds
        activeTaskId = $null
        activeTaskIds = @()
        retryTaskIds = @()
        retryable = $false
        error = $null
        summary = $product
        tasks = @(@{
            id = $taskId
            kind = 'review'
            round = 1
            from = @{ id='operator'; title='协作画布' }
            to = $session
            status = 'replied'
            prompt = $finalPrompt
            reply = $reviewReply
            createdAt = $when
            receivedAt = $when
            repliedAt = $when
        })
        events = @(@{ type='reply'; taskId=$taskId; time=$when; text='完整成品已回传。' })
    }
    $runFolder = Join-Path (Join-Path $testData 'runs') $stored.id
    New-Item -ItemType Directory -Path $runFolder | Out-Null
    Write-FixtureJson (Join-Path $runFolder ($runId + '.json')) $run

    $withOutput = Start-Desktop
    $wired = Read-JsonFile $projectFile
    Confirm-Check (
        $wired.workflowConnections.goal.input.portId -eq 'workflow-in' -and
        $wired.workflowConnections.goal.output.portId -eq 'out'
    ) '重开后应保留两条手动边界连线。'
    $outputField = Wait-Check {
        $field = Get-TextField $withOutput.Window '成品输出'
        if ($field -and (Normalize-AccessibleText $field.Current.Value) -ceq $product) { $field }
    } '成品输出完整匹配归档的真实成品'
    Confirm-Check ($outputField.Current.IsReadOnly) '显示成品时输出框必须只读。'
    Confirm-Check (
        (Normalize-AccessibleText (Get-TextField $withOutput.Window '项目目标').Current.Value) -ceq $goal
    ) '恢复成品时应继续显示项目目标。'
    Confirm-Check (
        (Normalize-AccessibleText (Get-TextField $withOutput.Window '启动引导').Current.Value) -ceq $startupGuidance
    ) '重开后应保存原有的总控启动引导。'
    [void](Wait-Check {
        $button = Find-NamedElement $withOutput.Window '复制成品' ([System.Windows.Automation.ControlType]::Button)
        $button -and $button.Current.IsEnabled
    } '有完整成品时可以复制')
    $lastHandoff = Wait-Check { Find-Handoff $withOutput.Window 1 '总控验收' } '成品的总控验收记录'
    Invoke-AccessibleButton $lastHandoff '真实成品的运行交接记录'
    [void](Wait-Check { Find-VisiblePrompt $withOutput.Window $finalPrompt } '重开后监控界面恢复真实提示词')
    if ($CaptureFolder) {
        try { $withOutput.Window.SetFocus() } catch {}
        Confirm-Check (Save-WindowImage $withOutput '运行监控-独立程序.png') '未能截取成品输出和实际派发提示词。'
    }
    $repeat = @(Get-RunFiles)
    Confirm-Check (
        $repeat.Count -eq 1 -and $repeat[0].id -eq $runId -and $repeat[0].projectId -eq $stored.id -and
        $repeat[0].summary -ceq $product
    ) '重开的运行档案出现缺失、变化或额外运行。'
    $launchItems = @(Get-ChildItem -LiteralPath $launchFolder -Force -Name)
    Confirm-Check (@(Compare-Object $expectedLaunchItems $launchItems).Count -eq 0) '启动目录的包内文件或默认数据子目录出现变化。'

    $evidence = [pscustomobject]@{
        sha256 = (Get-FileHash -LiteralPath $standalone).Hash
        executableBytes = (Get-Item -LiteralPath $standalone).Length
        launchFolderFiles = $launchItems
        dataLayout = if ($ProjectDeliveryLayout) { 'project-delivery' } else { 'beside-executable' }
        archiveSha256 = if ($Archive) { (Get-FileHash -LiteralPath $archivePath).Hash }
        runtime = $runtime
        restrictedPath = $systemPath
        graphicalPlatform = 'Windows UI Automation'
        mode = $stored.mode
        defaultBlankVerified = $true
        demoEntrancesRemovedVerified = $true
        realProjectCreatedViaNativeUi = $true
        projectDeleteConfirmationVerified = $true
        emptyWorkspaceAfterRestartVerified = $true
        projectRenameVerified = $true
        projectFolderButtonVerified = $true
        targetInputPersisted = $true
        targetInputCharactersChecked = $goal.Length
        workflowModesVerified = $true
        workflowPortsVerified = $true
        explicitWorkflowConnectionsVerified = $true
        targetModeValidationVerified = $true
        workflowInputCharactersChecked = $inputText.Length
        startupGuidanceCharactersChecked = $startupGuidance.Length
        reopenedPromptCharactersChecked = $finalPrompt.Length
        completedOutputCharactersChecked = $product.Length
        finishedOutputCopyAvailable = $true
        finishedOutputFixture = 'isolated-persisted-real-run'
        googleDriveEntranceVerified = [bool]$CheckGoogleDrive
        cloudSyncOptInVerified = [bool]$CheckCloudSync
        codexNativePickerVerified = [bool]$CheckCodexPicker
        antigravityNativeSetupVerified = [bool]$CheckAntigravitySetup
        projectAndRunRestored = $true
    }
    Confirm-Check (Close-Desktop $withOutput) '成品验收后独立程序未正常退出。'
} finally {
    $alive = $false
    foreach ($launchInfo in $launches) {
        $launchInfo.Launcher.Refresh()
        if (-not $launchInfo.Launcher.HasExited) {
            if (-not (Close-Desktop $launchInfo)) { $alive = $true }
        }
    }
    if (-not $alive -and -not $KeepFixture -and (Test-Path -LiteralPath $fixture)) {
        $resolved = (Resolve-Path -LiteralPath $fixture).Path
        Confirm-Check (
            (Split-Path -Parent $resolved) -eq $isolated -and
            (Split-Path -Leaf $resolved) -match '^协作画布-desktop-accept-[0-9a-f]{32}$'
        ) '拒绝清理隔离目录之外的文件。'
        Remove-Item -LiteralPath $resolved -Recurse -Force
    } elseif (Test-Path -LiteralPath $fixture) {
        Write-Warning "隔离目录保留 $fixture"
    }
}

$evidence | ConvertTo-Json -Depth 6
