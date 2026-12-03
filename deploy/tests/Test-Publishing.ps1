#requires -Version 5.1
$ErrorActionPreference='Stop'
$deploy=Split-Path -Parent $PSScriptRoot
$root=Split-Path -Parent $deploy
. (Join-Path $deploy 'Publish.Common.ps1')
$scratch=Join-Path ([IO.Path]::GetTempPath()) ('planhub-publish-test-'+[Guid]::NewGuid().ToString('N'))
$fixture=Join-Path $scratch 'workspace'
function Put($Path,$Value){[void][IO.Directory]::CreateDirectory((Split-Path -Parent $Path));[IO.File]::WriteAllText($Path,$Value,(New-Object Text.UTF8Encoding($false)))}
function Check($Value,$Message){if(-not $Value){throw $Message};$publishTestState.checks++}
function Reject([scriptblock]$Run){$failed=$false;try{& $Run|Out-Null}catch{$failed=$true};Check $failed 'Expected rejection'}
$publishTestState=[pscustomobject]@{checks=0;deliveryArgs=$null;runtimePreflights=0}
[void][IO.Directory]::CreateDirectory((Join-Path $fixture 'deploy'))
foreach($name in @('Publish-App.ps1','Publish.Common.ps1','App.Release.ps1','Sop.Release.ps1','Deployment.Common.ps1','New-AppRelease.ps1','publish.example.json')){Copy-Item -LiteralPath (Join-Path $deploy $name) -Destination (Join-Path $fixture 'deploy')}
Put (Join-Path $fixture 'portal/index.html') 'portal fixture'
Put (Join-Path $fixture 'portal/config/apps.json') '{"groups":[{"apps":[{"id":"leads","enabled":true,"name":"Leads"}]}]}'
$config=Join-Path $fixture 'config.local/publish.json'
[void][IO.Directory]::CreateDirectory((Split-Path -Parent $config))
Write-AppReleaseJson $config @{applications=@{planhub=@{kind='portal';sourceRevision='test'};leads=@{kind='static'}}}
$publish=Join-Path $fixture 'deploy/Publish-App.ps1'
try {
    $result=& $publish -AppId planhub -Version test-v1 -ConfigPath $config -NonInteractive -BuildOnly
    $release=Assert-AppRelease $result.releasePath
    Check ($release.Files.Count -eq 2) 'Portal payload should contain only portal files'
    Check (-not $release.Files.ContainsKey('web.config')) 'Obsolete IIS file included'
    Reject {& $publish -AppId planhub -Version test-v1 -ConfigPath $config -NonInteractive -BuildOnly}
    # A prepared fixture page packages directly, including old private configs
    # that still contain the retired confirmation field.
    $preparedPage=Join-Path $scratch 'page-source'
    Put (Join-Path $preparedPage 'index.html') '<title>Fixture-owned page</title>'
    foreach($version in @('leads-current','leads-legacy')){
        if($version -eq 'leads-legacy'){
            $settings=Get-Content -LiteralPath $config -Raw -Encoding UTF8|ConvertFrom-Json
            $settings.applications.leads|Add-Member -NotePropertyName businessSourceConfirmed -NotePropertyValue $false
            Write-AppReleaseJson $config $settings
        }
        $preparedRelease=Join-Path $scratch $version
        & (Join-Path $deploy 'New-AppRelease.ps1') -PayloadPath $preparedPage -Destination $preparedRelease -AppId leads -Version $version -Type static -EntryPoint index.html -SourceRevision fixture -DataMode stateless|Out-Null
        $leads=& $publish -AppId leads -ReleasePath $preparedRelease -ConfigPath $config -NonInteractive -BuildOnly
        $again=& $publish -AppId leads -ReleasePath $preparedRelease -ConfigPath $config -NonInteractive -BuildOnly
        Check ($again.releasePath -eq $leads.releasePath) 'Unchanged prepared release should work in subsequent deliveries'
        $validated=Assert-AppRelease $leads.releasePath
        Check ($validated.Manifest.appId -eq 'leads') 'Configured leads release was blocked by a retired confirmation flag'
        Check ((Get-FileHash -LiteralPath $validated.Files['index.html']).Hash -eq (Get-FileHash -LiteralPath (Join-Path $preparedPage 'index.html')).Hash) 'Configured child page was modified'
    }
    # A refresh of the tracked template also applies to existing local config files.
    $preparedService=Join-Path $scratch 'service-source'
    Put (Join-Path $preparedService 'server.py') 'print("fixture")'
    & (Join-Path $deploy 'New-AppRelease.ps1') -PayloadPath $preparedService -Destination (Join-Path $scratch 'service-release') -AppId leads -Version service-v1 -Type service -EntryPoint server.py -SourceRevision fixture -DataMode external -HealthPath /healthz | Out-Null
    $templateFile=Join-Path $fixture 'deploy/publish.example.json'
    Write-AppReleaseJson $templateFile @{applications=@{leads=@{kind='release';releasePath='../service-release'}}}
    $localProfiles=@{planhub=@{kind='portal';sourceRevision='test'}}
    foreach($entry in @($null,@{kind='static'},@{kind='static';businessSourceConfirmed=$false})){
        if($null -ne $entry){$localProfiles.leads=$entry}
        Write-AppReleaseJson $config @{applications=$localProfiles}
        $before=(Get-FileHash -LiteralPath $config).Hash
        $migrated=& $publish -AppId leads -ConfigPath $config -NonInteractive -BuildOnly
        Check ($migrated.version -eq 'service-v1') 'Missing or copied static profile must use the current release template'
        Check ((Get-FileHash -LiteralPath $config).Hash -eq $before) 'Resolving effective defaults must preserve the local file'
    }
    $localProfiles.leads=@{kind='release';releasePath='../leads-current'}
    Write-AppReleaseJson $config @{applications=$localProfiles}
    $custom=& $publish -AppId leads -ConfigPath $config -NonInteractive -BuildOnly
    Check ($custom.version -eq 'leads-current') 'Explicit local release path must override the tracked profile'
    Reject {& $publish -AppId unknown -ConfigPath $config -NonInteractive -BuildOnly}
    Reject {& $publish -AppId planhub -Action Deploy -ConfigPath $config -NonInteractive}
    Reject {& $publish -AppId '../outside' -ConfigPath $config -NonInteractive -BuildOnly}
    function node {
        param([Parameter(ValueFromRemainingArguments=$true)][string[]]$Arguments)
        Check ($Arguments[0].EndsWith('build-delivery.mjs')) 'Packaging must not invoke the Docker image builder'
        if($Arguments[1] -eq '--check-node-runtime'){$publishTestState.runtimePreflights++;$global:LASTEXITCODE=0;return}
        $publishTestState.deliveryArgs=$Arguments
        $output=if($Arguments -contains '--without-runtime'){$Arguments[5]}else{$Arguments[4]}
        [void][IO.Directory]::CreateDirectory($output)
        $global:LASTEXITCODE=0
    }
    Reject {& $publish -AppId planhub -Version docker-v2 -ConfigPath $config -NonInteractive}
    function Read-Host {return '8'}
    $selectionError=$null
    try { & $publish -ConfigPath $config } catch { $selectionError=$_.Exception.Message }
    Check ($selectionError -eq '请输入 0 或 1。') 'The retired menu choice must be rejected before building'
    Remove-Item Function:Read-Host
    Check (-not (Test-Path -LiteralPath (Join-Path $fixture 'release'))) 'Single-app requests must not produce a delivery'
    Put (Join-Path $fixture 'portal/config/apps.json') '{"groups":[]}'
    $all=& $publish -All -Version all-v3 -ConfigPath $config -NonInteractive
    Check ($publishTestState.deliveryArgs[1] -eq '--complete') 'Selection 0 must enforce a complete delivery package'
    Check (Test-Path -LiteralPath $all.deliveryPath -PathType Container) 'Selection 0 did not return a delivery folder'
    Check ($publishTestState.deliveryArgs.Count -eq 8 -and $publishTestState.deliveryArgs[-1] -eq $config) 'Complete package did not receive the built releases and runtime executable'
    $preflights=$publishTestState.runtimePreflights
    function Read-Host {return '1'}
    function Start-Process {} # Suppress opening Explorer for the interactive fixture.
    & $publish -Version menu-v1 -ConfigPath $config
    Remove-Item Function:Read-Host,Function:Start-Process
    Check ($publishTestState.deliveryArgs[1] -eq '--complete' -and $publishTestState.deliveryArgs[2] -eq '--without-runtime') 'Menu selection 1 must build all applications without the Windows runtime'
    Check ($publishTestState.runtimePreflights -eq $preflights) 'Menu selection 1 should skip the Windows runtime preflight'
    $programOnly=& $publish -All -WithoutRuntime -Version all-code-v4 -ConfigPath $config -NonInteractive
    Check ($publishTestState.deliveryArgs[1] -eq '--complete' -and $publishTestState.deliveryArgs[2] -eq '--without-runtime') 'Program-only delivery must include the complete application set and omit Windows runtime'
    Check ($publishTestState.runtimePreflights -eq $preflights) 'Program-only update must skip the Windows runtime license preflight'
    Check (Test-Path -LiteralPath $programOnly.deliveryPath -PathType Container) 'Program-only update did not return a delivery folder'
    Check ($publishTestState.deliveryArgs.Count -eq 9 -and $publishTestState.deliveryArgs[-1] -eq $config) 'Program-only update lost its built release'
    Reject {& $publish -AppId planhub -WithoutRuntime -Version invalid-code -ConfigPath $config -NonInteractive}
    function node { $global:LASTEXITCODE=1 }
    Reject {& $publish -All -Version docker-fail -ConfigPath $config -NonInteractive}
    Check (-not(Test-Path -LiteralPath (Join-Path $fixture 'staging/releases/planhub-docker-fail'))) 'Runtime preflight failure rebuilt the application before failing'
    Write-Output ("Publishing checks passed: "+$publishTestState.checks)
} finally {
    Remove-Item Function:node -ErrorAction SilentlyContinue
    Set-Location -LiteralPath $root
    $resolved=[IO.Path]::GetFullPath($scratch)
    $tempRoot=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\','/')
    if((Split-Path -Parent $resolved).TrimEnd('\','/') -ne $tempRoot -or (Split-Path -Leaf $resolved) -notmatch '^planhub-publish-test-[a-f0-9]{32}$'){throw 'Unexpected temporary fixture cleanup path'}
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
