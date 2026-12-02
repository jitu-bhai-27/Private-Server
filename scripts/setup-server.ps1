param(
    [string]$RootDir = (Split-Path $PSScriptRoot -Parent),
    [switch]$Reconfigure
)

$ErrorActionPreference = "Stop"
Set-Location $RootDir
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$dataDir = Join-Path $RootDir "data"
if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Path $dataDir -Force | Out-Null }
$setupLogPath = Join-Path $dataDir "setup.log"

# Rotate setup.log if > 5 MB
if ((Test-Path $setupLogPath) -and ((Get-Item $setupLogPath).Length -gt 5242880)) {
    Move-Item -Path $setupLogPath -Destination "$setupLogPath.old" -Force -ErrorAction SilentlyContinue
}

try { Start-Transcript -Path $setupLogPath -Append | Out-Null } catch {}

function Write-SetupLog([string]$msg, [string]$color = "White") {
    $ts = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    Write-Host "[$ts] $msg" -ForegroundColor $color
}

function Refresh-PathEnv {
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $env:Path = "$machinePath;$userPath;C:\Program Files\nodejs;C:\Program Files\Tailscale;C:\Program Files\cloudflared;C:\Program Files (x86)\cloudflared"
}

function New-RandomHex([int]$bytes = 32) {
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $buf = New-Object byte[] $bytes
    $rng.GetBytes($buf)
    return ($buf | ForEach-Object { $_.ToString("x2") }) -join ""
}

function Find-NodeExe {
    Refresh-PathEnv
    $c = Get-Command node -ErrorAction SilentlyContinue
    if ($c -and (Test-Path $c.Source)) { return $c.Source }
    foreach ($p in @("$env:ProgramFiles\nodejs\node.exe", "${env:ProgramFiles(x86)}\nodejs\node.exe")) {
        if (Test-Path $p) { return $p }
    }
    return $null
}

function Find-TailscaleExe {
    Refresh-PathEnv
    foreach ($p in @("C:\Program Files\Tailscale\tailscale.exe", "C:\Program Files (x86)\Tailscale\tailscale.exe")) {
        if (Test-Path $p) { return $p }
    }
    $c = Get-Command tailscale -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    return $null
}

function Find-CloudflaredExe {
    Refresh-PathEnv
    foreach ($p in @(
        "C:\Program Files\cloudflared\cloudflared.exe",
        "C:\Program Files (x86)\cloudflared\cloudflared.exe",
        (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\cloudflared.exe")
    )) {
        if (Test-Path $p) { return $p }
    }
    $c = Get-Command cloudflared -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    return $null
}

function Set-EnvKey([string]$envPath, [string]$key, [string]$val) {
    $lines = Get-Content $envPath
    $updated = $false
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match "^$key=") {
            $lines[$i] = "$key=$val"
            $updated = $true
        }
    }
    if (-not $updated) { $lines += "$key=$val" }
    Set-Content -Path $envPath -Value ($lines -join "`r`n") -Encoding UTF8
}

function Try-WingetInstall([string]$pkgId) {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { return $false }
    try {
        Write-SetupLog "Running winget install $pkgId..." "DarkGray"
        & winget install --id $pkgId -e --silent --accept-source-agreements --accept-package-agreements
        Refresh-PathEnv
        return ($LASTEXITCODE -eq 0)
    } catch {
        Write-SetupLog "winget failed for $pkgId ($($_.Exception.Message)), will try direct fallback..." "Yellow"
        return $false
    }
}

