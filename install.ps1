# a2a-hub Windows 一行安装与部署（无需事先 git clone）：
#   1) 仅安装命令行工具：
#      irm https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.ps1 | iex
#   2) 安装并一键启动独立 Hub：
#      $env:AH_HUB="1"; irm https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.ps1 | iex
#   3) 安装并一键挂载当前电脑到已有 Hub（从控制台「接入电脑」复制含一次性接入码的命令）：
#      $env:AH_JOIN="https://<hub-url>"; $env:AH_CODE="<one-time-code>"; irm "https://<hub-url>/install.ps1" | iex
# 布局：%USERPROFILE%\.a2a-hub\ 是配置目录（可用 AH_HOME 改），其下 app\ 是程序本体，
#       bin\ah.cmd 是命令入口（加入当前用户 PATH）。
#       ah.cmd 优先使用 PATH 中版本 >= 24 的 node，不满足时回退到 %USERPROFILE%\.local\node-v24\node.exe。
# Windows 不把无扩展名文件当命令，也不保证能建软链，所以入口是 cmd 包装，
# 用 %~dp0 相对路径指向 app\bin\ah.mjs，用户名含非 ASCII 时也不靠代码页。
# 不在这里写 config.json / workers.json。重跑本脚本 = 更新程序，已有配置不覆盖。
# 跳过 Skill：-SkipSkill / --skip-skill，或事先 $env:AH_SKIP_SKILL=1。
# 本文件不用 param()：irm | iex 会把顶层 param 当成命令，参数因此从 $args 读。
& {
  $ErrorActionPreference = "Stop"
  # git / npm 把进度写到 stderr。PowerShell 7 若把原生 stderr 当成错误，会把成功的克隆判失败。
  if (Test-Path variable:PSNativeCommandUseErrorActionPreference) {
    $PSNativeCommandUseErrorActionPreference = $false
  }

  $skipSkill = $false
  $showHelp = $false
  $bootstrapMode = ""
  $joinUrl = $env:AH_JOIN
  $joinCode = $env:AH_CODE
  Remove-Item Env:AH_CODE -ErrorAction SilentlyContinue
  $deviceId = $env:AH_DEVICE
  $useService = $true
  if ($env:AH_NO_SERVICE -eq "1" -or $env:AH_NO_SERVICE -eq "true") {
    $useService = $false
  }
  if (-not [string]::IsNullOrWhiteSpace($joinUrl)) {
    $bootstrapMode = "join"
  } elseif ($env:AH_HUB -eq "1" -or $env:AH_HUB -eq "true") {
    $bootstrapMode = "hub"
  }
  if ($env:AH_SKIP_SKILL -eq "1" -or $env:AH_SKIP_SKILL -eq "true") {
    $skipSkill = $true
  }
  for ($idx = 0; $idx -lt $args.Length; $idx++) {
    $arg = [string]$args[$idx]
    switch -Regex ($arg) {
      "^(-h|--help|-Help)$" { $showHelp = $true }
      "^(--skip-skill|-SkipSkill)$" { $skipSkill = $true }
      "^(--no-service|-NoService)$" { $useService = $false }
      "^(--hub|-Hub)$" { $bootstrapMode = "hub" }
      "^(--join|-Join)$" {
        if ($idx + 1 -ge $args.Length) { throw "--join 需要 Hub URL 参数" }
        $bootstrapMode = "join"
        $joinUrl = [string]$args[++$idx]
      }
      "^--join=(.+)$" {
        $bootstrapMode = "join"
        $joinUrl = $Matches[1]
      }
      "^(--code|-Code)$" {
        if ($idx + 1 -ge $args.Length) { throw "--code 需要一次性接入码参数" }
        $joinCode = [string]$args[++$idx]
      }
      "^--code=(.+)$" {
        $joinCode = $Matches[1]
      }
      "^(--device|-Device)$" {
        if ($idx + 1 -ge $args.Length) { throw "--device 需要设备 ID 参数" }
        $deviceId = [string]$args[++$idx]
      }
      "^--device=(.+)$" {
        $deviceId = $Matches[1]
      }
    }
  }

  if ($showHelp) {
    Write-Host "用法: install.ps1 [-Hub | -Join <url> -Code <code>] [-Device <id>] [-NoService] [-SkipSkill]"
    Write-Host "      irm https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.ps1 | iex"
    Write-Host "  -Hub, --hub               安装后立即启动独立 SQLite Hub 并注册开机任务（也可用 `$env:AH_HUB='1'）"
    Write-Host "  -Join, --join <url>       安装后立即接入已有 Hub 并注册开机任务（也可用 `$env:AH_JOIN）"
    Write-Host "  -Code, --code <code>      一次性接入码（也可用 `$env:AH_CODE）"
    Write-Host "  -Device, --device <id>    指定设备 ID（也可用 `$env:AH_DEVICE）"
    Write-Host "  -NoService, --no-service  仅配置与前台运行，不注册开机任务（也可用 `$env:AH_NO_SERVICE='1'）"
    Write-Host "  -SkipSkill, --skip-skill  跳过安装 %USERPROFILE%\.agents\skills\ah"
    Write-Host "配置目录：AH_HOME，缺省 %USERPROFILE%\.a2a-hub。"
    return
  }

  if ($env:OS -ne "Windows_NT") {
    throw "install.ps1 用于 Windows。macOS / Linux 请运行 install.sh。"
  }

  function Invoke-Native {
    param([string]$File, [string[]]$ArgumentList)
    # 调用处必须写 -ArgumentList，不能把数组拆开传：否则只有第一个参数进得来。
    & $File @ArgumentList
    if ($LASTEXITCODE -ne 0) {
      throw "$File 失败，退出码 $LASTEXITCODE"
    }
  }

  function Test-PathEntry {
    param([string]$Raw, [string]$Dir)
    if ([string]::IsNullOrWhiteSpace($Raw)) { return $false }
    $norm = $Dir.TrimEnd("\")
    foreach ($part in ($Raw -split ";")) {
      $p = $part.Trim().Trim('"').TrimEnd("\")
      if ($p -and ($p -ieq $norm)) { return $true }
    }
    return $false
  }

  # 只认本仓库。大小写、https/ssh、有无 .git 后缀都算；不打印 origin，地址里可能嵌了凭据。
  function Test-A2aHubOrigin {
    param([string]$Origin)
    if ([string]::IsNullOrWhiteSpace($Origin)) { return $false }
    $raw = $Origin.Trim().TrimEnd("/")
    return $raw -match '^(https?|ssh)://([^@/]+@)?github\.com/backtomyfuture/a2a-hub(\.git)?$|^git@github\.com:backtomyfuture/a2a-hub(\.git)?$'
  }

  # 返回 added / present / manual。当前进程的 PATH 能补就补，让本次窗口立刻能跑 ah。
  function Add-UserPathEntry {
    param([string]$Dir)
    $userRaw = [Environment]::GetEnvironmentVariable("Path", "User")
    if ($null -eq $userRaw) { $userRaw = "" }
    $machineRaw = [Environment]::GetEnvironmentVariable("Path", "Machine")
    if ($null -eq $machineRaw) { $machineRaw = "" }

    if (-not (Test-PathEntry $env:Path $Dir)) {
      if ([string]::IsNullOrWhiteSpace($env:Path)) { $env:Path = $Dir }
      else { $env:Path = $env:Path.TrimEnd(";") + ";" + $Dir }
    }
    if ((Test-PathEntry $userRaw $Dir) -or (Test-PathEntry $machineRaw $Dir)) {
      return "present"
    }

    $updated = $userRaw.Trim().TrimEnd(";")
    if ($updated -eq "") { $updated = $Dir } else { $updated = $updated + ";" + $Dir }
    # 用户 PATH 过长时注册表写入可能被旧工具截断，留给用户自己加。
    if ($updated.Length -gt 2047) {
      Write-Host "用户 PATH 过长，请手动加入：$Dir"
      return "manual"
    }
    [Environment]::SetEnvironmentVariable("Path", $updated, "User")
    return "added"
  }

  function Broadcast-EnvironmentChange {
    try {
      if (-not ("AhWin32.Native" -as [type])) {
        Add-Type -Namespace AhWin32 -Name Native -MemberDefinition @"
[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
"@
      }
      $broadcastResult = [UIntPtr]::Zero
      [AhWin32.Native]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, "Environment", 2, 5000, [ref]$broadcastResult) | Out-Null
    } catch {
      Write-Host "未能通知其它窗口刷新 PATH。新开一个终端后再运行 ah。"
    }
  }

  $profileHome = $env:USERPROFILE
  if ([string]::IsNullOrWhiteSpace($profileHome)) {
    $profileHome = [Environment]::GetFolderPath("UserProfile")
  }
  if ([string]::IsNullOrWhiteSpace($profileHome)) {
    throw "无法确定用户目录（USERPROFILE 为空）"
  }

  function Get-NodeMajor {
    param([string]$ExePath)
    if ([string]::IsNullOrWhiteSpace($ExePath)) { return 0 }
    try {
      $ver = (& $ExePath -p "process.versions.node.split('.')[0]" 2>$null)
      if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace([string]$ver)) { return 0 }
      return [int]([string]$ver).Trim()
    } catch {
      return 0
    }
  }

  function Install-Node24 {
    param([string]$ProfileHome)
    $archStr = ""
    try { $archStr = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() } catch {}
    if ([string]::IsNullOrWhiteSpace($archStr)) {
      $archStr = if (-not [string]::IsNullOrWhiteSpace($env:PROCESSOR_ARCHITEW6432)) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    }
    $nodePlat = switch -Regex ([string]$archStr) {
      "^(Arm64|AArch64)$" { "win-arm64" }
      "^(X64|AMD64|x86_64)$" { "win-x64" }
      default { "" }
    }
    if ([string]::IsNullOrWhiteSpace($nodePlat)) {
      throw "不支持自动安装 Node.js 的架构（$archStr），请手动安装 Node.js >= 24：https://nodejs.org/"
    }

    $nodeDir = Join-Path $ProfileHome ".local\node-v24"
    $localNodeExe = Join-Path $nodeDir "node.exe"
    if ((Test-Path -LiteralPath $localNodeExe) -and ((Get-NodeMajor $localNodeExe) -ge 24)) {
      $pState = Add-UserPathEntry $nodeDir
      if ($pState -eq "added") { Broadcast-EnvironmentChange }
      return $localNodeExe
    }

    Write-Host "未找到 Node.js >= 24，正在安装官方 Node 24 LTS（$nodePlat）到 $nodeDir…"
    try {
      [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    } catch {}

    $indexJson = Invoke-RestMethod -Uri "https://nodejs.org/dist/index.json" -UseBasicParsing
    $zipTag = "$nodePlat-zip"
    $v24Entry = $indexJson | Where-Object {
      ($_.version -match '^v24\.\d+\.\d+$') -and ($null -eq $_.files -or ($_.files -contains $zipTag))
    } | Select-Object -First 1
    if (-not $v24Entry) {
      throw "未能在 https://nodejs.org/dist/index.json 找到适用于 $nodePlat 的 Node 24 LTS，请手动安装：https://nodejs.org/"
    }
    $version = [string]$v24Entry.version
    $zipName = "node-$version-$nodePlat.zip"
    $distBase = "https://nodejs.org/dist/$version"

    $sumsText = [string](Invoke-RestMethod -Uri "$distBase/SHASUMS256.txt" -UseBasicParsing)
    $expectedHash = ""
    foreach ($line in ($sumsText -split "`r?`n")) {
      if ($line -match ("^([0-9a-fA-F]{64})\s+\*?" + [regex]::Escape($zipName) + "$")) {
        $expectedHash = $Matches[1].ToLowerInvariant()
        break
      }
    }
    if ([string]::IsNullOrWhiteSpace($expectedHash)) {
      throw "校验清单 $distBase/SHASUMS256.txt 中未找到 $zipName 的 SHA256 摘要"
    }

    $ntmp = Join-Path ([System.IO.Path]::GetTempPath()) ("ah-node24-" + [Guid]::NewGuid().ToString("n"))
    New-Item -ItemType Directory -Force -Path $ntmp | Out-Null
    try {
      $zipPath = Join-Path $ntmp $zipName
      $extractDir = Join-Path $ntmp "extract"
      Invoke-WebRequest -Uri "$distBase/$zipName" -OutFile $zipPath -UseBasicParsing
      $actualHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
      if ($actualHash -ne $expectedHash) {
        throw "Node.js 安装包 SHA-256 校验失败（预期 $expectedHash，实际 $actualHash），已停止"
      }
      Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force
      $innerDir = Join-Path $extractDir "node-$version-$nodePlat"
      if (-not (Test-Path -LiteralPath (Join-Path $innerDir "node.exe"))) {
        throw "Node.js 解压目录缺少 node.exe：$innerDir"
      }
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $nodeDir) | Out-Null
      if (Test-Path -LiteralPath $nodeDir) {
        Remove-Item -LiteralPath $nodeDir -Recurse -Force
      }
      Move-Item -LiteralPath $innerDir -Destination $nodeDir
    } finally {
      if (Test-Path -LiteralPath $ntmp) {
        Remove-Item -LiteralPath $ntmp -Recurse -Force
      }
    }

    $pState = Add-UserPathEntry $nodeDir
    if ($pState -eq "added") { Broadcast-EnvironmentChange }
    Write-Host "已安装 Node.js $(& $localNodeExe -v) 到 $nodeDir。"
    return $localNodeExe
  }

  $nodeCmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  $nodeExe = if ($nodeCmd) { $nodeCmd.Source } else { "" }
  if ([string]::IsNullOrWhiteSpace($nodeExe) -or ((Get-NodeMajor $nodeExe) -lt 24)) {
    $nodeExe = Install-Node24 -ProfileHome $profileHome
  }
  $nodeMajor = Get-NodeMajor $nodeExe
  if ($nodeMajor -lt 24) {
    throw "Node.js 版本过低，需要 >= 24"
  }

  $repoGit = "https://github.com/backtomyfuture/a2a-hub.git"
  $repoTar = "https://codeload.github.com/backtomyfuture/a2a-hub/tar.gz/refs/heads/main"
  $configHome = $env:AH_HOME
  if ([string]::IsNullOrWhiteSpace($configHome)) {
    $configHome = Join-Path $profileHome ".a2a-hub"
  }
  $app = Join-Path $configHome "app"
  $binDir = Join-Path $configHome "bin"

  function Install-FromTarball {
    param([string]$TargetApp, [string]$TarUrl)
    $tar = Get-Command tar.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $tar) {
      throw "缺少 tar.exe，无法解压源码压缩包。请安装 Git，或使用 Windows 10 及以上自带的 tar.exe。"
    }
    $curl = Get-Command curl.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("ah-install-" + [Guid]::NewGuid().ToString("n"))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    try {
      $tarFile = Join-Path $tmp "src.tar.gz"
      if ($curl) {
        Invoke-Native -File $curl.Source -ArgumentList @("-fsSL", $TarUrl, "-o", $tarFile)
      } else {
        try {
          [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        } catch {}
        Invoke-WebRequest -Uri $TarUrl -OutFile $tarFile -UseBasicParsing
      }
      Invoke-Native -File $tar.Source -ArgumentList @("-xzf", $tarFile, "-C", $tmp)
      $extracted = Join-Path $tmp "a2a-hub-main"
      if (-not (Test-Path -LiteralPath (Join-Path $extracted "bin\ah.mjs"))) {
        throw "压缩包里没有 a2a-hub-main\bin\ah.mjs"
      }
      [System.IO.File]::WriteAllText((Join-Path $extracted ".ah-tarball-install"), "tarball`n", [System.Text.UTF8Encoding]::new($false))
      if (Test-Path -LiteralPath $TargetApp) {
        $oldApp = Join-Path $tmp "old-app"
        Move-Item -LiteralPath $TargetApp -Destination $oldApp
        try {
          Move-Item -LiteralPath $extracted -Destination $TargetApp
        } catch {
          if (-not (Test-Path -LiteralPath $TargetApp) -and (Test-Path -LiteralPath $oldApp)) {
            Move-Item -LiteralPath $oldApp -Destination $TargetApp
          }
          throw
        }
      } else {
        Move-Item -LiteralPath $extracted -Destination $TargetApp
      }
    } finally {
      if (Test-Path -LiteralPath $tmp) {
        Remove-Item -LiteralPath $tmp -Recurse -Force
      }
    }
  }

  New-Item -ItemType Directory -Force -Path $configHome | Out-Null
  $skipFetch = $env:AH_INSTALL_SKIP_FETCH -eq "1"

  if (Test-Path -LiteralPath (Join-Path $app ".git")) {
    $originText = ""
    try { $originText = [string](& git -C $app remote get-url origin) } catch { $originText = "" }
    if (-not (Test-A2aHubOrigin $originText)) {
      throw "检测到 $app 已是 git 检出，但 origin 不是 backtomyfuture/a2a-hub。不会更新它，也不会修改配置或命令入口。请换一个配置目录后再安装（环境变量 AH_HOME）。"
    }
    if ($skipFetch) {
      Write-Host "跳过 git pull（AH_INSTALL_SKIP_FETCH）。"
    } else {
      Write-Host "更新已有安装…"
      Invoke-Native -File "git" -ArgumentList @("-C", $app, "pull", "--ff-only")
    }
  } elseif (Test-Path -LiteralPath $app) {
    # 无 .git 时仅认明确 tarball 安装标记，避免误删手工源码或容器目录。
    $isTarballApp = Test-Path -LiteralPath (Join-Path $app ".ah-tarball-install")
    if ($skipFetch) {
      Write-Host "跳过获取代码（AH_INSTALL_SKIP_FETCH），使用已有目录。"
    } elseif ($isTarballApp) {
      Write-Host "检测到已有压缩包安装，正在拉取最新源码覆盖更新…"
      Install-FromTarball -TargetApp $app -TarUrl $repoTar
    } else {
      throw "$app 已存在但不是 a2a-hub 安装目录，请先移走它再重跑"
    }
  } elseif ($skipFetch) {
    throw "AH_INSTALL_SKIP_FETCH=1 但 $app 不存在，无法跳过获取代码"
  } elseif (Get-Command git -CommandType Application -ErrorAction SilentlyContinue) {
    Invoke-Native -File "git" -ArgumentList @("clone", "--depth", "1", $repoGit, $app)
  } else {
    Write-Host "未找到 git，改用压缩包安装…"
    Install-FromTarball -TargetApp $app -TarUrl $repoTar
  }

  $entryMjs = Join-Path $app "bin\ah.mjs"
  if (-not (Test-Path -LiteralPath $entryMjs)) {
    throw "安装结果里没有 $entryMjs，已停止。未修改配置与命令入口。"
  }

  New-Item -ItemType Directory -Force -Path $binDir | Out-Null
  # 优先使用 PATH 中版本 >= 24 的 node（未来升级系统 Node 26+ 时可自动切换），不满足时回退到脚本安装的 node-v24。
  $shim = "@echo off`r`nnode -e `"process.exit(Number(process.versions.node.split('.')[0])>=24?0:1)`" >nul 2>nul`r`nif not errorlevel 1 goto run_path_node`r`nif exist `"%USERPROFILE%\.local\node-v24\node.exe`" goto run_local_node`r`n:run_path_node`r`nnode `"%~dp0..\app\bin\ah.mjs`" %*`r`nexit /b %ERRORLEVEL%`r`n:run_local_node`r`n`"%USERPROFILE%\.local\node-v24\node.exe`" `"%~dp0..\app\bin\ah.mjs`" %*`r`nexit /b %ERRORLEVEL%`r`n"
  $dest = Join-Path $binDir "ah.cmd"
  [System.IO.File]::WriteAllText($dest, $shim, [System.Text.UTF8Encoding]::new($false))

  $pathState = Add-UserPathEntry $binDir
  if ($pathState -eq "added") {
    Broadcast-EnvironmentChange
  }

  if (-not $skipSkill) {
    # 仅纯安装 CLI 时预装控制端 ah Skill；带 -Hub/-Join 时由随后的 ah setup 按角色与形态安装对应 Skill
    if ([string]::IsNullOrEmpty($bootstrapMode)) {
      $skillDir = Join-Path $profileHome ".agents\skills\ah"
      $skillSrc = Join-Path $app "skills\ah\SKILL.md"
      if (Test-Path -LiteralPath $skillSrc) {
        New-Item -ItemType Directory -Force -Path $skillDir | Out-Null
        Copy-Item -LiteralPath $skillSrc -Destination (Join-Path $skillDir "SKILL.md") -Force
      }
    }
  } else {
    Write-Host "跳过安装 Skill（-SkipSkill）"
  }

  if ($bootstrapMode -eq "hub") {
    $setupArgs = @($entryMjs, "up")
    if (-not [string]::IsNullOrWhiteSpace($deviceId)) { $setupArgs += @("--device", $deviceId) }
    if ($useService) { $setupArgs += "--service" }
    if ($skipSkill) { $setupArgs += "--skip-skill" }
    Invoke-Native -File $nodeExe -ArgumentList $setupArgs
    return
  }
  if ($bootstrapMode -eq "join") {
    if ([string]::IsNullOrWhiteSpace($joinUrl)) { throw "-Join 缺少 Hub URL" }
    $setupArgs = @($entryMjs, "join", $joinUrl)
    if (-not [string]::IsNullOrWhiteSpace($joinCode)) { $setupArgs += @("--code", $joinCode) }
    if (-not [string]::IsNullOrWhiteSpace($deviceId)) { $setupArgs += @("--device", $deviceId) }
    if ($useService) { $setupArgs += "--service" }
    if ($skipSkill) { $setupArgs += "--skip-skill" }
    Invoke-Native -File $nodeExe -ArgumentList $setupArgs
    return
  }

  Write-Host ""
  Write-Host "安装完成（零外部依赖）。接下来只需一条命令："
  Write-Host "  1) 本机启动独立中台 Hub：         ah up --service"
  Write-Host "  2) 接入已有 Hub：                 ah join https://<hub-url> --code <one-time-code> --service"
  Write-Host "  3) 自定义交互配置向导：           ah setup"
  Write-Host "命令入口：$binDir"
  Write-Host "配置目录：$configHome（可用 AH_HOME 指定）。"
  if ($pathState -eq "added") {
    Write-Host "已加入用户 PATH。用 iex 跑的当前窗口可以直接试 ah；单独开的窗口请新开一个终端。"
  } elseif ($pathState -eq "manual") {
    Write-Host "请把上面的目录加入 PATH 后再运行 ah。"
  }
  Write-Host "向导问到开机自启时直接回车即可：会注册当前用户的任务计划程序任务，登录时启动，无需管理员。"
} @args
