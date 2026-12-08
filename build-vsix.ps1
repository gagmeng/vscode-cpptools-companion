#Requires -Version 5.1
<#
    把 cpptools-companion 目录打成 VSIX。
    目录布局即 VSIX 根布局：
        extension.vsixmanifest
        [Content_Types].xml
        extension/package.json, extension.js, lib/*.js, README.md, LICENSE.txt
#>
param(
    [string]$SourceDir = $PSScriptRoot,
    [string]$OutVsix
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$root = (Resolve-Path -LiteralPath $SourceDir).ProviderPath
$extensionRoot = Join-Path $root 'extension'
$manifestPath = Join-Path $root 'extension.vsixmanifest'
$contentTypesPath = Join-Path $root '[Content_Types].xml'
$licensePath = Join-Path $root 'LICENSE'
$packagePath = Join-Path $extensionRoot 'package.json'
$requiredFiles = @(
    $manifestPath
    $contentTypesPath
    $licensePath
    $packagePath
    (Join-Path $extensionRoot 'extension.js')
    (Join-Path $extensionRoot 'lib/hostpatch.js')
    (Join-Path $extensionRoot 'lib/paths.js')
    (Join-Path $extensionRoot 'icon.png')
    (Join-Path $extensionRoot 'README.md')
)
foreach ($required in $requiredFiles) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "缺少 $required" }
}

$package = Get-Content -LiteralPath $packagePath -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $package.version
if ($version -isnot [string] -or [string]::IsNullOrWhiteSpace($version) -or
    $version.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0) {
    throw 'extension/package.json 缺少可用于文件名的版本号'
}
[xml]$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8
$manifestVersion = $manifest.PackageManifest.Metadata.Identity.Version
if ($manifestVersion -cne $version) {
    throw "extension.vsixmanifest 的版本 ($manifestVersion) 与 extension/package.json ($version) 不一致"
}

if (-not $OutVsix) {
    $OutVsix = Join-Path $PSScriptRoot "cpptools-companion-$version.vsix"
}
$OutVsix = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutVsix)
$outputDir = [IO.Path]::GetDirectoryName($OutVsix)
$tempPath = Join-Path $outputDir ".vsix-build-$([guid]::NewGuid().ToString('N')).tmp"
$extensionFiles = Get-ChildItem -LiteralPath $extensionRoot -Recurse -File -Exclude '.vsix-build-*.tmp' |
    Where-Object { $_.FullName -ne $OutVsix }

$compression = [IO.Compression.CompressionLevel]::Optimal
try {
    $zip = [IO.Compression.ZipFile]::Open($tempPath, [IO.Compression.ZipArchiveMode]::Create)
    try {
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $manifestPath, 'extension.vsixmanifest', $compression)
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $contentTypesPath, '[Content_Types].xml', $compression)
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $licensePath, 'extension/LICENSE.txt', $compression)
        foreach ($file in $extensionFiles) {
            $relativePath = $file.FullName.Substring($extensionRoot.Length + 1).Replace('\', '/')
            $entryPath = "extension/$relativePath"
            [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $file.FullName, $entryPath, $compression)
            Write-Host "  + $entryPath"
        }
    }
    finally {
        $zip.Dispose()
    }

    if ([IO.File]::Exists($OutVsix)) {
        [IO.File]::Replace($tempPath, $OutVsix, [NullString]::Value)
    }
    else {
        [IO.File]::Move($tempPath, $OutVsix)
    }
}
finally {
    if ([IO.File]::Exists($tempPath)) {
        [IO.File]::Delete($tempPath)
    }
}

Get-Item -LiteralPath $OutVsix | Select-Object FullName, Length, LastWriteTime | Format-List