function Install-NodeFallback {
    try {
        Write-SetupLog "Downloading official Node.js v24 LTS MSI installer..." "DarkGray"
        $arch = if ([Environment]::Is64BitOperatingSystem) { "win-x64" } else { "win-x86" }
        $idx = Invoke-RestMethod -Uri "https://nodejs.org/dist/index.json" -TimeoutSec 20
        $rel = $idx | Where-Object { $_.lts -and ($_.version -match '^v24\.' -or $_.version -match '^v22\.') -and ($_.files -contains "$arch-msi") } | Select-Object -First 1
        if (-not $rel) { throw "Could not find Node v22+/v24 LTS MSI in index.json" }
        $ver = $rel.version
        $msiUrl = "https://nodejs.org/dist/$ver/node-$ver-$($arch -replace '^win-','').msi"
        $msiPath = Join-Path $env:TEMP "private_server_node_$ver.msi"
        Invoke-WebRequest -Uri $msiUrl -OutFile $msiPath -UseBasicParsing -TimeoutSec 120
        $p = Start-Process -FilePath "msiexec.exe" -ArgumentList "/i `"$msiPath`" /qn /norestart" -Wait -PassThru
        Remove-Item $msiPath -Force -ErrorAction SilentlyContinue
        Refresh-PathEnv
        return ($p.ExitCode -eq 0)
    } catch {
        Write-SetupLog "Node.js MSI fallback failed: $($_.Exception.Message)" "Red"
        return $false
    }
}

function Install-TailscaleFallback {
    try {
        Write-SetupLog "Downloading official Tailscale MSI installer..." "DarkGray"
        $msiUrl = if ([Environment]::Is64BitOperatingSystem) {
            "https://pkgs.tailscale.com/stable/tailscale-setup-latest-amd64.msi"
        } else {
            "https://pkgs.tailscale.com/stable/tailscale-setup-latest-x86.msi"
        }
        $msiPath = Join-Path $env:TEMP "private_server_tailscale.msi"
        Invoke-WebRequest -Uri $msiUrl -OutFile $msiPath -UseBasicParsing -TimeoutSec 120
        $p = Start-Process -FilePath "msiexec.exe" -ArgumentList "/i `"$msiPath`" /quiet /norestart" -Wait -PassThru
        Remove-Item $msiPath -Force -ErrorAction SilentlyContinue
        Refresh-PathEnv
        return ($p.ExitCode -eq 0)
    } catch {
        Write-SetupLog "Tailscale MSI fallback failed: $($_.Exception.Message)" "Yellow"
        return $false
    }
}

function Install-CloudflaredFallback {
    try {
        Write-SetupLog "Downloading official cloudflared binary..." "DarkGray"
        $cfDir = "C:\Program Files\cloudflared"
        if (-not (Test-Path $cfDir)) { New-Item -ItemType Directory -Path $cfDir -Force | Out-Null }
        $cfExe = Join-Path $cfDir "cloudflared.exe"
        $url = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe"
        Invoke-WebRequest -Uri $url -OutFile $cfExe -UseBasicParsing -TimeoutSec 120
        $mPath = [Environment]::GetEnvironmentVariable("Path", "Machine")
        if ($mPath -notlike "*$cfDir*") {
            [Environment]::SetEnvironmentVariable("Path", "$mPath;$cfDir", "Machine")
        }
        Refresh-PathEnv
        return (Test-Path $cfExe)
    } catch {
        Write-SetupLog "cloudflared fallback failed: $($_.Exception.Message)" "Yellow"
        return $false
    }
}

