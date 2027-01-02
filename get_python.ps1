# Fetch a private CPython 3.11 and unpack it into the given folder.
# Only used when the package does not already contain .\_py311 (see install.bat).
#
#   powershell -ExecutionPolicy Bypass -File get_python.ps1 -TargetDir D:\app\_py311
#
# Notes:
#   * InstallAllUsers=0 + TargetDir inside the app folder: no admin rights needed,
#     nothing is written to the system PATH, no launcher, no file associations.
#   * The whole install can be removed by deleting the folder.

param(
    [Parameter(Mandatory = $true)][string]$TargetDir,
    [string]$Version = '3.11.9'
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$exeName = "python-$Version-amd64.exe"
$tmp = Join-Path $env:TEMP "pocrvl_$exeName"
$sources = @(
    "https://mirrors.huaweicloud.com/python/$Version/$exeName",
    "https://registry.npmmirror.com/-/binary/python/$Version/$exeName",
    "https://www.python.org/ftp/python/$Version/$exeName"
)

function Test-Py($exe) {
    if (-not (Test-Path -LiteralPath $exe)) { return $false }
    try {
        $out = & $exe -c "import sys,struct;print(sys.version_info[:2]==(3,11) and struct.calcsize('P')==8)" 2>$null
        return ($out -eq 'True')
    } catch { return $false }
}

if (Test-Py (Join-Path $TargetDir 'python.exe')) {
    Write-Host "      private Python already present"
    exit 0
}

# 1. download
$got = $false
foreach ($u in $sources) {
    try {
        Write-Host "      downloading from $u"
        Invoke-WebRequest -Uri $u -OutFile $tmp -UseBasicParsing -TimeoutSec 600
        if ((Get-Item -LiteralPath $tmp).Length -gt 10MB) { $got = $true; break }
        Write-Host "      file too small, trying the next mirror"
    } catch {
        Write-Host "      mirror failed: $($_.Exception.Message)"
    }
}
if (-not $got) {
    Write-Host "      [ERROR] every Python mirror failed"
    exit 2
}

# 2. silent install into the app folder
if (-not (Test-Path -LiteralPath $TargetDir)) {
    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
}
$instArgs = @(
    '/quiet',
    'InstallAllUsers=0',
    "TargetDir=$TargetDir",
    'Include_pip=1',
    'Include_test=0',
    'Include_launcher=0',
    'Include_doc=0',
    'Include_tcltk=0',
    'Include_tools=0',
    'AssociateFiles=0',
    'Shortcuts=0',
    'PrependPath=0'
)
Write-Host "      installing into $TargetDir (about 1 minute)"
try {
    $p = Start-Process -FilePath $tmp -ArgumentList $instArgs -Wait -PassThru -ErrorAction Stop
} catch {
    Write-Host "      [ERROR] installer would not start: $($_.Exception.Message)"
    exit 3
}

# 3. verify
$py = Join-Path $TargetDir 'python.exe'
for ($i = 0; $i -lt 30 -and -not (Test-Py $py); $i++) { Start-Sleep -Seconds 2 }
if (-not (Test-Py $py)) {
    Write-Host "      [ERROR] installer finished (code $($p.ExitCode)) but $py is not usable"
    exit 4
}
Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
Write-Host "      ok: $py"
exit 0
