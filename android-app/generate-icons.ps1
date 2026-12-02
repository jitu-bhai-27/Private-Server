Add-Type -AssemblyName System.Drawing

$resDir = "c:\Users\User\Desktop\SERVER PROJECT\android-app\res"

$sizes = @{
    "mipmap-mdpi" = 48
    "mipmap-hdpi" = 72
    "mipmap-xhdpi" = 96
    "mipmap-xxhdpi" = 144
    "mipmap-xxxhdpi" = 192
}

foreach ($entry in $sizes.GetEnumerator()) {
    $folder = Join-Path $resDir $entry.Key
    if (-not (Test-Path $folder)) {
        New-Item -ItemType Directory -Path $folder -Force | Out-Null
    }
    
    $size = $entry.Value
    $bmp = New-Object System.Drawing.Bitmap $size, $size
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.Clear([System.Drawing.Color]::Transparent)
    
    # Obsidian background circle
    $bgBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 9, 9, 11))
    $rect = New-Object System.Drawing.Rectangle 0, 0, $size, $size
    $g.FillEllipse($bgBrush, $rect)
    
    # Jade Emerald border
    $penWidth = [float][Math]::Max(2, [int]($size * 0.04))
    $jadeColor = [System.Drawing.Color]::FromArgb(255, 34, 197, 94)
    $platinumColor = [System.Drawing.Color]::FromArgb(255, 244, 244, 245)
    $borderPen = New-Object System.Drawing.Pen ($jadeColor, $penWidth)
    $innerRect = New-Object System.Drawing.Rectangle ([int]($size * 0.05)), ([int]($size * 0.05)), ([int]($size * 0.90)), ([int]($size * 0.90))
    $g.DrawEllipse($borderPen, $innerRect)
    
    # Platinum server rack bars
    $platBrush = New-Object System.Drawing.SolidBrush $platinumColor
    $jadeBrush = New-Object System.Drawing.SolidBrush $jadeColor
    
    $w = [int]($size * 0.50)
    $h = [int]($size * 0.11)
    $x = [int](($size - $w) / 2)
    $y1 = [int]($size * 0.30)
    $y2 = [int]($size * 0.46)
    $y3 = [int]($size * 0.62)
    
    $g.FillRectangle($platBrush, $x, $y1, $w, $h)
    $g.FillRectangle($platBrush, $x, $y2, $w, $h)
    $g.FillRectangle($platBrush, $x, $y3, $w, $h)
    
    # Jade status LEDs
    $dotSize = [int]($h * 0.55)
    $dotY1 = [int]($y1 + ($h - $dotSize) / 2)
    $dotY2 = [int]($y2 + ($h - $dotSize) / 2)
    $dotY3 = [int]($y3 + ($h - $dotSize) / 2)
    $dotX = [int]($x + $w * 0.78)
    
    $g.FillEllipse($jadeBrush, $dotX, $dotY1, $dotSize, $dotSize)
    $g.FillEllipse($jadeBrush, $dotX, $dotY2, $dotSize, $dotSize)
    $g.FillEllipse($jadeBrush, $dotX, $dotY3, $dotSize, $dotSize)
    
    $outPath = Join-Path $folder "ic_launcher.png"
    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    
    $borderPen.Dispose()
    $bgBrush.Dispose()
    $platBrush.Dispose()
    $jadeBrush.Dispose()
    $g.Dispose()
    $bmp.Dispose()
    Write-Output "Generated: $outPath"
}
