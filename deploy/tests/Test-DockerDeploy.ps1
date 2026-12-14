#requires -Version 5.1
$ErrorActionPreference='Stop'
$root=Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$scratch=Join-Path ([IO.Path]::GetTempPath()) ('planhub-docker-deploy-test-'+[Guid]::NewGuid().ToString('N'))
$package=Join-Path $scratch 'delivery';[void][IO.Directory]::CreateDirectory($package)
function Save($File,$Value){[IO.File]::WriteAllText($File,($Value|ConvertTo-Json -Depth 50),(New-Object Text.UTF8Encoding($false)))}
function Put($File,$Value){[void][IO.Directory]::CreateDirectory((Split-Path -Parent $File));[IO.File]::WriteAllText($File,$Value)}
function Check($Value,$Message){if(-not $Value){throw $Message};$dockerTestState.checks++}
function Reject([scriptblock]$Action){$failed=$false;try{& $Action|Out-Null}catch{$failed=$true};Check $failed 'Expected safe failure'}
$dockerTestState=[pscustomobject]@{checks=0;calls=(New-Object Collections.Generic.List[string]);failHealth=$false;hasNetwork=$false;foreignRuntime=$false;images=@{}}
foreach($name in @('deploy.ps1','delivery-common.ps1','start-docker.cmd','stop-docker.cmd','runtime.example.json','prepare.cmd','build-docker.ps1','build-docker.cmd')){Copy-Item -LiteralPath (Join-Path $root ('deploy/docker/'+$name)) -Destination $package}
Put (Join-Path $package 'runtime/node/node.exe') 'fixture - never executed'
Put (Join-Path $package 'runtime/python/Lib/site-packages/sklearn/.libs/vcomp140.dll') 'fixture - never loaded'
Put (Join-Path $package 'README.md') 'fixture guide'
$fixtureBindings=@{planhub=@{type='static'};leads=@{type='static'};boutique=@{type='static'}}
Save (Join-Path $package 'bindings.json') $fixtureBindings
Save (Join-Path $package 'compose.json') @{name='planhub';services=@{}}
$images=@{}
foreach($id in @('network','planhub','leads','boutique')){
    Put (Join-Path $package ('docker/'+$id+'.Dockerfile')) 'FROM fixture - never built'
    $fingerprint=if($id -eq 'network'){'a'*64}else{'b'*64}
    $images[$id]=@{tag=('planhub/'+$id+':'+$fingerprint.Substring(0,32));fingerprint=$fingerprint;dockerfile=('docker/'+$id+'.Dockerfile')}
}
$hashes=@{}
foreach($file in Get-ChildItem -LiteralPath $package -Recurse -File){$hashes[$file.FullName.Substring($package.Length+1).Replace('\','/')]=(Get-FileHash -LiteralPath $file.FullName).Hash.ToLowerInvariant()}
$manifest=@{schemaVersion=2;platform='windows/amd64+linux/amd64';contractHash='fixture-contract';complete=$true;applications=@('planhub','leads','boutique');versions=@{planhub='v1';leads='v1';boutique='v1'};files=$hashes;images=$images}
Save (Join-Path $package 'delivery.json') $manifest
$entry=Join-Path $package 'deploy.ps1';$builder=Join-Path $package 'build-docker.ps1'
function New-SelectionFixture([string[]]$Ids,[string]$Version){
    $folder=Join-Path $scratch ('update-'+$Version)
    $update=$manifest.Clone()
    $update.complete=$false;$update.selective=$true;$update.runtimeMode='reuse'
    $update.applications=$Ids;$update.versions=@{};$update.images=@{network=$images.network};$update.files=@{}
    foreach($name in $manifest.files.Keys){
        if($name -match '^docker/(.+)\.Dockerfile$' -and $Matches[1] -ne 'network' -and $Matches[1] -notin $Ids){continue}
        $target=Join-Path $folder $name
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $target))
        Copy-Item -LiteralPath (Join-Path $package $name) -Destination $target
        $update.files[$name]=$manifest.files[$name]
    }
    foreach($id in $Ids){
        $update.versions[$id]=$Version
        $name="releases/$id/app-release.json"
        Put (Join-Path $folder $name) (@{appId=$id;version=$Version}|ConvertTo-Json)
        $update.files[$name]=(Get-FileHash -LiteralPath (Join-Path $folder $name)).Hash.ToLowerInvariant()
        $fingerprint=if($Version -eq 'v2'){'e'*64}else{'f'*64}
        $update.images[$id]=@{tag=('planhub/'+$id+':'+$fingerprint.Substring(0,32));fingerprint=$fingerprint;dockerfile=('docker/'+$id+'.Dockerfile')}
    }
    Save (Join-Path $folder 'delivery.json') $update
    return $folder
}
function docker {
    param([Parameter(ValueFromRemainingArguments=$true)][string[]]$Arguments)
    $line=$Arguments -join ' ';$dockerTestState.calls.Add($line);$global:LASTEXITCODE=0
    if($Arguments[0] -eq 'info'){return 'linux/x86_64'}
    if($Arguments[0] -eq 'compose' -and $Arguments[1] -eq 'version'){return '2.24.0'}
    if($Arguments[0] -eq 'ps'){if($dockerTestState.hasNetwork){return 'network-id'}else{return ''}}
    if($Arguments[0] -eq 'image' -and $Arguments[1] -eq 'ls'){
        $tag=$Arguments[-1].Substring('reference='.Length)
        if($dockerTestState.images.ContainsKey($tag)){return $dockerTestState.images[$tag].Id}
        return ''
    }
    if($Arguments[0] -eq 'inspect'){
        $owner=if($dockerTestState.foreignRuntime){'different-runtime'}else{$env:PLANHUB_RUNTIME}
        return ConvertTo-Json -Depth 10 -InputObject @(@{Config=@{Labels=@{'planhub.runtime'=$owner}};State=@{Running=$true};Image=('sha256:'+'c'*64)})
    }
    if($Arguments[0] -eq 'build'){
        $tag=$Arguments[[Array]::IndexOf($Arguments,'--tag')+1]
        $fingerprint=$Arguments[[Array]::IndexOf($Arguments,'--label')+1].Split('=')[1]
        $actualId=if($tag.StartsWith('planhub/network:')){'c'*64}else{'d'*64}
        $dockerTestState.images[$tag]=@{Id=('sha256:'+$actualId);Os='linux';Architecture='amd64';Config=@{Labels=@{'planhub.fingerprint'=$fingerprint}}}
        return
    }
    if($Arguments[0] -eq 'image' -and $Arguments[1] -eq 'inspect'){
        $tag=$Arguments[-1]
        if(-not $dockerTestState.images.ContainsKey($tag)){$global:LASTEXITCODE=1;return}
        return ConvertTo-Json -Depth 10 -InputObject @($dockerTestState.images[$tag])
    }
    if($line -match 'up -d'){
        if($dockerTestState.failHealth){$global:LASTEXITCODE=1}else{$dockerTestState.hasNetwork=$true}
    }
}
try{
    & $entry -Action Prepare
    $runtime=Join-Path $scratch 'planhub-runtime';$configFile=Join-Path $runtime 'config.json'
    $config=Get-Content -LiteralPath $configFile -Raw|ConvertFrom-Json
    Check ($config.proxySecret.Length -eq 64) 'Missing generated secret'
    Check ($config.accessAdmins -is [array] -and $config.accessAdmins.Count -eq 0) 'No automatic administrator on first install'
    Check ($config.appAccess -is [array] -and $config.appAccess.Count -eq 0) 'New installations must grant no apps before assignment'
    $secret=$config.proxySecret;& $entry -Action Prepare
    Check ((Get-Content -LiteralPath $configFile -Raw|ConvertFrom-Json).proxySecret -ceq $secret) 'Prepare rotated an existing secret'
    Check ($dockerTestState.calls.Count -eq 0) 'Preparing B data must not require Docker'
    Reject {& $entry -Action Start}
    $config.publicOrigin='https://portal.internal';Save $configFile $config
    Save (Join-Path $runtime 'native-direct.json') @{schemaVersion=1;mayBeRunning=$true}
    $dockerTestState.calls.Clear()
    Reject {& $entry -Action Start}
    Check ($dockerTestState.calls.Count -eq 0) 'Docker must not be called while direct local services may be running'
    Save (Join-Path $runtime 'native-direct.json') @{schemaVersion=1;mayBeRunning=$false}
    Reject {& $entry -Action Start}
    Check (($dockerTestState.calls|Where-Object {$_ -match ' stop |up -d'}).Count -eq 0) 'Missing build record touched services'
    $dockerTestState.calls.Clear();& $builder
    Check (($dockerTestState.calls|Where-Object {$_ -like 'build *'}).Count -eq 4) 'Colleague builder did not build the four fixture images'
    Check (($dockerTestState.calls -join '|') -notmatch ' stop |up -d|image load|image save') 'Building started or stopped services'
    $dockerTestState.calls.Clear();& $builder
    Check (($dockerTestState.calls|Where-Object {$_ -like 'build *'}).Count -eq 0) 'Existing immutable images were rebuilt'
    & $entry -Action Start
    $stateFile=Join-Path $runtime 'deployment-state.json'
    Check ((Get-Content -LiteralPath $stateFile -Raw|ConvertFrom-Json).running) 'No running deployment record'
    Check ((Get-Content -LiteralPath $stateFile -Raw|ConvertFrom-Json).versions.planhub -eq 'v1') 'No confirmed application version'
    Check ((Get-Content -LiteralPath (Join-Path $runtime 'deployment-active.json') -Raw|ConvertFrom-Json).mayBeRunning) 'Startup did not mark possible writers before success'
    Check (($dockerTestState.calls|Where-Object {$_ -match 'up -d --wait --wait-timeout 180$'}).Count -eq 1) 'Start did not wait for health'
    # Selection 1 contains all applications but no Windows runtime. Docker tools
    # must work directly, without locating or executing an old Windows runtime.
    $runtimePayload=[IO.Path]::GetFullPath((Join-Path $package 'runtime'))
    if(-not $runtimePayload.StartsWith($package+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Unexpected fixture runtime path'}
    Remove-Item -LiteralPath $runtimePayload -Recurse -Force
    foreach($name in @($manifest.files.Keys | Where-Object { $_.StartsWith('runtime/') })){
        $manifest.files.Remove($name)
    }
    $manifest.runtimeMode='reuse';Save (Join-Path $package 'delivery.json') $manifest
    $dockerTestState.calls.Clear();& $entry -Action Prepare
    Check ($dockerTestState.calls.Count -eq 0) 'Program-only preparation called Docker'
    Check ((Get-Content -LiteralPath $configFile -Raw|ConvertFrom-Json).proxySecret -ceq $secret) 'Program-only preparation changed the persistent configuration'
    & $builder;& $entry -Action Start
    Check (-not(Test-Path -LiteralPath $runtimePayload)) 'Docker tooling recreated a Windows runtime'
    Check (($dockerTestState.calls|Where-Object {$_ -match 'up -d --wait --wait-timeout 180$'}).Count -eq 1) 'Program-only complete delivery did not start the full stack'
    # Selection 2 is a Docker update, never a source of initial configuration.
    $folder=New-SelectionFixture @('leads') 'v2'
    $entry=Join-Path $folder 'deploy.ps1';$builder=Join-Path $folder 'build-docker.ps1'
    $emptyRuntime=Join-Path $scratch 'not-installed';$dockerTestState.calls.Clear()
    Reject {& $entry -Action Prepare -RuntimeDirectory $emptyRuntime}
    Reject {& $builder -RuntimeDirectory $emptyRuntime}
    Reject {& $entry -Action Start -RuntimeDirectory $emptyRuntime}
    Check (-not (Test-Path -LiteralPath $emptyRuntime) -and $dockerTestState.calls.Count -eq 0) 'Selective first install touched the runtime or Docker'
    Reject {& $entry -Action Prepare}
    & $builder;& $entry -Action Start
    Check (@($dockerTestState.calls|Where-Object {$_ -like 'build *'}).Count -eq 1) 'Selective build included other images'
    Check (@($dockerTestState.calls|Where-Object {$_ -match ' stop |up -d'}).Count -eq 2 -and ($dockerTestState.calls -match ' stop leads$') -and ($dockerTestState.calls -match 'up -d --no-deps --wait --wait-timeout 180 leads$')) 'Single update changed unrelated services'
    $installed=Get-Content -LiteralPath $stateFile -Raw|ConvertFrom-Json
    Check ($installed.versions.leads -eq 'v2' -and $installed.versions.planhub -eq 'v1' -and $installed.versions.boutique -eq 'v1') 'Single update lost previous versions'
    $folder=New-SelectionFixture @('planhub','boutique') 'v3'
    $entry=Join-Path $folder 'deploy.ps1';$builder=Join-Path $folder 'build-docker.ps1'
    $dockerTestState.calls.Clear();& $builder
    Check (@($dockerTestState.calls|Where-Object {$_ -like 'build *'}).Count -eq 2) 'Multi-app update built the wrong image set'
    $before=[IO.File]::ReadAllText($stateFile)
    foreach($field in @('running','configHash','contractHash','applications','versions')){
        $invalid=$before|ConvertFrom-Json
        $invalid.$field=switch($field){'running'{$false} 'applications'{@('planhub','leads')} 'versions'{@{planhub='v1';boutique='v1'}} default{'changed'}}
        Save $stateFile $invalid
        if($field -in @('running','configHash','contractHash')){Reject {& $builder}}
        Reject {& $entry -Action Start}
    }
    [IO.File]::WriteAllText($stateFile,$before)
    $dockerTestState.hasNetwork=$false;Reject {& $entry -Action Start};$dockerTestState.hasNetwork=$true
    Check (-not ($dockerTestState.calls -match ' stop |up -d')) 'An invalid base installation stopped running applications'
    $dockerTestState.failHealth=$true;Reject {& $entry -Action Start};$dockerTestState.failHealth=$false
    Check ([IO.File]::ReadAllText($stateFile) -ceq $before) 'Failed selective health checks changed the version receipt'
    $dockerTestState.calls.Clear();& $entry -Action Start
    Check (@($dockerTestState.calls|Where-Object {$_ -match ' stop |up -d'}).Count -eq 2 -and ($dockerTestState.calls -match ' stop planhub boutique$') -and ($dockerTestState.calls -match 'up -d --no-deps --wait --wait-timeout 180 planhub boutique$')) 'Multi-app update changed unrelated services'
    $installed=Get-Content -LiteralPath $stateFile -Raw|ConvertFrom-Json
    Check (($installed.applications -join ',') -eq 'planhub,leads,boutique' -and $installed.versions.planhub -eq 'v3' -and $installed.versions.leads -eq 'v2' -and $installed.versions.boutique -eq 'v3') 'Multi-app update lost previous versions'
    $entry=Join-Path $package 'deploy.ps1';$builder=Join-Path $package 'build-docker.ps1'
    $manifest.complete=$false;Save (Join-Path $package 'delivery.json') $manifest;$dockerTestState.calls.Clear()
    Reject {& $entry -Action Prepare};Reject {& $builder}
    Check ($dockerTestState.calls.Count -eq 0) 'Invalid partial runtime reuse touched Docker'
    $manifest.runtimeMode='none';Save (Join-Path $package 'delivery.json') $manifest
    & $entry -Action Prepare
    $manifest.complete=$true;$manifest.runtimeMode='unknown';Save (Join-Path $package 'delivery.json') $manifest
    Reject {& $entry -Action Prepare}
    $manifest.runtimeMode='reuse'
    Put (Join-Path $package 'runtime/node/node.exe') 'fixture - never executed'
    $manifest.files['runtime/node/node.exe']=(Get-FileHash -LiteralPath (Join-Path $package 'runtime/node/node.exe')).Hash.ToLowerInvariant()
    Save (Join-Path $package 'delivery.json') $manifest
    Reject {& $entry -Action Prepare}
    Check ($dockerTestState.calls.Count -eq 0) 'Program-only package containing a Windows runtime touched Docker'
    # Old schema-2 folders omit runtimeMode and still mean runtime included.
    [void]$manifest.Remove('runtimeMode');Save (Join-Path $package 'delivery.json') $manifest
    & $builder;& $entry -Action Start
    $before=[IO.File]::ReadAllText($stateFile);$dockerTestState.failHealth=$true
    Reject {& $entry -Action Start}
    Check ([IO.File]::ReadAllText($stateFile) -ceq $before) 'Failed health was recorded as successful'
    $dockerTestState.failHealth=$false;$dockerTestState.calls.Clear()
    [IO.File]::AppendAllText((Join-Path $package 'bindings.json'),'corruption')
    Reject {& $entry -Action Start}
    Check ($dockerTestState.calls.Count -eq 0) 'Corrupt package touched running services'
    Save (Join-Path $package 'bindings.json') $fixtureBindings
    Put (Join-Path $package 'extra.txt') 'undeclared';Reject {& $entry -Action Prepare};Remove-Item -LiteralPath (Join-Path $package 'extra.txt')
    $legacy=$manifest.Clone();$legacy.complete=$false;$legacy.applications=@('planhub');$legacy.versions=@{planhub='v1'};$legacy.images=@{network=$images.network;planhub=$images.planhub}
    Save (Join-Path $package 'delivery.json') $legacy
    & $builder;$dockerTestState.calls.Clear();& $entry -Action Start
    Check (($dockerTestState.calls|Where-Object {$_ -match 'up -d --no-deps --wait --wait-timeout 180 planhub$'}).Count -eq 1) 'Partial update did not target only the selected app'
    Check (($dockerTestState.calls|Where-Object {$_ -match 'stop network'}).Count -eq 0) 'Partial update stopped the shared network'
    $dockerTestState.foreignRuntime=$true;$dockerTestState.calls.Clear()
    Reject {& $entry -Action Start}
    Check (($dockerTestState.calls|Where-Object {$_ -match ' stop '}).Count -eq 0) 'Foreign runtime was changed'
    $dockerTestState.foreignRuntime=$false
    $config.publicOrigin='https://changed.internal';Save $configFile $config;$dockerTestState.calls.Clear()
    Reject {& $entry -Action Start}
    Check (($dockerTestState.calls|Where-Object {$_ -match ' stop '}).Count -eq 0) 'Changed runtime configuration applied to one app'
    $manifest.complete=$true;Save (Join-Path $package 'delivery.json') $manifest
    & $entry -Action Stop
    Check (-not (Get-Content -LiteralPath $stateFile -Raw|ConvertFrom-Json).running) 'Full stop did not release source for native snapshot'
    Check (-not (Get-Content -LiteralPath (Join-Path $runtime 'deployment-active.json') -Raw|ConvertFrom-Json).mayBeRunning) 'Full stop did not release conservative active marker'
    Check (($dockerTestState.calls|Where-Object {$_ -eq 'stop network-id'}).Count -ge 1) 'Full stop did not stop all verified owned containers'
    $tag=$manifest.images.planhub.tag;$dockerTestState.images[$tag].Config.Labels.'planhub.fingerprint'='bad'
    Reject {& $builder}
    Check (($dockerTestState.calls -join '|') -notmatch 'down|--remove-orphans|volume rm|image load') 'Deployment removed data or loaded nonexistent archive'
    Write-Output ('Docker material/deployment checks passed: '+$dockerTestState.checks)
}finally{
    Remove-Item Function:docker -ErrorAction SilentlyContinue
    $resolved=[IO.Path]::GetFullPath($scratch);$tempRoot=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\','/')
    if((Split-Path -Parent $resolved).TrimEnd('\','/') -ne $tempRoot -or (Split-Path -Leaf $resolved) -notmatch '^planhub-docker-deploy-test-[a-f0-9]{32}$'){throw 'Unexpected temporary cleanup path'}
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
