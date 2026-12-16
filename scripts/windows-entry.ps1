param([switch]$Check)
$ErrorActionPreference='Stop'
Add-Type -Path (Join-Path $PSScriptRoot 'windows-entry.cs') -ReferencedAssemblies System.dll,System.Core.dll,System.Net.Http.dll
if($Check){return}
$origin=[Console]::ReadLine()
$domain=[Console]::ReadLine()
$port=[int][Console]::ReadLine()
$key=[Console]::ReadLine()
[PlanHubWindowsEntry]::Run($origin,$domain,$port,$key)
