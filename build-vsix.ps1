#Requires -Version 5.1
<#
    把 cpptools-companion 目录打成 VSIX。
    目录布局即 VSIX 根布局：
        extension.vsixmanifest
        [Content_Types].xml
        extension/package.json, extension.js, lib/*.js, README.md
#>
param(
    [string]$SourceDir = $PSScriptRoot,
    [string]$OutVsix = (Join-Path $PSScriptRoot 'cpptools-host-unlock-1.0.0.vsix')
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$root = (Resolve-Path $SourceDir).Path.TrimEnd('\')
foreach ($required in @('extension.vsixmanifest', '[Content_Types].xml', 'extension\package.json', 'extension\extension.js')) {
    if (-not (Test-Path -LiteralPath (Join-Path $root $required))) { throw "缺少 $required" }
}

if (Test-Path $OutVsix) { Remove-Item $OutVsix -Force }
$tmp = [IO.Path]::ChangeExtension($OutVsix, '.zip')
if (Test-Path $tmp) { Remove-Item $tmp -Force }

$fs = [IO.File]::Open($tmp, [IO.FileMode]::CreateNew)
$zip = New-Object System.IO.Compression.ZipArchive($fs, [IO.Compression.ZipArchiveMode]::Create)
try {
    $files = @()
    $files += Get-Item -LiteralPath (Join-Path $root 'extension.vsixmanifest')
    $files += Get-Item -LiteralPath (Join-Path $root '[Content_Types].xml')
    $files += Get-ChildItem -Path (Join-Path $root 'extension') -Recurse -File
    foreach ($file in $files) {
        $rel = $file.FullName.Substring($root.Length + 1).Replace('\', '/')
        $entry = $zip.CreateEntry($rel, [IO.Compression.CompressionLevel]::Optimal)
        $es = $entry.Open()
        $in = [IO.File]::OpenRead($file.FullName)
        $in.CopyTo($es)
        $in.Dispose()
        $es.Dispose()
        Write-Host "  + $rel"
    }
}
finally {
    $zip.Dispose()
    $fs.Dispose()
}

Move-Item -Path $tmp -Destination $OutVsix -Force
Get-Item $OutVsix | Select-Object FullName, Length, LastWriteTime | Format-List
