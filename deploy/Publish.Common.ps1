#requires -Version 5.1
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'App.Release.ps1')
. (Join-Path $PSScriptRoot 'Sop.Release.ps1')

function Get-PublishValue {
    param($Object,[string]$Name,$Default=$null)
    if ($null -ne $Object -and $null -ne $Object.PSObject.Properties[$Name]) { return $Object.$Name }
    return $Default
}
function Resolve-PublishPath {
    param([string]$Value,[string]$Base)
    if ([string]::IsNullOrWhiteSpace($Value)) { throw 'A filesystem path is required.' }
    if ($Value -match '^[A-Za-z]:[^\\/]' -or $Value -match '^[\\/][^\\/]') { throw 'Drive-relative and root-relative paths are not supported.' }
    if ([IO.Path]::IsPathRooted($Value)) { return [IO.Path]::GetFullPath($Value).TrimEnd('\','/') }
    return [IO.Path]::GetFullPath((Join-Path $Base $Value)).TrimEnd('\','/')
}
function Assert-PublishVersion {
    param([string]$Version)
    if ($Version -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$' -or $Version -match '[. ]$') { throw 'Invalid version. Use letters, digits, dots, underscores or hyphens.' }
}
function Assert-PublishId {
    param([string]$AppId)
    if ($AppId -cnotmatch '^[a-z][a-z0-9-]{0,39}$' -or $AppId -in @('api','home','portal','config','assets','css','js','data','services','deploy','logs','tests')) { throw 'Invalid application ID.' }
}
function Assert-PublishVersionAvailable {
    param([string]$Root,[string]$AppId,[string]$Version,$PreparedRelease)

    Assert-PublishId $AppId
    Assert-PublishVersion $Version
    $legacy=Join-Path $Root ("staging/releases/"+$AppId+"-"+$Version)
    $deliveryRoot=Join-Path $Root 'release'
    $manifestPaths=@(
        if(Test-Path -LiteralPath $legacy){Join-Path $legacy 'app-release.json'}
        if(Test-Path -LiteralPath $deliveryRoot -PathType Container){
            foreach($delivery in Get-ChildItem -LiteralPath $deliveryRoot -Directory -Filter 'planhub-*'){
                $app=Join-Path $delivery.FullName ("releases/"+$AppId)
                if(Test-Path -LiteralPath $app){Join-Path $app 'app-release.json'}
            }
        }
    )
    foreach($manifestPath in $manifestPaths){
        Assert-NoReparsePoint $manifestPath
        $manifest=Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if($manifest.appId -cne $AppId){throw "Unexpected application ID in $manifestPath"}
        if($manifest.version -ne $Version){
            if((Split-Path -Parent $manifestPath) -eq $legacy){throw "Unexpected release version in $manifestPath"}
            continue
        }
        if($null -eq $PreparedRelease){throw "Packaged version already exists: $AppId $Version. Choose a new version."}
        $incoming=ConvertTo-Json -InputObject $PreparedRelease.Manifest -Depth 32 -Compress
        if((ConvertTo-Json -InputObject $manifest -Depth 32 -Compress) -cne $incoming){
            throw "Prepared release differs from the existing immutable version: $manifestPath"
        }
    }
}
function Get-PublishRevision {
    param([string]$Source)
    $result = & git -C $Source rev-parse HEAD 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $result) { throw 'Cannot determine source Git revision. Configure sourceRevision explicitly for a non-Git payload.' }
    $dirty = & git -C $Source status --porcelain --untracked-files=normal 2>$null
    if ($LASTEXITCODE -ne 0) { throw 'Cannot determine source Git status.' }
    return ([string]$result).Trim() + $(if($dirty){'-dirty'}else{''})
}

function Open-PublishDeliveryFolder {
    param([string]$Path)
    # Explorer is a convenience after successful validation, never part of the build.
    try {
        $folder=(Get-Item -LiteralPath $Path -ErrorAction Stop).FullName
        $explorer=Join-Path $env:WINDIR 'explorer.exe'
        Start-Process -FilePath $explorer -ArgumentList ('/select,"'+$folder+'"') -WindowStyle Normal -ErrorAction Stop | Out-Null
    } catch {
        Write-Warning '交付文件夹已生成，无法自动打开位置；请按上方完整路径手动打开。'
        return
    }

    # Explorer can reuse an existing process. Match the selection, not the launch PID.
    try {
        if (-not ('PlanHub.PublishWindow' -as [type])) {
            Add-Type -Namespace PlanHub -Name PublishWindow -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool IsIconic(System.IntPtr window);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool ShowWindow(System.IntPtr window, int command);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool SetForegroundWindow(System.IntPtr window);
'@
        }
        $shell = New-Object -ComObject Shell.Application
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            foreach ($window in $shell.Windows()) {
                try {
                    if ($window.FullName -ine $explorer) { continue }
                    $selection = $window.Document.SelectedItems()
                    if ($selection.Count -ne 1 -or $selection.Item(0).Path -ine $folder) { continue }
                    $handle = [IntPtr]$window.HWND
                    if ([PlanHub.PublishWindow]::IsIconic($handle)) {
                        [void][PlanHub.PublishWindow]::ShowWindow($handle, 9) # SW_RESTORE
                    }
                    if ([PlanHub.PublishWindow]::SetForegroundWindow($handle)) { return }
                } catch { continue } # A tab may close during enumeration.
            }
            Start-Sleep -Milliseconds 150
        } while ($timer.ElapsedMilliseconds -lt 3000)
    } catch {
        Write-Warning '无法将资源管理器切到前台，请从任务栏打开发布目录。'
    }
}