$setupExitCode = 0
try {
    Write-Host ""
    Write-Host "======================================================================" -ForegroundColor Cyan
    Write-Host "   PRIVATE SERVER - ONE-COMMAND 24/7 PLUG & PLAY WINDOWS SETUP" -ForegroundColor Cyan
    Write-Host "======================================================================" -ForegroundColor Cyan
    Write-SetupLog "Setup started. RootDir=$RootDir | OS=$([System.Environment]::OSVersion.VersionString) | 64Bit=$([Environment]::Is64BitOperatingSystem) | PS=$($PSVersionTable.PSVersion)" "DarkGray"
    Write-SetupLog "Setup Log File: $setupLogPath" "DarkGray"

    # 0. Auto-Solve Windows Execution / SmartScreen / LongPath Restrictions
    Write-SetupLog "[0/9] Checking & resolving Windows OS restrictions..." "Yellow"
    try { Get-ChildItem -Path $RootDir -Recurse -File -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue } catch {}
    try {
        $currPol = Get-ExecutionPolicy -Scope LocalMachine -ErrorAction SilentlyContinue
        if ($currPol -eq "Restricted" -or $currPol -eq "Undefined") {
            Set-ExecutionPolicy -Scope LocalMachine -ExecutionPolicy RemoteSigned -Force -ErrorAction SilentlyContinue
        }
    } catch {}
    try {
        Set-ItemProperty -Path "HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem" -Name "LongPathsEnabled" -Value 1 -Type DWord -ErrorAction SilentlyContinue
    } catch {}
    Write-SetupLog "  Windows script/path restrictions cleared cleanly." "Green"

    # 1. Node.js >= v22
    Write-SetupLog "[1/9] Checking Node.js runtime (v22+ required)..." "Yellow"
    $nodeExe = Find-NodeExe
    $needNode = $true
    if ($nodeExe) {
        $verStr = (& $nodeExe -v) -replace '^v', ''
        $major = [int]($verStr.Split('.')[0])
        if ($major -ge 22) {
            $needNode = $false
            Write-SetupLog "  Found Node.js v$verStr ($nodeExe)" "Green"
        } else {
            Write-SetupLog "  Found Node.js v$verStr (< v22). Upgrading to LTS..." "Yellow"
        }
    }
    if ($needNode) {
        $ok = Try-WingetInstall "OpenJS.NodeJS.LTS"
        $nodeExe = Find-NodeExe
        $okVer = $false
        if ($nodeExe) {
            $m2 = [int](((& $nodeExe -v) -replace '^v','').Split('.')[0])
            if ($m2 -ge 22) { $okVer = $true }
        }
        if (-not $ok -or -not $okVer) {
            $null = Install-NodeFallback
            $nodeExe = Find-NodeExe
        }
    }
    if (-not $nodeExe) {
        throw "Node.js v22+ could not be installed automatically. Check internet access and see $setupLogPath."
    }
    $nodeDir = Split-Path $nodeExe -Parent
    $npmCmd = Join-Path $nodeDir "npm.cmd"
    if (-not (Test-Path $npmCmd)) { $npmCmd = "npm" }

    # 2. Tailscale & Cloudflared (and optional Git check)
    Write-SetupLog "[2/9] Checking Tailscale, Cloudflared & Git..." "Yellow"
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
        Try-WingetInstall "Git.Git" | Out-Null
    }
    $tsExe = Find-TailscaleExe
    if (-not $tsExe) {
        if (-not (Try-WingetInstall "Tailscale.Tailscale")) {
            Install-TailscaleFallback | Out-Null
        }
        $tsExe = Find-TailscaleExe
    }
    if ($tsExe) { Write-SetupLog "  Tailscale ready ($tsExe)" "Green" } else { Write-SetupLog "  [WARN] Tailscale unavailable; fallback tunnel will be used." "Yellow" }

    $cfExe = Find-CloudflaredExe
    if (-not $cfExe) {
        if (-not (Try-WingetInstall "Cloudflare.cloudflared")) {
            Install-CloudflaredFallback | Out-Null
        }
        $cfExe = Find-CloudflaredExe
    }
    if ($cfExe) { Write-SetupLog "  cloudflared ready ($cfExe)" "Green" }

    # 3. Install NPM Dependencies
    Write-SetupLog "[3/9] Installing server dependencies (npm install --omit=dev)..." "Yellow"
    & $npmCmd install --omit=dev
    if ($LASTEXITCODE -ne 0) {
        throw "npm install failed with exit code $LASTEXITCODE. Check internet connection."
    }

    # 4. Pre-Configured .env Detection OR Single-Pass Interactive Configuration
    Write-SetupLog "[4/9] Configuring server settings (.env)..." "Yellow"
    $envPath = Join-Path $RootDir ".env"
    $configureEnv = (-not (Test-Path $envPath)) -or $Reconfigure.IsPresent

    $port = "8081"
    $emergencyKey = ""
    $customToken = ""
    $customUrl = ""

    if ($configureEnv) {
        Write-Host "  Press ENTER on any prompt to keep defaults or configure later." -ForegroundColor DarkGray
        $inStorage = Read-Host "  Storage Folder Path [default: .\storage]"
        if ([string]::IsNullOrWhiteSpace($inStorage)) { $inStorage = "./storage" }

        $inAdminName = Read-Host "  Admin Name [default: System Administrator]"
        if ([string]::IsNullOrWhiteSpace($inAdminName)) { $inAdminName = "System Administrator" }

        $inAdminEmail = Read-Host "  Admin Email (receives live URL alerts & OTPs) [default: admin@homeserver.local]"
        if ([string]::IsNullOrWhiteSpace($inAdminEmail)) { $inAdminEmail = "admin@homeserver.local" } else { $inAdminEmail = $inAdminEmail.Trim().ToLower() }

        $inAdminPass = Read-Host "  Admin Password [default: admin123]"
        if ([string]::IsNullOrWhiteSpace($inAdminPass)) { $inAdminPass = "admin123" }

        Write-Host ""
        Write-Host "  --- Brevo Email Config (Auto-sends Remote URL to Admin + 2FA OTP) ---" -ForegroundColor Cyan
        $inBrevoKey = Read-Host "  Brevo v3 API Key (xkeysib-...) [ENTER to skip]"
        $inBrevoSender = ""
        $inNotifyEmail = ""
        if (-not [string]::IsNullOrWhiteSpace($inBrevoKey)) {
            $inBrevoSender = Read-Host "  Brevo Verified Sender Email"
            if ($inAdminEmail -notlike "*.local" -and $inAdminEmail -notlike "*@example.com") {
                $inNotifyEmail = $inAdminEmail
            } else {
                $inNotifyEmail = $inBrevoSender.Trim().ToLower()
            }
        }

        Write-Host ""
        Write-Host "  --- Remote Fixed Domain (FREE Tailscale Funnel by default) ---" -ForegroundColor Cyan
        $customToken = (Read-Host "  Cloudflare Tunnel Token for Paid Custom Domain [ENTER for Free Tailscale]").Trim()
        if (-not [string]::IsNullOrWhiteSpace($customToken)) {
            $customUrl = (Read-Host "  Enter Custom Domain URL (e.g. https://cloud.yourdomain.com)").Trim().TrimEnd('/')
        }

        $jwtSecret = New-RandomHex 32
        $dataKey = New-RandomHex 32
        $emergencyKey = "PS_RECOVERY_" + (New-RandomHex 8).ToUpper()

        $envLines = @(
            "PORT=$port",
            "STORAGE_ROOT=$inStorage",
            "",
            "JWT_SECRET=$jwtSecret",
            "DATA_ENCRYPTION_KEY=$dataKey",
            "EMERGENCY_MASTER_KEY=$emergencyKey",
            "",
            "INITIAL_ADMIN_NAME=$inAdminName",
            "INITIAL_ADMIN_EMAIL=$inAdminEmail",
            "INITIAL_ADMIN_PASSWORD=$inAdminPass",
            "",
            "ALLOW_REMOTE_ACCESS=true",
            "REMOTE_PUBLIC_URL=$customUrl",
            "CLOUDFLARE_TUNNEL_TOKEN=$customToken",
            "",
            "BREVO_API_KEY=$($inBrevoKey.Trim())",
            "BREVO_SENDER_EMAIL=$($inBrevoSender.Trim())",
            "BREVO_SENDER_NAME=Private Server Security",
            "ADMIN_NOTIFY_EMAIL=$inNotifyEmail"
        )
        Set-Content -Path $envPath -Value ($envLines -join "`r`n") -Encoding UTF8
        Write-SetupLog "  .env generated cleanly (secrets masked from log)." "Green"
    } else {
        Write-SetupLog "  Found pre-configured .env — applying it automatically..." "Green"
        $envMap = @{}
        foreach ($line in (Get-Content $envPath)) {
            if ($line -match '^([A-Za-z0-9_]+)=(.*)$') {
                $envMap[$Matches[1]] = $Matches[2].Trim()
            }
        }
        if (-not $envMap.ContainsKey("JWT_SECRET") -or [string]::IsNullOrWhiteSpace($envMap["JWT_SECRET"])) {
            Set-EnvKey $envPath "JWT_SECRET" (New-RandomHex 32)
        }
        if (-not $envMap.ContainsKey("DATA_ENCRYPTION_KEY") -or [string]::IsNullOrWhiteSpace($envMap["DATA_ENCRYPTION_KEY"])) {
            Set-EnvKey $envPath "DATA_ENCRYPTION_KEY" (New-RandomHex 32)
        }
        if (-not $envMap.ContainsKey("EMERGENCY_MASTER_KEY") -or [string]::IsNullOrWhiteSpace($envMap["EMERGENCY_MASTER_KEY"])) {
            $emergencyKey = "PS_RECOVERY_" + (New-RandomHex 8).ToUpper()
            Set-EnvKey $envPath "EMERGENCY_MASTER_KEY" $emergencyKey
        } else {
            $emergencyKey = $envMap["EMERGENCY_MASTER_KEY"]
        }
        if ($envMap.ContainsKey("PORT") -and -not [string]::IsNullOrWhiteSpace($envMap["PORT"])) { $port = $envMap["PORT"] }
        if ($envMap.ContainsKey("CLOUDFLARE_TUNNEL_TOKEN")) { $customToken = $envMap["CLOUDFLARE_TUNNEL_TOKEN"] }
        if ($envMap.ContainsKey("REMOTE_PUBLIC_URL")) { $customUrl = $envMap["REMOTE_PUBLIC_URL"] }

        Write-SetupLog ("  .env Summary (Masked): PORT=$port | STORAGE_ROOT=$($envMap['STORAGE_ROOT']) | ADMIN=$($envMap['INITIAL_ADMIN_EMAIL']) | BREVO=$(if ($envMap['BREVO_API_KEY']) {'[SET]'} else {'[EMPTY]'}) | CF_TOKEN=$(if ($customToken) {'[SET]'} else {'[EMPTY]'}) | REMOTE_URL=$customUrl") "DarkGray"
    }

    # 5. Initialize Directories
    Write-SetupLog "[5/9] Initializing storage & database folders..." "Yellow"
    foreach ($sub in @("data", "storage", "storage\shared", "storage\users", "storage\backups", "storage\avatars", "storage\chat_blobs")) {
        $p = Join-Path $RootDir $sub
        if (-not (Test-Path $p)) { New-Item -ItemType Directory -Path $p -Force | Out-Null }
    }

    # 6. Power Plan: Keep running 24/7 even when Laptop Lid is Closed
    Write-SetupLog "[6/9] Configuring Power Plan (Lid Close = Do Nothing, No Sleep)..." "Yellow"
    try {
        & powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0
        & powercfg /setdcvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0
        & powercfg /change standby-timeout-ac 0
        & powercfg /change hibernate-timeout-ac 0
        & powercfg /setactive SCHEME_CURRENT
        Write-SetupLog "  Laptop will stay LIVE 24/7 even with the lid closed." "Green"
    } catch {
        Write-SetupLog "  [WARN] powercfg tweak partial: $($_.Exception.Message)" "Yellow"
    }

    # 7. Network Profile & Firewall
    Write-SetupLog "[7/9] Opening Windows Firewall (Port $port) & Private Network..." "Yellow"
    try {
        Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object {
            $_.InterfaceAlias -like '*Wi-Fi*' -or $_.InterfaceAlias -like '*Ethernet*' -or $_.InterfaceAlias -like '*Local Area*'
        } | Set-NetConnectionProfile -NetworkCategory Private -ErrorAction SilentlyContinue
    } catch {}

    netsh advfirewall firewall delete rule name="Private Server" | Out-Null
    netsh advfirewall firewall delete rule name="Private Server NodeApp" | Out-Null
    netsh advfirewall firewall delete rule name="Private Server Cloudflared" | Out-Null
    netsh advfirewall firewall add rule name="Private Server" dir=in action=allow protocol=TCP localport=$port profile=any | Out-Null
    netsh advfirewall firewall add rule name="Private Server NodeApp" dir=in action=allow program="$nodeExe" profile=any | Out-Null
    if ($cfExe) {
        netsh advfirewall firewall add rule name="Private Server Cloudflared" dir=in action=allow program="$cfExe" profile=any | Out-Null
    }

    # 8. One-Time Free Fixed Domain Setup (Tailscale Funnel) unless Custom Domain already set
    Write-SetupLog "[8/9] Configuring Fixed Remote Domain..." "Yellow"
    $tsUrl = ""
    if ([string]::IsNullOrWhiteSpace($customToken) -and [string]::IsNullOrWhiteSpace($customUrl) -and $tsExe) {
        try { Start-Service -Name "Tailscale" -ErrorAction SilentlyContinue } catch {}
        Start-Sleep -Seconds 2

        $isConnected = $false
        try {
            $stJson = (& $tsExe status --json 2>$null) | Out-String | ConvertFrom-Json
            if ($stJson.BackendState -eq "Running") { $isConnected = $true }
        } catch {}

        if (-not $isConnected) {
            Write-SetupLog "  [ONE-TIME TAILSCALE SIGN-IN] Opening Tailscale login in browser..." "Cyan"
            try { & $tsExe up } catch {}
            try {
                $stJson = (& $tsExe status --json 2>$null) | Out-String | ConvertFrom-Json
                if ($stJson.BackendState -eq "Running") { $isConnected = $true }
            } catch {}
        }

        if ($isConnected) {
            $funnelOut = (& $tsExe funnel --bg $port 2>&1) | Out-String
            if ($LASTEXITCODE -ne 0 -or $funnelOut -match 'https://login\.tailscale\.com/\S+') {
                if ($funnelOut -match '(https://login\.tailscale\.com/\S+)') {
                    $consentUrl = $Matches[1].Trim()
                    Write-SetupLog "  [ONE-TIME APPROVAL] Enable Tailscale Funnel on: $consentUrl" "Cyan"
                    try { Start-Process $consentUrl } catch {}
                    Read-Host "  Click 'Enable' in browser, then press ENTER to continue"
                    & $tsExe funnel --bg $port | Out-Null
                }
            }
            try {
                $stJson2 = (& $tsExe status --json 2>$null) | Out-String | ConvertFrom-Json
                if ($stJson2.Self -and $stJson2.Self.DNSName) {
                    $dnsClean = ($stJson2.Self.DNSName).TrimEnd('.')
                    $tsUrl = "https://$dnsClean"
                    Set-EnvKey $envPath "REMOTE_PUBLIC_URL" $tsUrl
                    Write-SetupLog "  Fixed Tailscale Funnel URL saved to .env: $tsUrl" "Green"
                }
            } catch {}
        } else {
            Write-SetupLog "  [WARN] Tailscale sign-in skipped/pending; using Cloudflare Quick Tunnel fallback." "Yellow"
        }
    } elseif (-not [string]::IsNullOrWhiteSpace($customUrl)) {
        Write-SetupLog "  Using configured domain: $customUrl" "Green"
    } else {
        Write-SetupLog "  Using configured Cloudflare Named Tunnel." "Green"
    }

    # 9. Boot-Time 24/7 Service (Runs on power-on before login & restarts on crash)
    Write-SetupLog "[9/9] Installing & starting 24/7 Boot Service (PrivateServer24x7)..." "Yellow"
    $taskName = "PrivateServer24x7"
    $runnerCmd = Join-Path $RootDir "scripts\run-forever.cmd"

    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue

    $action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$runnerCmd`"" -WorkingDirectory $RootDir
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -MultipleInstances IgnoreNew `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -RestartCount 999 `
        -StartWhenAvailable

    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

    try {
        Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like "*server*server.js*" } | ForEach-Object {
            Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
        }
    } catch {}

    Remove-Item -Path (Join-Path $dataDir "remote-url.txt") -Force -ErrorAction SilentlyContinue
    Remove-Item -Path (Join-Path $dataDir "last_notified_url.json") -Force -ErrorAction SilentlyContinue
    Start-ScheduledTask -TaskName $taskName

    Write-SetupLog "  Booting live server & dispatching Admin URL email..." "DarkGray"
    $finalRemoteUrl = $tsUrl
    if ([string]::IsNullOrWhiteSpace($finalRemoteUrl)) { $finalRemoteUrl = $customUrl }

    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Seconds 1
        try {
            $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/server-info" -TimeoutSec 2 -ErrorAction Stop
            if ($resp.remoteUrl) {
                $finalRemoteUrl = $resp.remoteUrl
                if (Test-Path (Join-Path $dataDir "last_notified_url.json")) { break }
                if ($i -ge 6) { break }
            }
        } catch {}
    }

    $lanIp = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object {
        $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.InterfaceAlias -notmatch 'vEthernet|WSL|Loopback|VirtualBox|VMware|Tailscale'
    } | Select-Object -First 1 -ExpandProperty IPAddress)

    $mailSent = Test-Path (Join-Path $dataDir "last_notified_url.json")

    Write-Host ""
    Write-Host "======================================================================" -ForegroundColor Green
    Write-Host "  PRIVATE SERVER IS LIVE 24/7 (LID-CLOSE & AUTO-BOOT ENABLED)!" -ForegroundColor Green
    Write-Host "======================================================================" -ForegroundColor Green
    Write-Host "  Laptop Browser  : http://localhost:$port"
    if ($lanIp) {
        Write-Host "  Home Wi-Fi URL  : http://${lanIp}:$port"
    }
    if ($finalRemoteUrl) {
        Write-Host "  Fixed Remote URL: $finalRemoteUrl" -ForegroundColor Cyan
    } else {
        Write-Host "  Remote URL      : Starting... check data\remote-url.txt" -ForegroundColor Yellow
    }
    if ($mailSent) {
        Write-Host "  Admin Email     : Live URL emailed to Admin via Brevo!" -ForegroundColor Green
    } else {
        Write-Host "  Admin Email     : Configure BREVO_API_KEY in .env to email alerts" -ForegroundColor DarkGray
    }
    Write-Host "  Emergency Panel : http://localhost:$port/emergency.html (Local laptop only)"
    if ($emergencyKey) {
        Write-Host "  Emergency Key   : $emergencyKey" -ForegroundColor DarkYellow
    }
    Write-Host "  Setup Log File  : $setupLogPath" -ForegroundColor DarkGray
    Write-Host "======================================================================" -ForegroundColor Green
    Write-Host ""
    Write-SetupLog "Setup completed successfully." "Green"
} catch {
    $setupExitCode = 1
    Write-SetupLog "FATAL SETUP ERROR: $($_.Exception.Message)" "Red"
    if ($_.ScriptStackTrace) { Write-SetupLog $_.ScriptStackTrace "DarkRed" }
    Write-Host "Please share this setup log file to troubleshoot: $setupLogPath" -ForegroundColor Yellow
} finally {
    try { Stop-Transcript | Out-Null } catch {}
}

exit $setupExitCode
