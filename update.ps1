# PaddleOCR-VL WebUI 一键更新（由 update.bat 调用，也可直接 powershell -File update.ps1）
# 只覆盖「程序代码」；解析结果、原件、星标、术语库、设置、翻译缓存、模型权重一律不动。
#   用法：update.bat                检查并更新
#         update.bat -CheckOnly     只检查有没有新版
#         update.bat -DryRun        下载并列出会改动哪些文件，但不写入
#         update.bat -Force         版本号相同也重装一遍
param(
  [switch]$CheckOnly,
  [switch]$DryRun,
  [switch]$Force,
  [switch]$Restart
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}

$Root  = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$Repo  = 'wangzhpei/PaddleOCR-VL-WebUI'

# ---------- 版本源 / 包源（多个，谁通用谁） ----------
$VerUrls = @(
  "https://raw.githubusercontent.com/$Repo/main/VERSION",
  "https://cdn.jsdelivr.net/gh/$Repo@main/VERSION",
  "https://ghproxy.net/https://raw.githubusercontent.com/$Repo/main/VERSION"
)
$ZipUrls = @(
  "https://codeload.github.com/$Repo/zip/refs/heads/main",
  "https://github.com/$Repo/archive/refs/heads/main.zip",
  "https://ghproxy.net/https://github.com/$Repo/archive/refs/heads/main.zip"
)

# ---------- 绝不覆盖的东西（用户数据 / 本地环境） ----------
$KeepDirs = @(
  'webui\results', 'webui\uploads', 'webui\data', 'webui\llama', 'webui\models',
  'models', '.venv', 'venv', '_py311', '.git', 'input', 'output', '_update_backup', 'docs\private'
)
$KeepFiles = @(
  'webui\settings.json', 'webui\terms.json', 'webui\glossary.json', 'webui\online_usage.json',
  'webui\run.log', 'webui\server.log', 'webui\hymt_server.log', 'net.env'
)

function Say($msg, $color = 'Gray') { Write-Host $msg -ForegroundColor $color }
function Ver-Norm($v) {
  if (-not $v) { return @(0, 0, 0) }
  $p = ($v.Trim() -replace '^[vV]', '') -split '[.\-+ ]'
  $o = @(); foreach ($x in $p) { $n = 0; if ([int]::TryParse($x, [ref]$n)) { $o += $n } else { break } }
  while ($o.Count -lt 3) { $o += 0 }
  return $o
}
function Ver-Cmp($a, $b) {   # >0 表示 a 更新
  $x = Ver-Norm $a; $y = Ver-Norm $b
  for ($i = 0; $i -lt 3; $i++) { if ($x[$i] -ne $y[$i]) { return $x[$i] - $y[$i] } }
  return 0
}

# ---------- 1. 本地版本 ----------
$LocalVer = '0.0.0'
$verFile = Join-Path $Root 'VERSION'
if (Test-Path -LiteralPath $verFile) {
  $LocalVer = (Get-Content -LiteralPath $verFile -Raw).Trim()
  if (-not $LocalVer) { $LocalVer = '0.0.0' }
}
Say ""
Say "  PaddleOCR-VL WebUI 更新工具" 'Cyan'
Say "  ----------------------------------------------------"
Say ("  本地目录 : {0}" -f $Root)
Say ("  本地版本 : {0}" -f $LocalVer)

# ---------- 2. 取远端版本 ----------
$RemoteVer = $null; $usedUrl = $null
foreach ($u in $VerUrls) {
  try {
    $r = Invoke-WebRequest -Uri $u -TimeoutSec 12 -UseBasicParsing -Headers @{ 'User-Agent' = 'pocrvl-updater' }
    $t = ($r.Content -as [string]).Trim()
    if ($t -match '^\d+(\.\d+)*') { $RemoteVer = $t -replace '\s.*$', ''; $usedUrl = $u; break }
  } catch { }
}
if (-not $RemoteVer) {
  Say "  远端版本 : 读不到（网络被挡或仓库不可达）" 'Yellow'
  Say "  可以稍后再试，或用代理后重试。原始静态包也能手动下载覆盖。" 'DarkGray'
  exit 2
}
Say ("  远端版本 : {0}   ({1})" -f $RemoteVer, ($usedUrl -replace '^https://', ''))
$cmp = Ver-Cmp $RemoteVer $LocalVer
if ($cmp -le 0 -and -not $Force) {
  Say ""
  if ($cmp -eq 0) { Say "  已是最新版本，无需更新。" 'Green' }
  else { Say "  本地版本比远端还新（可能你改过代码），不自动覆盖；确实想重装加 -Force。" 'Green' }
  Say ""
  exit 0
}
if ($CheckOnly) {
  Say ""
  Say ("  发现新版本 {0} → {1}。运行 update.bat 即可更新。" -f $LocalVer, $RemoteVer) 'Yellow'
  Say ""
  exit 0
}

