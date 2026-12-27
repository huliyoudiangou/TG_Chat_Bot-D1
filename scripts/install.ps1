[CmdletBinding()]
param(
  [string]$InstallDir = "$HOME\TG_Chat_Bot-D1",
  [switch]$FreshSetup,
  [switch]$PrepareOnly
)

$ErrorActionPreference = "Stop"
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

function Get-SystemProxyUrl {
  $envProxy = $env:HTTPS_PROXY
  if (-not $envProxy) { $envProxy = $env:https_proxy }
  if (-not $envProxy) { $envProxy = $env:HTTP_PROXY }
  if (-not $envProxy) { $envProxy = $env:http_proxy }
  if ($envProxy) {
    if ($envProxy -match '://') { return $envProxy }
    return "http://$envProxy"
  }

  if ($env:OS -eq 'Windows_NT') {
    try {
      $p = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction SilentlyContinue
      if ($p -and $p.ProxyEnable -eq 1 -and $p.ProxyServer) {
        $raw = [string]$p.ProxyServer
        $hostPart = $raw
        if ($raw.Contains('=')) {
          $parts = $raw.Split(';')
          $chosen = $null
          foreach ($x in $parts) { if ($x.Trim() -like 'https=*') { $chosen = $x.Trim(); break } }
          if (-not $chosen) { foreach ($x in $parts) { if ($x.Trim() -like 'http=*') { $chosen = $x.Trim(); break } } }
          if (-not $chosen) { $chosen = $parts[0].Trim() }
          $hostPart = ($chosen.Split('='))[1].Trim()
        }
        if ($hostPart -notmatch '://') { return "http://$hostPart" }
        return $hostPart
      }
    } catch {}
  }
  return ""
}

Write-Host ""
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "  TG Chat Bot D1 · 一键安装 / 更新引导" -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan

# 0. 检查 Node.js
$nodeVer = $null
try { $nodeVer = (& node -v) } catch { $nodeVer = $null }
if (-not $nodeVer) {
  Write-Host "未检测到 Node.js。请先安装 Node.js 22 LTS：https://nodejs.org/zh-cn/download" -ForegroundColor Yellow
  Write-Host "安装完成后重新打开 PowerShell，再运行一次本脚本即可。" -ForegroundColor Yellow
  exit 1
}
$major = 0
try { $major = [int](($nodeVer.Trim().TrimStart('v')).Split('.')[0]) } catch {}
if ($major -lt 20) {
  Write-Host "当前 Node.js 版本为 $nodeVer，需要 >= 20（推荐 22 LTS）：https://nodejs.org/zh-cn/download" -ForegroundColor Yellow
  exit 1
}
Write-Host "Node.js 版本：$nodeVer"

$proxy = Get-SystemProxyUrl
if ($proxy) { Write-Host "检测到系统代理：$proxy（下载与部署时会自动使用）" } else { Write-Host "未检测到系统代理，使用直连模式。" }

# 1. 下载代码 ZIP（多源回退，绝不使用 raw.githubusercontent.com）
$work = Join-Path $env:TEMP ("tg-bot-setup-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $work | Out-Null
$zip = Join-Path $work "src.zip"
$urls = @(
  'https://api.github.com/repos/huliyoudiangou/TG_Chat_Bot-D1/zipball/main',
  'https://github.com/huliyoudiangou/TG_Chat_Bot-D1/archive/refs/heads/main.zip',
  'https://codeload.github.com/huliyoudiangou/TG_Chat_Bot-D1/zip/refs/heads/main'
)

$downloaded = $false
foreach ($u in $urls) {
  Write-Host "正在下载最新代码包..." -ForegroundColor Gray
  $curlArgs = @('-L', '--fail', '-sS', '--max-time', '120', '-H', 'User-Agent: tg-bot-installer')
  if ($proxy) { $curlArgs += @('-x', $proxy) }
  $curlArgs += @('-o', $zip, $u)
  & curl.exe @curlArgs
  if ($LASTEXITCODE -eq 0 -and (Test-Path $zip) -and ((Get-Item $zip).Length -gt 20000)) {
    $downloaded = $true
    break
  }
}
if (-not $downloaded) {
  Remove-Item -Path $work -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "代码包下载失败。请检查代理或网络后重试。" -ForegroundColor Red
  exit 1
}

# 2. 解压并同步到持久目录（保留本地真实 wrangler.json 与 .dev.vars）
$extract = Join-Path $work "ext"
Expand-Archive -Path $zip -DestinationPath $extract -Force
$root = Get-ChildItem -Path $extract -Directory | Select-Object -First 1
if (-not $root) {
  Remove-Item -Path $work -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "解压失败，未找到项目目录。" -ForegroundColor Red
  exit 1
}

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
foreach ($d in @('src', 'scripts', 'migrations', 'test', '.github')) {
  $srcD = Join-Path $root.FullName $d
  if (Test-Path $srcD) {
    $dstD = Join-Path $InstallDir $d
    New-Item -ItemType Directory -Force -Path $dstD | Out-Null
    Copy-Item -Path (Join-Path $srcD '*') -Destination $dstD -Recurse -Force
  }
}
foreach ($f in @('package.json', 'package-lock.json', 'README.md', 'UPGRADE.md', 'LICENSE', '.gitignore', '.dev.vars.example', 'TG_Chat_Bot-D1.js')) {
  $srcF = Join-Path $root.FullName $f
  if (Test-Path $srcF) { Copy-Item -Path $srcF -Destination (Join-Path $InstallDir $f) -Force }
}

$localWrangler = Join-Path $InstallDir 'wrangler.json'
$keepLocalWrangler = $false
if ((Test-Path $localWrangler) -and (-not $FreshSetup)) {
  try {
    $wj = Get-Content $localWrangler -Raw -Encoding UTF8 | ConvertFrom-Json
    $did = [string]$wj.d1_databases[0].database_id
    if ($did -and (-not $did.StartsWith('<'))) { $keepLocalWrangler = $true }
  } catch {}
}
if (-not $keepLocalWrangler) {
  Copy-Item -Path (Join-Path $root.FullName 'wrangler.json') -Destination $localWrangler -Force
}
Write-Host "项目目录：$InstallDir" -ForegroundColor Gray

if ($PrepareOnly) {
  Remove-Item -Path $work -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "已完成代码准备（PrepareOnly，未执行部署）。" -ForegroundColor Green
  exit 0
}

# 3. 安装依赖并执行部署 / 快速更新
Push-Location $InstallDir
try {
  Write-Host "正在安装依赖..." -ForegroundColor Gray
  npm install --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) {
    throw "npm install 失败（退出码 $LASTEXITCODE），请检查网络或 npm 镜像配置。"
  }

  $varsFile = Join-Path $InstallDir ".dev.vars"
  $canQuick = (-not $FreshSetup) -and $keepLocalWrangler -and (Test-Path $varsFile)
  if ($canQuick) {
    node scripts/setup-local.mjs --update
  } else {
    node scripts/setup-local.mjs
  }
  if ($LASTEXITCODE -ne 0) {
    throw "部署脚本返回非零退出码 $LASTEXITCODE（可重新运行本脚本继续，不会重复建库）。"
  }
} finally {
  Pop-Location
  Remove-Item -Path $work -Recurse -Force -ErrorAction SilentlyContinue
}
