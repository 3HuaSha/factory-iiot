# 用 USB 直接把已经编译好的 tb1 固件写进板子，不再编译（程序名取自文件夹名）。
# 用法（在这个文件夹里）：
#   .\flash_usb.ps1            自动找板子的串口、自动认 C3 / S3
#   .\flash_usb.ps1 COM65      指定串口
# 也可以直接双击 flash_usb.cmd。
#
# 跟 Arduino IDE 的「上传」写的东西一样：bootloader、分区表、boot_app0、程序，4 个文件分开写。
# 不用 merged.bin，也不擦整片 flash，所以板子里保存的 WiFi / 绑定设置（NVS）不会丢。
# 写完以后跟以前一样可以继续 OTA（分区表还是默认的 4MB with spiffs）。
#
# 板子用的是芯片自带的 USB（USB 编号 303A:1001）：板子每重启一次，Windows 里的串口会先消失再出现，
# 而且每块板子的 COM 号都不一样。所以这个脚本会：
#   1. 等板子的串口出现（最多 20 秒），有多个串口时优先选 ESP32 / CH340 / CP210x 的口；
#   2. 认芯片时不重启板子（让它停在下载模式），接着直接写，不会因为串口重新出现而找不到；
#   3. 失败时等串口回来再试一次。
param([string]$Port)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$name = Split-Path -Leaf $here   # 文件夹名 = 程序名，例如 viva_board_v21_3_tb1_mac
$esp32 = Join-Path $env:LOCALAPPDATA 'Arduino15\packages\esp32'

$esptool = Get-ChildItem (Join-Path $esp32 'tools\esptool_py') -Recurse -Filter esptool.exe -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
if (-not $esptool) { throw "找不到 esptool.exe（应该在 $esp32\tools\esptool_py 里，装了 Arduino ESP32 板子支持就有）" }

$bootApp0 = Get-ChildItem (Join-Path $esp32 'hardware\esp32') -Recurse -Filter boot_app0.bin -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
if (-not $bootApp0) { throw "找不到 boot_app0.bin（应该在 $esp32\hardware\esp32\<版本>\tools\partitions 里）" }

# 板子常见的 USB 串口芯片：303A = ESP32 自带 USB，1A86 = CH340/CH343，10C4 = CP210x，0403 = FTDI
$boardVids = '303A', '1A86', '10C4', '0403'

function Get-SerialPorts {
    Get-CimInstance Win32_PnPEntity -Filter "Name LIKE '%(COM%'" -ErrorAction SilentlyContinue |
        Where-Object { $_.Status -eq 'OK' -and $_.Name -match '\((COM\d+)\)' } |
        ForEach-Object {
            $vid = if ($_.PNPDeviceID -match 'VID_([0-9A-F]{4})') { $Matches[1] } else { '' }
            [pscustomobject]@{
                Port  = ([regex]::Match($_.Name, 'COM\d+')).Value
                Name  = $_.Name
                Board = $boardVids -contains $vid
            }
        }
}

function Wait-Port([string]$wanted, [int]$seconds) {
    $deadline = (Get-Date).AddSeconds($seconds)
    $said = $false
    do {
        $ports = @(Get-SerialPorts)
        if ($wanted) {
            if ($ports | Where-Object { $_.Port -eq $wanted }) { return $wanted }
        } else {
            $boards = @($ports | Where-Object { $_.Board })
            if ($boards.Count -eq 1) { return $boards[0].Port }
            if ($boards.Count -gt 1) {
                throw ("插了多块板子：{0}。请只插一块，或者指定串口，例如 .\flash_usb.ps1 {1}" -f (($boards | ForEach-Object { $_.Name }) -join '，'), $boards[0].Port)
            }
            if ($ports.Count -eq 1) { return $ports[0].Port }
        }
        if (-not $said) { Write-Host '等板子的串口出现...（插好 USB 线就行，最多等 20 秒）'; $said = $true }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $deadline)

    $seen = @(Get-SerialPorts | ForEach-Object { $_.Name })
    $list = if ($seen.Count) { $seen -join '，' } else { '没有' }
    if ($wanted) { throw "等了 $seconds 秒还是没有 $wanted。现在电脑上的串口：$list" }
    throw "没找到板子的串口（现在电脑上的串口：$list）。确认用的是数据线（有些线只能充电），换个 USB 口，或者按住 BOOT 键再插 USB。"
}

