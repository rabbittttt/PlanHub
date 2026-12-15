#requires -Version 5.1
[CmdletBinding()]
param(
    [ValidateSet('Validate','Prepare','Start','Stop','Status','Logs')][string]$Action='Start',
    [string]$AppId='',
    [string]$RuntimeDirectory=''
)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'delivery-common.ps1')
$package=(Get-Item -LiteralPath $PSScriptRoot).FullName
if($Action -in @('Prepare','Start','Stop')){Write-Host '正在校验发布包清单和程序文件…'}
$manifest=Read-Delivery $package
if($Action -eq 'Validate'){return $manifest}
$selective=$null -ne $manifest.PSObject.Properties['selective'] -and $manifest.selective
if($selective -and $Action -eq 'Prepare'){throw '选择更新包不能初始化运行目录。首次部署请使用 0 或 1 整套包，已运行的 Docker 直接使用 build-docker.cmd 和 start-docker.cmd。'}
$runtime=Get-DeliveryRuntime $package $RuntimeDirectory
if($selective -and -not (Test-Path -LiteralPath (Join-Path $runtime 'config.json') -PathType Leaf)){throw '选择更新包需要已运行的整套 Docker 服务。首次部署请使用 0 或 1 整套包。'}
if($Action -in @('Prepare','Start','Stop')){Write-Host ('发布包校验通过，正在核对运行目录：'+$runtime)}
function New-Secret {
    $bytes=New-Object byte[] 32;$rng=[Security.Cryptography.RandomNumberGenerator]::Create()
    try{$rng.GetBytes($bytes)}finally{$rng.Dispose()}
    return [BitConverter]::ToString($bytes).Replace('-','').ToLowerInvariant()
}
function Private-Path([string]$Value){
    if(-not $Value -or $Value -match '[\\:]' -or $Value.StartsWith('/') -or @($Value.Split('/')|Where-Object {-not $_ -or $_.StartsWith('.')}).Count){throw 'Runtime paths must stay below the external runtime directory.'}
    $result=Join-Path $runtime $Value;Assert-DeliveryNoLink $result;return $result
}
[void][IO.Directory]::CreateDirectory($runtime)
$lock=$null
try {
    $lockFile=Join-Path $runtime 'deployment.lock';Assert-DeliveryNoLink $lockFile
    try{$lock=[IO.File]::Open($lockFile,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)}catch{throw 'Another command is using this runtime. Wait for it to finish.'}
    $nativeMarker=Join-Path $runtime 'native-direct.json';Assert-DeliveryNoLink $nativeMarker
    if($Action -eq 'Start' -and (Test-Path -LiteralPath $nativeMarker)){
        $native=Get-Content -LiteralPath $nativeMarker -Raw -Encoding UTF8|ConvertFrom-Json
        if($native.mayBeRunning -cne $false){throw 'Run stop-preview.cmd before starting Docker against the same data.'}
    }
    $configFile=Join-Path $runtime 'config.json';Assert-DeliveryNoLink $configFile
    if(-not(Test-Path -LiteralPath $configFile)){
        if($Action -ne 'Prepare'){throw 'Run prepare.cmd and supply the application data first.'}
        $config=Get-Content -LiteralPath (Join-Path $package 'runtime.example.json') -Raw -Encoding UTF8|ConvertFrom-Json
        $config.proxySecret=New-Secret;$config.sopSecret=New-Secret;$config.vehicleSecret=New-Secret
        Write-DeliveryJson $configFile $config
    }
    $config=ConvertFrom-DeliveryJson (Get-Content -LiteralPath $configFile -Raw -Encoding UTF8) $configFile
    if($null -ne $config.PSObject.Properties['preview']){throw 'Preview snapshots cannot be used for formal deployment.'}
    foreach($name in @('sharedDirectory','quicklookSourceBase')){$null=Private-Path $config.$name}
    $databaseDirectory=if($null -ne $config.PSObject.Properties['databaseDirectory']){[string]$config.databaseDirectory}else{'data'}
    $null=Private-Path $databaseDirectory
    if($Action -in @('Prepare','Start')){
        $accessFile=Private-Path ($databaseDirectory+'/planhub/access.json')
        $hasAdmins=$null -ne $config.PSObject.Properties['accessAdmins'] -and $config.accessAdmins -is [array] -and $config.accessAdmins.Count -gt 0
        if($hasAdmins){
            Write-Host '管理员可从工作台左下角的权限管理设置管理员和应用权限。'
        }elseif(Test-Path -LiteralPath $accessFile -PathType Leaf){
            Write-Host ('将使用已保存的权限名单。如果名单中没有管理员，请在以下文件中设置初始 accessAdmins：'+$configFile)
        }elseif($null -eq $config.PSObject.Properties['appAccess']){
            Write-Warning ('旧配置向网关放行的所有账号开放全部应用。请按 README.md 设置 accessAdmins：'+$configFile)
        }elseif($config.appAccess -is [array] -and $config.appAccess.Count -eq 0){
            Write-Warning ('尚未授权任何应用。请按 README.md 在此文件中指定 accessAdmins：'+$configFile)
        }
    }
    if($Action -eq 'Prepare'){
        foreach($dir in @('config','logs',$databaseDirectory,($config.sharedDirectory+'/原始销量'))){
            [void][IO.Directory]::CreateDirectory((Private-Path $dir))
        }
        $bindings=ConvertFrom-DeliveryJson (Get-Content -LiteralPath (Join-Path $package 'bindings.json') -Raw -Encoding UTF8) 'bindings.json'
        foreach($id in $manifest.applications){
            $binding=$bindings.PSObject.Properties[$id].Value
            if($binding.type -ne 'service'){continue}
            $relative=$databaseDirectory+'/'+$id
            if($null -eq $config.PSObject.Properties['databaseDirectory'] -and $null -ne $binding.PSObject.Properties['sharedDataDirectory']){
                $null=Private-Path $binding.sharedDataDirectory
                $relative=$config.sharedDirectory+'/'+$binding.sharedDataDirectory
            }
            [void][IO.Directory]::CreateDirectory((Private-Path $relative))
        }
        Write-Host ('数据目录已准备好：'+$runtime)
        Write-Host ('共享文件目录：'+(Join-Path $runtime $config.sharedDirectory))
        Write-Host ('应用数据根目录：'+(Join-Path $runtime $databaseDirectory))
        if($manifest.complete){
            Write-Host '试运行账号请用 whoami 查看，按 README.md 的“按账号分配应用”指定管理员后双击 preview.cmd。'
        }
        return
    }
    if($AppId -and $AppId -notin $manifest.applications){throw 'AppId is not included in this delivery.'}
    $selected=if($AppId){@($AppId)}else{@($manifest.applications)}
    $wholeStack=$manifest.complete -and -not $AppId
    if($Action -eq 'Start'){
        $origin=[Uri]$config.publicOrigin
        if($config.schemaVersion -ne 1 -or $origin.Scheme -notin @('http','https') -or -not $origin.Authority -or $origin.UserInfo -or $origin.Query -or $origin.Fragment -or $origin.AbsolutePath -ne '/' -or $config.publicOrigin.EndsWith('/') -or $origin.Host.EndsWith('.invalid')){throw ('Set the real company publicOrigin in '+$configFile+' without a path or trailing slash.')}
        foreach($name in @('proxySecret','sopSecret','vehicleSecret')){if($config.$name -cnotmatch '^[A-Za-z0-9_-]{32,}$'){throw ('Invalid external secret: '+$name)}}
    }
    if($config.port -isnot [int] -or $config.port -lt 1 -or $config.port -gt 65535){throw 'Invalid public port.'}
    $listen=$null;if(-not [Net.IPAddress]::TryParse($config.listenAddress,[ref]$listen)){throw 'listenAddress must be an IP address.'}
    if($Action -in @('Start','Stop')){Write-Host '正在检查 Docker 引擎、Compose 配置和已有容器归属…'}
    Assert-DeliveryDocker
    $env:PLANHUB_RUNTIME=$runtime.Replace('\','/');$env:PLANHUB_PORT=[string]$config.port;$env:PLANHUB_BIND=[string]$config.listenAddress
    $compose=@('compose','--project-name','planhub','--file',(Join-Path $package 'compose.json'))
    Invoke-DeliveryDocker -Arguments ($compose+@('config','--quiet'))
    $existingIds=Invoke-DeliveryDocker -Arguments @('ps','-aq','--filter','label=com.docker.compose.project=planhub') -Capture
    foreach($existingId in @($existingIds -split "\n"|Where-Object {$_})){
        $existing=@(ConvertFrom-DeliveryJson (Invoke-DeliveryDocker -Arguments @('inspect',$existingId) -Capture) 'docker inspect')[0]
        if($null -eq $existing.Config.Labels.PSObject.Properties['planhub.runtime'] -or $existing.Config.Labels.'planhub.runtime' -cne $env:PLANHUB_RUNTIME){throw 'Compose project contains containers owned by another runtime.'}
    }
    $stateFile=Join-Path $runtime 'deployment-state.json';Assert-DeliveryNoLink $stateFile
    $activeFile=Join-Path $runtime 'deployment-active.json';Assert-DeliveryNoLink $activeFile
    if($Action -eq 'Status'){Invoke-DeliveryDocker -Arguments ($compose+@('ps','-a'));return}
    if($Action -eq 'Logs'){Invoke-DeliveryDocker -Arguments ($compose+@('logs','--tail','100')+$selected);return}
    if($Action -eq 'Stop'){
        Write-Host ('正在停止服务：'+($selected -join ', '))
        Invoke-DeliveryDocker -Arguments ($compose+@('stop')+$selected)
        if($wholeStack){
            Invoke-DeliveryDocker -Arguments ($compose+@('stop','network'))
            # Older complete folders can coexist with a later installed app set.
            # Every project container above has already passed the runtime ownership check.
            $ownedIds=@($existingIds -split "\n"|Where-Object {$_})
            if($ownedIds.Count){Invoke-DeliveryDocker -Arguments (@('stop')+$ownedIds)}
            if(Test-Path -LiteralPath $stateFile){$state=Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8|ConvertFrom-Json;$state|Add-Member -Force -NotePropertyName running -NotePropertyValue $false;Write-DeliveryJson $stateFile $state}
            Write-DeliveryJson $activeFile ([ordered]@{schemaVersion=1;mayBeRunning=$false;updatedAt=[DateTime]::UtcNow.ToString('o')})
        }
        Write-Host 'Selected services stopped. Persistent data retained.'
        return
    }
    $deliveryHash=(Get-FileHash -LiteralPath (Join-Path $package 'delivery.json')).Hash.ToLowerInvariant()
    Write-Host '正在核对本次交付的构建记录和本机镜像…'
    $buildFile=Join-Path $runtime ('docker-images/'+$deliveryHash+'.json');Assert-DeliveryNoLink $buildFile
    if(-not(Test-Path -LiteralPath $buildFile -PathType Leaf)){throw 'The deployment colleague must run build-docker.cmd successfully before start-docker.cmd.'}
    $build=Get-Content -LiteralPath $buildFile -Raw -Encoding UTF8|ConvertFrom-Json
    if($build.schemaVersion -ne 1 -or $build.deliveryHash -cne $deliveryHash -or @($build.images.PSObject.Properties).Count -ne @($manifest.images.PSObject.Properties).Count){throw 'Docker build record does not match this delivery.'}
    foreach($entry in $manifest.images.PSObject.Properties){
        $image=$entry.Value;$built=$build.images.PSObject.Properties[$entry.Name]
        if($null -eq $built -or $built.Value.tag -cne $image.tag -or $built.Value.fingerprint -cne $image.fingerprint){throw 'Docker build record has different image content.'}
        $actual=@(ConvertFrom-DeliveryJson (Invoke-DeliveryDocker -Arguments @('image','inspect',$image.tag) -Capture) 'docker image inspect')[0]
        if($actual.Id -cne $built.Value.id -or $actual.Config.Labels.'planhub.fingerprint' -cne $image.fingerprint -or $actual.Os -cne 'linux' -or $actual.Architecture -cne 'amd64'){throw 'Docker image differs from the successful build. Run build-docker.cmd again.'}
    }
    $configHash=(Get-FileHash -LiteralPath $configFile).Hash
    $state=$null;if(Test-Path -LiteralPath $stateFile){$state=Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8|ConvertFrom-Json}
    if(-not $wholeStack){
        if($null -eq $state -or $state.running -isnot [bool] -or -not $state.running){throw 'First deployment requires all applications (selection 0 or 1 on A).'}
        if($state.configHash -cne $configHash -or $state.contractHash -cne $manifest.contractHash){throw 'Runtime configuration or startup contracts changed. Use a complete package.'}
        if($selective){
            $bindings=ConvertFrom-DeliveryJson (Get-Content -LiteralPath (Join-Path $package 'bindings.json') -Raw -Encoding UTF8) 'bindings.json'
            $expected=@($bindings.PSObject.Properties.Name)
            if(@($state.applications).Count -ne $expected.Count -or @($expected|Where-Object {$_ -cnotin $state.applications}).Count){throw 'Installed applications differ. Use a complete package.'}
            if(-not $state.PSObject.Properties['versions'] -or @($expected|Where-Object {-not $state.versions.PSObject.Properties[$_] -or -not $state.versions.$_}).Count){throw 'Installed versions are incomplete. Use a complete package.'}
        }
        $networkId=Invoke-DeliveryDocker -Arguments @('ps','-aq','--filter','label=com.docker.compose.project=planhub','--filter','label=com.docker.compose.service=network') -Capture
        if(-not $networkId){throw 'The shared network service is not running. Use a complete package.'}
        $network=@(ConvertFrom-DeliveryJson (Invoke-DeliveryDocker -Arguments @('inspect',$networkId) -Capture) 'docker inspect')[0]
        if(-not $network.State.Running -or $network.Image -cne $build.images.network.id){throw 'Network runtime changed or is stopped. Use a complete package.'}
    }
    if($wholeStack -and $null -ne $state -and @($state.applications|Where-Object {$_ -notin $manifest.applications}).Count){throw 'Removing an installed application requires an explicit retirement procedure.'}
    # Image, ownership and configuration checks finish before any service is stopped.
    # This conservative marker survives an interrupted first startup, before a success record exists.
    Write-DeliveryJson $activeFile ([ordered]@{schemaVersion=1;mayBeRunning=$true;updatedAt=[DateTime]::UtcNow.ToString('o')})
    Write-Host ('启动前检查通过，正在停止已有服务：'+($selected -join ', '))
    Invoke-DeliveryDocker -Arguments ($compose+@('stop')+$selected)
    try{
        Write-Host '正在切换容器并等待 Compose 健康检查…'
        if($wholeStack){
            Invoke-DeliveryDocker -Arguments ($compose+@('stop','network'))
            Invoke-DeliveryDocker -Arguments ($compose+@('up','-d','--wait','--wait-timeout','180'))
        }else{Invoke-DeliveryDocker -Arguments ($compose+@('up','-d','--no-deps','--wait','--wait-timeout','180')+$selected)}
    }catch{
        $stopArguments=$compose+@('stop')+$selected;& docker @stopArguments|Out-Host
        throw
    }
    Invoke-DeliveryDocker -Arguments ($compose+@('ps'))
    $installed=if($wholeStack){@($manifest.applications)}else{@($state.applications)+$selected|Select-Object -Unique}
    # Partial updates keep the last verified version of each untouched service.
    $confirmed=[ordered]@{}
    if(-not $wholeStack -and $state.PSObject.Properties['versions']){
        foreach($item in $state.versions.PSObject.Properties){$confirmed[$item.Name]=$item.Value}
    }
    foreach($id in $selected){$confirmed[$id]=$manifest.versions.$id}
    Write-DeliveryJson $stateFile ([ordered]@{running=$true;versions=$confirmed;lastDeliveryHash=$deliveryHash;configHash=$configHash;contractHash=$manifest.contractHash;applications=@($installed);lastDelivery=$package;updatedAt=[DateTime]::UtcNow.ToString('o')})
    Write-Host 'Containers are healthy. Finish the company gateway connection and browser acceptance.'
    Write-Host ('Public URL: '+$config.publicOrigin)
}finally{if($null -ne $lock){$lock.Dispose()}}
