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
$publishTestState=[pscustomobject]@{checks=0;deliveryArgs=$null;runtimePreflights=0;batchPath=$null;failAssembly=$false;lockNext=$false;held=$null;waited=0}
[void][IO.Directory]::CreateDirectory((Join-Path $fixture 'deploy'))
foreach($name in @('Publish-App.ps1','Publish.Common.ps1','App.Release.ps1','Sop.Release.ps1','Deployment.Common.ps1','New-AppRelease.ps1','publish.example.json')){Copy-Item -LiteralPath (Join-Path $deploy $name) -Destination (Join-Path $fixture 'deploy')}
Put (Join-Path $fixture 'portal/index.html') 'portal fixture'
Put (Join-Path $fixture 'portal/config/apps.json') '{"groups":[{"apps":[{"id":"leads","enabled":true,"name":"Leads"}]}]}'
$config=Join-Path $fixture 'config.local/publish.json'
[void][IO.Directory]::CreateDirectory((Split-Path -Parent $config))
Write-AppReleaseJson $config @{applications=@{planhub=@{kind='portal';sourceRevision='test'};leads=@{kind='static'}}}
$publish=Join-Path $fixture 'deploy/Publish-App.ps1'
try {
    $profileInfo=@(& $publish -ShowProfiles -ConfigPath $config)
    Check (($profileInfo|Where-Object appId -eq 'planhub').buildSource -eq '本机') 'Override must be distinguishable'
    Check (($profileInfo|Where-Object appId -eq 'leads').buildSource -eq '模板') 'Legacy static must resolve from template'
    Check (-not(Test-Path -LiteralPath (Join-Path $fixture 'staging'))) 'Listing sources must not create a release'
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
    # Local copies of both previous orderiq profiles must work after the project moved.
    $registryPath=Join-Path $fixture 'portal/config/apps.json'
    $originalRegistry=Get-Content -LiteralPath $registryPath -Raw -Encoding UTF8
    Put $registryPath '{"groups":[{"apps":[{"id":"orderiq","enabled":true,"name":"Order"}]}]}'
    $orderRoot=Join-Path $scratch '订单分析'
    Put (Join-Path $orderRoot 'server.py') 'fixture'
    Put (Join-Path $scratch 'builder.ps1') @'
if($args.Count -ne 4 -or $args[0] -cne '-B' -or $args[2] -cne '--output'){throw 'Unexpected build arguments'}
if(-not (Test-Path -LiteralPath $args[1] -PathType Leaf)){throw 'Unexpected build script'}
[void][IO.Directory]::CreateDirectory($args[3])
Copy-Item -LiteralPath $args[1] -Destination (Join-Path $args[3] 'server.py')
'@
    $order=(Get-Content -LiteralPath (Join-Path $fixture 'deploy/publish.example.json') -Raw -Encoding UTF8|ConvertFrom-Json).applications.orderiq
    $order.build.command='../builder.ps1'
    $order|Add-Member -NotePropertyName sourceRevision -NotePropertyValue 'local-rev'
    $order.sourceRoot='../订单分析/scripts'
    $order.build.args[1]='generate_html/package_release.py'
    Write-AppReleaseJson $config @{applications=@{orderiq=$order}}
    $missing=$null
    try {& $publish -AppId orderiq -Version missing -ConfigPath $config -NonInteractive -BuildOnly} catch {$missing=$_.Exception.Message}
    Check ($missing -match '订单分析' -and $missing -match 'package_release.py') 'Missing order sources need an actionable path'
    Put (Join-Path $orderRoot 'package_release.py') 'current'
    foreach($version in @('scripts-root','project-root','explicit-cwd','custom-build')){
        if($version -eq 'project-root'){$order.sourceRoot='../订单分析'}
        if($version -eq 'explicit-cwd'){$order.build|Add-Member -NotePropertyName cwd -NotePropertyValue '../订单分析/scripts'}
        if($version -eq 'custom-build'){
            $order.build.cwd='../订单分析'
            $order.build.args[1]='custom/package_release.py'
            Put (Join-Path $orderRoot $order.build.args[1]) 'custom'
        }
        Write-AppReleaseJson $config @{applications=@{orderiq=$order}}
        $before=(Get-FileHash -LiteralPath $config).Hash
        $result=& $publish -AppId orderiq -Version $version -ConfigPath $config -NonInteractive -BuildOnly
        $release=Assert-AppRelease $result.releasePath
        $expected=if($version -eq 'custom-build'){'custom'}else{'current'}
        Check ((Get-Content -LiteralPath $release.Files['server.py'] -Raw) -ceq $expected) 'Wrong orderiq build script'
        Check ($release.Manifest.sourceRevision -ceq 'local-rev') 'Orderiq local overrides were discarded'
        Check ((Get-FileHash -LiteralPath $config).Hash -eq $before) 'Orderiq compatibility must not rewrite local settings'
    }
    Put $registryPath $originalRegistry
    # A refresh of the tracked template also applies to existing local config files.
    $preparedService=Join-Path $scratch 'service-source'
    Put (Join-Path $preparedService 'server.py') 'print("fixture")'
    & (Join-Path $deploy 'New-AppRelease.ps1') -PayloadPath $preparedService -Destination (Join-Path $scratch 'service-release') -AppId leads -Version service-v1 -Type service -EntryPoint server.py -SourceRevision fixture -DataMode external -HealthPath /healthz | Out-Null
    $templateFile=Join-Path $fixture 'deploy/publish.example.json'
    Write-AppReleaseJson $templateFile @{applications=@{leads=@{kind='release';releasePath='../service-release'}}}
    $localProfiles=@{planhub=@{kind='portal';sourceRevision='test'}}
    foreach($entry in @($null,@{kind='static'},@{kind='static';businessSourceConfirmed=$false},@{binding=@{type='service'}})){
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
        Check ($Arguments[-2] -eq '--batch-id' -and $Arguments[-1] -cmatch '^[a-f0-9]{32}$') 'Assembly needs a recovery batch ID'
        $batchId=$Arguments[-1]
        $Arguments=$Arguments[0..($Arguments.Count-3)]
        $publishTestState.deliveryArgs=$Arguments
        $outputIndex=if($Arguments -contains '--without-runtime'){5}else{4}
        $output=$Arguments[$outputIndex]
        $staged=$Arguments[($outputIndex+1)..($Arguments.Count-3)]
        $batch=Split-Path -Parent (Split-Path -Parent $staged[0])
        Check ((Split-Path -Leaf $batch) -ceq ('batch-'+$batchId)) 'Recovery ID must identify the current batch only'
        Check ((Split-Path -Parent $batch) -eq (Join-Path $fixture 'staging') -and (Split-Path -Leaf $batch) -cmatch '^batch-[a-f0-9]{32}$') 'Assembly must consume the current batch'
        $publishTestState.batchPath=$batch
        $deliveryReleases=Join-Path $output 'releases'
        foreach($item in $staged){
            Check ((Split-Path -Parent $item) -eq (Join-Path $batch 'releases')) 'An application came from a different batch'
            $id=(Assert-AppRelease $item).Manifest.appId
            if($id -eq 'planhub'){
                Check (Test-Path -LiteralPath (Join-Path $batch ('build/'+(Split-Path -Leaf $item)+'/index.html'))) 'Raw build missing during assembly'
            }
            if($publishTestState.failAssembly){$global:LASTEXITCODE=1;return}
            [void][IO.Directory]::CreateDirectory($deliveryReleases)
            Copy-Item -LiteralPath $item -Destination (Join-Path $deliveryReleases $id) -Recurse
        }
        if($publishTestState.lockNext){
            $publishTestState.lockNext=$false
            $heldPath=Join-Path $batch 'build/config.json'
            Put $heldPath '{}'
            $publishTestState.held=[IO.File]::Open($heldPath,'Open','Read','None')
        }
        $global:LASTEXITCODE=0
    }
    Reject {& $publish -AppId planhub -Version docker-v2 -ConfigPath $config -NonInteractive}
    function Read-Host {return '8'}
    $selectionError=$null
    try { & $publish -ConfigPath $config } catch { $selectionError=$_.Exception.Message }
    Check ($selectionError -eq '请输入 0、1 或 2。') 'The retired menu choice must be rejected before building'
    Remove-Item Function:Read-Host
    Put (Join-Path $fixture 'portal/config/apps.json') '{"groups":[{"apps":[{"id":"hidden","enabled":false,"name":"Hidden"},{"id":"leads","enabled":true,"name":"Leads"}]},{"apps":[{"id":"custom","enabled":true,"name":"Custom"},{"id":"unconfigured","enabled":true,"name":"Unconfigured"}]}]}'
    & (Join-Path $deploy 'New-AppRelease.ps1') -PayloadPath $preparedPage -Destination (Join-Path $scratch 'custom-v1') -AppId custom -Version custom-v1 -Type static -EntryPoint index.html -SourceRevision fixture -DataMode stateless|Out-Null
    $localProfiles.custom=@{kind='release';releasePath='../custom-v1'}
    Write-AppReleaseJson $config @{applications=$localProfiles}
    foreach($badIds in @('','  ','leads,unknown','leads,hidden','leads,,planhub','leads,')){
        Reject {& $publish -AppIds $badIds -ConfigPath $config -NonInteractive}
    }
    Reject {& $publish -AppIds leads -All -ConfigPath $config -NonInteractive}
    Reject {& $publish -AppIds leads -BuildOnly -AppId planhub -ConfigPath $config -NonInteractive}
    function Read-Host {return $answers.Dequeue()}
    foreach($badNumbers in @('','  ','0','1,0','1,5','2,abc','2,,3','-1','1.5')){
        $answers=[Collections.Queue]::new(@('2',$badNumbers))
        Reject {& $publish -ConfigPath $config}
    }
    Check (-not (Test-Path -LiteralPath (Join-Path $fixture 'release'))) 'Invalid requests must not produce a delivery'
    Check (-not (Get-ChildItem -LiteralPath (Join-Path $fixture 'staging') -Directory -Filter 'batch-*')) 'Invalid input reached the build loop'
    $answers=[Collections.Queue]::new(@('2',' 3， 2, 3 2 '))
    function Start-Process {} # Suppress Explorer for menu selection 2.
    & $publish -ConfigPath $config
    Remove-Item Function:Read-Host,Function:Start-Process
    $menuArgs=$publishTestState.deliveryArgs
    Check ($menuArgs.Count -eq 10 -and $menuArgs[1] -eq '--selective' -and $menuArgs[2] -eq '--without-runtime' -and $menuArgs[3] -eq '--python' -and $menuArgs[-2] -eq '--publish-config' -and $menuArgs[-1] -eq $config) 'Menu selection 2 must forward only the requested releases without a runtime'
    Check ((Split-Path -Leaf $menuArgs[6]) -eq 'leads-leads-current' -and (Split-Path -Leaf $menuArgs[7]) -eq 'custom-custom-v1') 'Menu choices must skip disabled entries, deduplicate and retain registry order'
    Check (-not(Test-Path -LiteralPath $publishTestState.batchPath)) 'Selective delivery left its staging batch'
    $single=& $publish -AppIds 'leads' -ConfigPath $config -NonInteractive
    Check ($publishTestState.deliveryArgs.Count -eq 9 -and (Test-Path -LiteralPath (Join-Path $single.deliveryPath 'releases/leads/app-release.json'))) 'A single ID must produce a selective package'
    $pair=& $publish -AppIds 'leads,planhub,leads' -ConfigPath $config -NonInteractive
    Check ($publishTestState.deliveryArgs.Count -eq 10 -and (Test-Path -LiteralPath (Join-Path $pair.deliveryPath 'releases/planhub/app-release.json')) -and (Test-Path -LiteralPath (Join-Path $pair.deliveryPath 'releases/leads/app-release.json'))) 'Multiple IDs must allow the portal and a child together'
    Check ($publishTestState.runtimePreflights -eq 0) 'Selective updates must skip the Windows runtime preflight'
    Put (Join-Path $fixture 'portal/config/apps.json') '{"groups":[]}'
    $publishTestState.failAssembly=$true
    Reject {& $publish -All -WithoutRuntime -Version assembly-fail -ConfigPath $config -NonInteractive}
    $failedBatch=$publishTestState.batchPath
    $failedBuild=Join-Path $failedBatch 'build/planhub-assembly-fail/index.html'
    $failedRelease=Join-Path $failedBatch 'releases/planhub-assembly-fail/app-release.json'
    Check ((Test-Path -LiteralPath $failedBuild) -and (Test-Path -LiteralPath $failedRelease)) 'Failed delivery must retain its build and validated application'
    $publishTestState.failAssembly=$false
    $all=& $publish -All -Version all-v3 -ConfigPath $config -NonInteractive
    Check (-not(Test-Path -LiteralPath $failedBatch)) 'A new delivery must clear the previous failed batch'
    Check (-not(Test-Path -LiteralPath $publishTestState.batchPath)) 'Complete delivery left its staging batch'
    Check ($publishTestState.deliveryArgs[1] -eq '--complete') 'Selection 0 must enforce a complete delivery package'
    Check (Test-Path -LiteralPath $all.deliveryPath -PathType Container) 'Selection 0 did not return a delivery folder'
    $publishedRelease=Assert-AppRelease (Join-Path $all.deliveryPath 'releases/planhub')
    Check ($publishedRelease.Manifest.version -eq 'all-v3') 'Delivery payload must remain valid after staging cleanup'
    Check ($publishTestState.deliveryArgs.Count -eq 8 -and $publishTestState.deliveryArgs[-1] -eq $config) 'Complete package did not receive the built releases and runtime executable'
    $preflights=$publishTestState.runtimePreflights
    function Read-Host {return '1'}
    function Start-Process {} # Suppress opening Explorer for the interactive fixture.
    & $publish -Version menu-v1 -ConfigPath $config
    Remove-Item Function:Read-Host,Function:Start-Process
    Check (-not(Test-Path -LiteralPath $publishTestState.batchPath)) 'Menu selection 1 left its staging batch'
    Check ($publishTestState.deliveryArgs[1] -eq '--complete' -and $publishTestState.deliveryArgs[2] -eq '--without-runtime') 'Menu selection 1 must build all applications without the Windows runtime'
    Check ($publishTestState.runtimePreflights -eq $preflights) 'Menu selection 1 should skip the Windows runtime preflight'
    $programOnly=& $publish -All -WithoutRuntime -Version all-code-v4 -ConfigPath $config -NonInteractive
    Check (-not(Test-Path -LiteralPath $publishTestState.batchPath)) 'Program-only delivery left its staging batch'
    Check ((Test-Path -LiteralPath (Join-Path $result.releasePath 'app-release.json')) -and (Test-Path -LiteralPath (Join-Path $fixture 'staging/build/planhub-test-v1/index.html'))) 'A full delivery removed standalone BuildOnly outputs'
    Check ($publishTestState.deliveryArgs[1] -eq '--complete' -and $publishTestState.deliveryArgs[2] -eq '--without-runtime') 'Program-only delivery must include the complete application set and omit Windows runtime'
    Check ($publishTestState.runtimePreflights -eq $preflights) 'Program-only update must skip the Windows runtime license preflight'
    Check (Test-Path -LiteralPath $programOnly.deliveryPath -PathType Container) 'Program-only update did not return a delivery folder'
    Check ($publishTestState.deliveryArgs.Count -eq 9 -and $publishTestState.deliveryArgs[-1] -eq $config) 'Program-only update lost its built release'
    Reject {& $publish -AppId planhub -WithoutRuntime -Version invalid-code -ConfigPath $config -NonInteractive}

    # Exercise Windows sharing violations with a real handle. Skip only the wall-clock delay.
    function Start-Sleep([int]$Milliseconds){$publishTestState.waited+=$Milliseconds}
    $publishTestState.lockNext=$true
    $busy=& $publish -All -WithoutRuntime -Version locked -ConfigPath $config -NonInteractive -WarningVariable cleanupWarnings
    $leftover=$publishTestState.batchPath
    Check ($publishTestState.waited -eq 30000) 'A persistent lock must stop retries after 30 seconds'
    Check ((Test-Path -LiteralPath $leftover) -and (Test-Path -LiteralPath $busy.deliveryPath)) 'A cleanup warning must preserve the completed delivery'
    Check (("$cleanupWarnings" -match '本次暂存目录未完全清理') -and ("$cleanupWarnings" -match 'config.json')) 'Cleanup failure must identify the locked file'

    $staging=Join-Path $fixture 'staging'
    $protectedName='batch-'+('b'*32)
    $configured=Join-Path $staging "$protectedName/releases/selected"
    Put (Join-Path $configured 'app-release.json') '{}'
    $localProfiles.custom.releasePath="staging/$protectedName/releases/selected"
    Write-AppReleaseJson $config @{applications=$localProfiles}
    $unrelated=Join-Path $staging 'batch-not-a-guid/notes.txt'
    Put $unrelated 'keep'
    $pending=Join-Path $staging ('batch-'+('c'*32)+'/pending.json')
    Put $pending '{"output":".planhub-partial-abcdef","destination":"planhub-20261215-010203-004"}'
    [void][IO.Directory]::CreateDirectory((Join-Path $fixture 'release/.planhub-partial-abcdef'))
    $publishTestState.waited=0
    function Start-Sleep([int]$Milliseconds){
        $publishTestState.waited+=$Milliseconds
        $publishTestState.held.Dispose()
    }
    & $publish -All -WithoutRuntime -Version retry-lock -ConfigPath $config -NonInteractive | Out-Null
    Remove-Item Function:Start-Sleep
    Check ($publishTestState.waited -eq 250 -and -not (Test-Path -LiteralPath $leftover)) 'A new delivery should retry and clear a previously locked file'
    Check ((Test-Path -LiteralPath $configured) -and (Test-Path -LiteralPath $pending) -and (Test-Path -LiteralPath $unrelated)) 'Configured inputs, recovery batches and unrelated directories must be preserved'
    Check (Test-Path -LiteralPath $busy.deliveryPath) 'History cleanup must not touch the previous delivery'
    function node { $global:LASTEXITCODE=1 }
    Reject {& $publish -All -Version docker-fail -ConfigPath $config -NonInteractive}
    $remainingBatches=@(Get-ChildItem -LiteralPath (Join-Path $fixture 'staging') -Directory -Filter 'batch-*')
    Check ($remainingBatches.Count -eq 3) 'Runtime preflight failure created unnecessary staging files'
    function node {throw 'Version check should reject before assembly'}
    $duplicateError=$null
    try {& $publish -All -WithoutRuntime -Version all-v3 -ConfigPath $config -NonInteractive} catch {$duplicateError=$_.Exception.Message}
    Check ($duplicateError -eq 'Some applications could not be packaged. See the summary above; this batch is incomplete.') 'Cleaning staging must preserve the existing delivery version guard'
    Write-Output ("Publishing checks passed: "+$publishTestState.checks)
} finally {
    if($publishTestState.held){$publishTestState.held.Dispose()}
    Remove-Item Function:node -ErrorAction SilentlyContinue
    Set-Location -LiteralPath $root
    $resolved=[IO.Path]::GetFullPath($scratch)
    $tempRoot=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\','/')
    if((Split-Path -Parent $resolved).TrimEnd('\','/') -ne $tempRoot -or (Split-Path -Leaf $resolved) -notmatch '^planhub-publish-test-[a-f0-9]{32}$'){throw 'Unexpected temporary fixture cleanup path'}
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
