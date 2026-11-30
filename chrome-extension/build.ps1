$ErrorActionPreference = 'Stop'
$projectDir = [IO.Path]::GetFullPath($PSScriptRoot)
$distDir = [IO.Path]::GetFullPath((Join-Path $projectDir 'dist'))
$stagingDir = [IO.Path]::GetFullPath((Join-Path $distDir 'extension'))
$expectedStaging = Join-Path $projectDir 'dist\extension'
if ($stagingDir -ne $expectedStaging -or -not $stagingDir.StartsWith($projectDir + [IO.Path]::DirectorySeparatorChar)) {
    throw 'Build staging directory must be inside the project.'
}
New-Item -ItemType Directory -Force -Path $distDir | Out-Null
if (Test-Path -LiteralPath $stagingDir) {
    $resolvedStaging = (Resolve-Path -LiteralPath $stagingDir).Path
    if ($resolvedStaging -ne $expectedStaging -or (Get-Item -LiteralPath $stagingDir).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Refusing to remove a staging directory outside the project or a directory link.'
    }
    Remove-Item -LiteralPath $stagingDir -Recurse -Force
}
New-Item -ItemType Directory -Path $stagingDir | Out-Null
try {
    Copy-Item -LiteralPath (Join-Path $projectDir 'manifest.json') -Destination $stagingDir
    foreach ($folder in @('background', 'content', 'lib', 'popup', 'player', 'icons', 'offscreen', 'vendor')) {
        Copy-Item -LiteralPath (Join-Path $projectDir $folder) -Destination $stagingDir -Recurse
    }
    $zipPath = Join-Path $distDir 'extension.zip'
    Compress-Archive -Path (Join-Path $stagingDir '*') -DestinationPath $zipPath -Force
    Write-Output "Created $zipPath"
    $chromePaths = @(
        (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
        (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
    )
    $chromeExe = $chromePaths | Where-Object {Test-Path -LiteralPath $_} | Select-Object -First 1
    if ($chromeExe) {
        # The signing key is kept outside the project. A private key anywhere inside
        # the folder used for "Load unpacked" makes the browser report an error on
        # the extension card.
        $keyDir = Join-Path $env:LOCALAPPDATA 'ClipFeedCompanion'
        $keyPath = Join-Path $keyDir 'extension-key.pem'
        New-Item -ItemType Directory -Force -Path $keyDir | Out-Null
        $legacyKey = Join-Path $projectDir 'key.pem'
        if (Test-Path -LiteralPath $legacyKey) {
            if (Test-Path -LiteralPath $keyPath) {
                Write-Warning "Unused signing key $legacyKey; builds use $keyPath. Delete the unused file."
            } else {
                Move-Item -LiteralPath $legacyKey -Destination $keyPath
            }
        }
        $arguments = @('--pack-extension="' + $stagingDir + '"')
        if (Test-Path -LiteralPath $keyPath) {$arguments += '--pack-extension-key="' + $keyPath + '"'}
        # Remove only the known previous package so success cannot be mistaken for a stale artifact.
        $crxPath = Join-Path $distDir 'extension.crx'
        if (Test-Path -LiteralPath $crxPath) {Remove-Item -LiteralPath $crxPath -Force}
        $packProcess = Start-Process -FilePath $chromeExe -ArgumentList $arguments -WindowStyle Hidden -PassThru
        # Wait for the pack command, not long-lived Chrome child processes.
        $packProcess.WaitForExit()
        if (-not (Test-Path -LiteralPath $crxPath)) {throw 'Chrome did not generate the CRX package.'}
        $generatedKey = Join-Path $distDir 'extension.pem'
        if (-not (Test-Path -LiteralPath $keyPath) -and (Test-Path -LiteralPath $generatedKey)) {
            Move-Item -LiteralPath $generatedKey -Destination $keyPath
        }
        Write-Output "Created $crxPath"
    } else {Write-Output 'Chrome was not found; the ZIP package is ready.'}
} finally {
    if ((Resolve-Path -LiteralPath $stagingDir).Path -eq $expectedStaging) {
        Remove-Item -LiteralPath $stagingDir -Recurse -Force
    }
}