function Invoke-Esptool([string[]]$arguments) {
    # esptool 往 stderr 写的提示不算错误，只看退出码。
    $ErrorActionPreference = 'Continue'
    $output = & $esptool @arguments 2>&1 | ForEach-Object { "$_" } |
        Where-Object { $_ -and $_ -ne 'System.Management.Automation.RemoteException' }
    $output | ForEach-Object { Write-Host $_ }
    return [pscustomobject]@{ Ok = ($LASTEXITCODE -eq 0); Text = ($output -join "`n") }
}

function Get-FailureHint([string]$text) {
    if ($text -match 'Access is denied|PermissionError|拒绝访问|busy') {
        return '串口被别的程序占着：先关掉 Arduino IDE 的串口监视器 / WebSerial 之类的窗口再试。'
    }
    if ($text -match 'could not open port|FileNotFoundError|系统找不到') {
        return '串口在写的过程中消失了：多半是线松了或者板子在反复重启。按住 BOOT 键再插 USB，然后重试。'
    }
    return '可以换根线、换个 USB 口，或者按住 BOOT 键再插 USB 后重试。'
}

$Port = Wait-Port $Port 20
Write-Host "串口 $Port，正在识别芯片..."

# 认芯片：--no-stub 只用芯片自带的下载程序，--after no-reset 让板子停在下载模式，串口不会消失。
function Get-ChipId([string]$before) {
    Invoke-Esptool @('--port', $script:Port, '--before', $before, '--after', 'no-reset', '--no-stub', 'chip-id')
}
$manual = $false
$id = Get-ChipId 'default-reset'
if (-not $id.Ok) {
    # 板子正在重启、串口刚出现：等串口回来，用 USB 专用的复位方式再试一次。
    Write-Host '自动进入下载模式没成功，换一种复位方式再试...'
    Start-Sleep -Seconds 2
    $Port = Wait-Port $Port 20
    $id = Get-ChipId 'usb-reset'
}
if (-not $id.Ok -and $id.Text -notmatch 'Access is denied|PermissionError|拒绝访问') {
    # 板子上正在跑的程序挡住了自动复位（No serial data received）。手动进下载模式一定可以。
    Write-Host ''
    Write-Host '这块板子不能自动进入下载模式，请手动进：' -ForegroundColor Yellow
    Write-Host '  有 RESET（或 EN / RST）键：按住 BOOT 不放，按一下 RESET，再松开 BOOT。' -ForegroundColor Yellow
    Write-Host '  没有 RESET 键：拔掉 USB，按住 BOOT 不放插上 USB，再松开 BOOT。' -ForegroundColor Yellow
    [void](Read-Host '弄好以后按回车继续')
    $manual = $true
    $Port = Wait-Port '' 20
    $id = Get-ChipId 'no-reset'
}
if ($id.Text -match 'ESP32-C3') { $chip = 'esp32c3' }
elseif ($id.Text -match 'ESP32-S3') { $chip = 'esp32s3' }
else { throw ('认不出芯片。' + (Get-FailureHint $id.Text)) }

$build = Join-Path $here "build\esp32.esp32.$chip"
$files = @{
    boot = Join-Path $build "$name.ino.bootloader.bin"
    part = Join-Path $build "$name.ino.partitions.bin"
    app  = Join-Path $build "$name.ino.bin"
}
foreach ($f in $files.Values) { if (-not (Test-Path $f)) { throw "缺少文件：$f" } }

$writeArgs = @('write-flash', '-z', '--flash-mode', 'keep', '--flash-freq', 'keep', '--flash-size', 'keep',
    '0x0', $files.boot, '0x8000', $files.part, '0xe000', $bootApp0, '0x10000', $files.app)

Write-Host "芯片 $chip，开始写入（不编译）..."
# 板子已经在下载模式，直接连（--before no-reset），写完再重启。
$result = Invoke-Esptool (@('--chip', $chip, '--port', $Port, '--baud', '921600', '--before', 'no-reset', '--after', 'hard-reset') + $writeArgs)
if (-not $result.Ok -and -not $manual) {
    Write-Host '第一次没写成，等串口回来用普通方式再试一次...'
    Start-Sleep -Seconds 2
    $Port = Wait-Port $Port 20
    $result = Invoke-Esptool (@('--chip', $chip, '--port', $Port, '--baud', '460800', '--before', 'default-reset', '--after', 'hard-reset') + $writeArgs)
}
if (-not $result.Ok) { throw ('写入失败。' + (Get-FailureHint $result.Text)) }
Write-Host "完成：$chip 已写入 $name，板子会自动重启。"
if ($manual) { Write-Host '这块是手动进的下载模式：如果板子没有自己重启，按一下 RESET 或者拔插一下 USB。' }
