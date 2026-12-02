$ErrorActionPreference = "Stop"

$appDir = $PSScriptRoot
Set-Location $appDir

$sdk = Join-Path $env:LOCALAPPDATA "Android\Sdk"
$buildTools = Join-Path $sdk "build-tools\35.0.0"
$platform = Join-Path $sdk "platforms\android-35"
$androidJar = Join-Path $platform "android.jar"

$jdkBin = "C:\Program Files\Eclipse Adoptium\jdk-21.0.12.101-hotspot\bin"
$javac = Join-Path $jdkBin "javac.exe"
$jar = Join-Path $jdkBin "jar.exe"

$aapt2 = Join-Path $buildTools "aapt2.exe"
$d8 = Join-Path $buildTools "d8.bat"
$zipalign = Join-Path $buildTools "zipalign.exe"
$apksigner = Join-Path $buildTools "apksigner.bat"

$keystore = Join-Path $env:USERPROFILE ".android\debug.keystore"

Write-Host "=== [1/7] Cleaning previous build artifacts ===" -ForegroundColor Cyan
Remove-Item -Path "compiled_res.zip", "unaligned.apk", "aligned.apk", "classes.dex", "HP-HomeCloud.apk", "Private-Server.apk", "*.idsig" -Force -ErrorAction SilentlyContinue
if (Test-Path "bin") { Remove-Item -Path "bin" -Recurse -Force }
New-Item -ItemType Directory -Path "bin" -Force | Out-Null

Write-Host "=== [2/7] Compiling Android Resources with aapt2 ===" -ForegroundColor Cyan
& $aapt2 compile --dir res -o compiled_res.zip
if ($LASTEXITCODE -ne 0) { throw "aapt2 compile failed with code $LASTEXITCODE" }

Write-Host "=== [3/7] Linking Resources with aapt2 ===" -ForegroundColor Cyan
& $aapt2 link -o unaligned.apk --manifest AndroidManifest.xml -I $androidJar -R compiled_res.zip --java src --auto-add-overlay
if ($LASTEXITCODE -ne 0) { throw "aapt2 link failed with code $LASTEXITCODE" }

Write-Host "=== [4/7] Compiling Java Sources with javac ===" -ForegroundColor Cyan
$javaFiles = Get-ChildItem -Path src -Filter *.java -Recurse | Select-Object -ExpandProperty FullName
& $javac -source 8 -target 8 -cp $androidJar -d bin $javaFiles
if ($LASTEXITCODE -ne 0) { throw "javac failed with code $LASTEXITCODE" }

Write-Host "=== [5/7] Converting Bytecode to Dalvik Executable (classes.dex) with d8 ===" -ForegroundColor Cyan
$classFiles = Get-ChildItem -Path bin -Filter *.class -Recurse | Select-Object -ExpandProperty FullName
& $d8 --lib $androidJar --min-api 24 --output . $classFiles
if ($LASTEXITCODE -ne 0) { throw "d8 failed with code $LASTEXITCODE" }

Write-Host "=== [6/7] Packaging classes.dex into unaligned.apk ===" -ForegroundColor Cyan
& $jar uf unaligned.apk classes.dex
if ($LASTEXITCODE -ne 0) { throw "jar uf failed with code $LASTEXITCODE" }

Write-Host "=== [7/7] Zipaligning and Signing APK ===" -ForegroundColor Cyan
& $zipalign -f -p 4 unaligned.apk aligned.apk
if ($LASTEXITCODE -ne 0) { throw "zipalign failed with code $LASTEXITCODE" }

& $apksigner sign --ks $keystore --ks-pass pass:android --out Private-Server.apk aligned.apk
if ($LASTEXITCODE -ne 0) { throw "apksigner failed with code $LASTEXITCODE" }

& $apksigner verify Private-Server.apk
if ($LASTEXITCODE -ne 0) { throw "apksigner verify failed with code $LASTEXITCODE" }

$downloadsDir = Join-Path (Split-Path $appDir -Parent) "public\downloads"
if (-not (Test-Path $downloadsDir)) { New-Item -ItemType Directory -Path $downloadsDir -Force | Out-Null }
$publicApk = Join-Path $downloadsDir "Private-Server.apk"
Copy-Item "Private-Server.apk" $publicApk -Force

# Clean temporary build files so repo stays clean
Remove-Item -Path "compiled_res.zip", "unaligned.apk", "aligned.apk", "classes.dex", "Private-Server.apk", "*.idsig" -Force -ErrorAction SilentlyContinue
if (Test-Path "bin") { Remove-Item -Path "bin" -Recurse -Force }

$apkSize = (Get-Item $publicApk).Length / 1KB
Write-Host "SUCCESS! Clean APK built at: $publicApk ($([Math]::Round($apkSize, 1)) KB)" -ForegroundColor Green