# ---------- 3. 下载新版源码包 ----------
$tmp = Join-Path $env:TEMP ('pocrvl_upd_' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
$zip = Join-Path $tmp 'new.zip'
Say ""
Say ("  正在下载 {0} ..." -f $RemoteVer) 'Gray'
$ok = $false
foreach ($u in $ZipUrls) {
  try {
    Invoke-WebRequest -Uri $u -OutFile $zip -TimeoutSec 300 -UseBasicParsing -Headers @{ 'User-Agent' = 'pocrvl-updater' }
    if ((Get-Item -LiteralPath $zip).Length -gt 10000) { $ok = $true; break }
  } catch { }
}
if (-not $ok) { Say "  下载失败：三个源都没通。" 'Red'; exit 3 }

# ---------- 4. 解包 ----------
$src = Join-Path $tmp 'x'
New-Item -ItemType Directory -Path $src -Force | Out-Null
try {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::ExtractToDirectory($zip, $src)
} catch {
  Say "  解包失败：$($_.Exception.Message)" 'Red'; exit 4
}
$pkg = Get-ChildItem -LiteralPath $src -Directory | Select-Object -First 1
if (-not $pkg) { Say "  包是空的。" 'Red'; exit 4 }
$pkgRoot = $pkg.FullName

# ---------- 5. 计划：算清哪些文件要写 ----------
$keepDirsAbs  = $KeepDirs  | ForEach-Object { (Join-Path $Root $_).TrimEnd('\') + '\' }
$keepFilesAbs = $KeepFiles | ForEach-Object { Join-Path $Root $_ }
$plan = @()
$files = Get-ChildItem -LiteralPath $pkgRoot -Recurse -File -Force
foreach ($f in $files) {
  $rel = $f.FullName.Substring($pkgRoot.Length).TrimStart('\')
  if ($rel -like '*.bak_*') { continue }
  $abs = Join-Path $Root $rel
  $skip = $false
  foreach ($d in $keepDirsAbs) { if ($abs.StartsWith($d, [StringComparison]::OrdinalIgnoreCase)) { $skip = $true; break } }
  if (-not $skip) { foreach ($k in $keepFilesAbs) { if ($abs -ieq $k) { $skip = $true; break } } }
  if ($skip) { continue }
  $same = $false
  if (Test-Path -LiteralPath $abs) {
    $a = Get-Item -LiteralPath $abs
    if ($a.Length -eq $f.Length) {
      $same = (Get-FileHash -LiteralPath $abs -Algorithm MD5).Hash -eq (Get-FileHash -LiteralPath $f.FullName -Algorithm MD5).Hash
    }
  }
  $plan += [pscustomobject]@{ Rel = $rel; Src = $f.FullName; New = (-not (Test-Path -LiteralPath $abs)); Same = $same }
}
$changed = @($plan | Where-Object { -not $_.Same })
Say ("  包内文件 {0} 个，其中需要写入/覆盖 {1} 个，其余未变。" -f $plan.Count, $changed.Count)

if ($DryRun) {
  Say ""
  Say "  [DryRun] 将要写入的文件：" 'Yellow'
  $changed | Select-Object -First 200 | ForEach-Object { Say ("    {0}{1}" -f ($(if ($_.New) { '[新增] ' } else { '[覆盖] ' })), $_.Rel) 'DarkGray' }
  if ($changed.Count -gt 200) { Say ("    ... 其余 {0} 个" -f ($changed.Count - 200)) 'DarkGray' }
  Say ""
  Say "  [DryRun] 受保护、不会动的：webui\results、webui\uploads、webui\data、webui\llama、settings.json、terms.json、glossary.json、models、.venv" 'Green'
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  exit 0
}

# ---------- 6. 备份 → 写入 → 失败回滚 ----------
$stamp = Get-Date -Format 'yyyyMMdd_HHmmss'
$bakDir = Join-Path $Root ("_update_backup\{0}_{1}" -f $LocalVer, $stamp)
$backed = @()
try {
  foreach ($p in $changed) {
    $abs = Join-Path $Root $p.Rel
    if (Test-Path -LiteralPath $abs) {
      $dst = Join-Path $bakDir $p.Rel
      New-Item -ItemType Directory -Path (Split-Path -Parent $dst) -Force | Out-Null
      Copy-Item -LiteralPath $abs -Destination $dst -Force
      $backed += $p.Rel
    }
  }
} catch { }

$reqBefore = if (Test-Path -LiteralPath (Join-Path $Root 'requirements.txt')) { (Get-FileHash -LiteralPath (Join-Path $Root 'requirements.txt') -Algorithm MD5).Hash } else { '' }
$done = 0
try {
  foreach ($p in $changed) {
    $abs = Join-Path $Root $p.Rel
    New-Item -ItemType Directory -Path (Split-Path -Parent $abs) -Force | Out-Null
    Copy-Item -LiteralPath $p.Src -Destination $abs -Force
    $done++
  }
} catch {
  Say ("  写入失败：{0}，正在回滚 ..." -f $_.Exception.Message) 'Red'
  foreach ($rel in $backed) {
    $b = Join-Path $bakDir $rel
    $t = Join-Path $Root $rel
    if (Test-Path -LiteralPath $b) { Copy-Item -LiteralPath $b -Destination $t -Force }
  }
  Say "  已回滚到更新前的状态。" 'Yellow'
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  exit 5
}
$reqAfter = if (Test-Path -LiteralPath (Join-Path $Root 'requirements.txt')) { (Get-FileHash -LiteralPath (Join-Path $Root 'requirements.txt') -Algorithm MD5).Hash } else { '' }
Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue

Say ""
Say ("  更新完成：{0} → {1}，写入 {2} 个文件。" -f $LocalVer, $RemoteVer, $done) 'Green'
if ($backed.Count) { Say ("  旧文件备份在：{0}" -f $bakDir) 'DarkGray' }
Say "  用户数据未动：解析结果、原件、星标、术语库、设置、翻译缓存、模型权重都保留。" 'Green'

# ---------- 7. requirements 变了就装依赖 ----------
if ($reqBefore -ne $reqAfter -and $reqAfter) {
  $py = Join-Path $Root '.venv\Scripts\python.exe'
  if (Test-Path -LiteralPath $py) {
    Say ""
    Say "  依赖清单有变化，正在装依赖（可能要几分钟）..." 'Yellow'
    & $py -m pip install -r (Join-Path $Root 'requirements.txt') --disable-pip-version-check
    if ($LASTEXITCODE -ne 0) { Say "  依赖安装失败，请手动运行：.venv\Scripts\python.exe -m pip install -r requirements.txt" 'Red' }
  }
}

# ---------- 8. 服务在跑就重启 ----------
$listen = Get-NetTCPConnection -LocalPort 7860 -State Listen -ErrorAction SilentlyContinue
if ($listen) {
  $ans = 'n'
  if ($Restart) { $ans = 'y' }
  else {
    try { if ([Environment]::UserInteractive) { $ans = Read-Host "  检测到 7860 端口有服务在跑，现在重启让它生效？(y/N)" } } catch { $ans = 'n' }
  }
  if ($ans -match '^(y|Y)') {
    foreach ($c in $listen) { try { Stop-Process -Id $c.OwningProcess -Force -ErrorAction Stop } catch { } }
    Start-Sleep -Seconds 2
    Start-Process -FilePath (Join-Path $Root 'webui\run_webui.bat') -WorkingDirectory (Join-Path $Root 'webui') -WindowStyle Hidden
    Say "  已重启，几秒后打开 http://127.0.0.1:7860 即可。" 'Green'
  } else {
    Say "  下次启动 run_webui.bat 即生效。" 'Yellow'
  }
}
Say ""
exit 0
