param([switch]$Check)
$ErrorActionPreference='Stop'
Add-Type -Path (Join-Path $PSScriptRoot 'windows-entry.cs')
if($Check){return}
$verifier=[PlanHubWindowsEntry]::new([Console]::ReadLine())
try {$verifier.Run()} finally {$verifier.Dispose()}
