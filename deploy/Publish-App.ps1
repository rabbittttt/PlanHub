#requires -Version 5.1
[CmdletBinding()]
param(
    [string]$AppId='',
    [string]$Version='',
    [string]$ReleasePath='',
    [string]$ConfigPath='',
    [ValidateSet('','Package')][string]$Action='',
    [switch]$NonInteractive,
    [switch]$All,
    [switch]$WithoutRuntime,
    [switch]$ShowProfiles,
    [switch]$BuildOnly,
    [string]$AppIds
)
$ErrorActionPreference='Stop'
$selective=$PSBoundParameters.ContainsKey('AppIds')
if($selective -and ($All -or $BuildOnly -or $ShowProfiles)){throw '-AppIds 不能与 -All、-BuildOnly 或 -ShowProfiles 同时使用。'}
if($BuildOnly -and (-not $AppId -or $All -or $WithoutRuntime)){throw 'BuildOnly stages one application and cannot create a delivery.'}
if(($AppId -or $ReleasePath) -and -not $BuildOnly){throw '指定应用打包请选 2 或使用 -AppIds。-AppId 和 -ReleasePath 仅用于 -BuildOnly。'}
. (Join-Path $PSScriptRoot 'Publish.Common.ps1')
$root=Split-Path -Parent $PSScriptRoot
$stagingRoot=Join-Path $root 'staging'
Set-Location -LiteralPath $root
$defaultPath=Join-Path $PSScriptRoot 'publish.example.json'
$defaults=Get-Content -LiteralPath $defaultPath -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $ConfigPath) {
    $ConfigPath=Join-Path $root 'config.local/publish.json'
    if(-not(Test-Path -LiteralPath $ConfigPath)){$ConfigPath=$defaultPath}
}
$ConfigPath=Resolve-PublishPath $ConfigPath $root
$config=if($ConfigPath -eq $defaultPath){$null}else{Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json}
$defaultPython=Get-PublishValue $defaults 'runtimePython' '../.venv/Scripts/python.exe'
$runtimePython=Resolve-PublishPath ([string](Get-PublishValue $config 'runtimePython' $defaultPython)) $root
$registry=Get-Content -LiteralPath (Join-Path $root 'portal/config/apps.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$apps=@([pscustomobject]@{id='planhub';name='计划工作台门户'})
$apps+=@($registry.groups | ForEach-Object {$_.apps} | Where-Object {$_.enabled})
function Resolve-AppProfile([string]$Id) {
    $localProfile=Get-PublishValue (Get-PublishValue $config 'applications') $Id
    $template=Get-PublishValue $defaults.applications $Id
    # A wizard-generated binding alone inherits the tracked build command.
    if($null -eq $localProfile -or @($localProfile.PSObject.Properties | Where-Object {$_.Name -ne 'binding'}).Count -eq 0){return $template}
    $copiedStatic=(Get-PublishValue $localProfile 'kind') -eq 'static' -and @(
        $localProfile.PSObject.Properties | Where-Object { $_.Name -notin @('kind','businessSourceConfirmed') }
    ).Count -eq 0
    if($copiedStatic -and (Get-PublishValue $template 'kind') -in @('release','payload')){return $template}
    return $localProfile
}
function Resolve-OrderiqBuildProfile($Profile,$Template) {
    # Only adapt the two previously shipped layouts. Keep private builders and paths intact.
    $builder=Get-PublishValue $Profile 'build'
    $source=Get-PublishValue $Profile 'sourceRoot'
    if(-not $Template -or -not $builder -or -not $source){return $Profile}
    $params=@(Get-PublishValue $builder 'args')
    if($params.Count -ne 4 -or $params[0] -cne '-B' -or $params[2] -cne '--output' -or $params[3] -cne '{output}'){return $Profile}
    $scriptPath=([string]$params[1]).Replace('\','/')
    if($scriptPath -notin @('generate_html/package_release.py','package_release.py')){return $Profile}
    $project=Resolve-PublishPath $Template.sourceRoot $root
    $knownRoots=@($project,(Join-Path $project 'scripts'))
    $sourcePath=Resolve-PublishPath $source $root
    $cwd=Resolve-PublishPath (Get-PublishValue $builder 'cwd' $source) $root
    if($sourcePath -notin $knownRoots -or $cwd -notin $knownRoots){return $Profile}
    if(-not (Test-Path -LiteralPath (Join-Path $project 'package_release.py') -PathType Leaf) -or
       -not (Test-Path -LiteralPath (Join-Path $project 'server.py') -PathType Leaf)){
        if($scriptPath -eq 'generate_html/package_release.py' -and (Test-Path -LiteralPath (Join-Path $cwd $scriptPath) -PathType Leaf)){return $Profile}
        throw "订单分析源码不完整。请确认 $project 下直接包含 package_release.py 和 server.py，并核对 config.local/publish.json 的 applications.orderiq。"
    }
    if($sourcePath -eq $project -and $cwd -eq $project -and $scriptPath -eq 'package_release.py'){return $Profile}
    $effective=$Profile.PSObject.Copy()
    $effective.build=$builder.PSObject.Copy()
    $effective.sourceRoot=$Template.sourceRoot
    if($builder.PSObject.Properties['cwd']){$effective.build.cwd=$Template.sourceRoot}
    $effective.build.args=$Template.build.args
    Write-Host "订单分析检测到旧版默认路径，本次从 $project 运行 package_release.py，未修改本机配置。"
    return $effective
}
if($ShowProfiles){
    foreach($app in $apps){
        $effective=Resolve-AppProfile $app.id
        $template=Get-PublishValue $defaults.applications $app.id
        $localProfile=Get-PublishValue (Get-PublishValue $config 'applications') $app.id
        $origin=if($null -eq $effective){'未指定'}elseif([object]::ReferenceEquals($effective,$template)){'模板'}else{'本机'}
        $fields=@()
        if($null -ne $localProfile){
            foreach($field in $localProfile.PSObject.Properties){
                $original=Get-PublishValue $template $field.Name
                if((ConvertTo-Json -InputObject $field.Value -Depth 32 -Compress) -cne (ConvertTo-Json -InputObject $original -Depth 32 -Compress)){$fields+=$field.Name}
            }
        }
        [pscustomobject]@{appId=$app.id;buildSource=$origin;localDifferences=($fields -join ', ')}
    }
    return
}
function Get-PublishBatches {
    Assert-NoReparsePoint $stagingRoot
    Get-ChildItem -LiteralPath $stagingRoot -Directory -Force -Filter 'batch-*' |
        Where-Object { $_.Name -cmatch '^batch-[a-f0-9]{32}\z' -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) }
}
function Get-PendingDelivery {
    if(-not (Test-Path -LiteralPath $stagingRoot -PathType Container)){return}
    $batches=Get-PublishBatches | Sort-Object LastWriteTimeUtc -Descending
    foreach($batch in $batches){
        $record=Join-Path $batch.FullName 'pending.json'
        try {
            if(-not (Test-Path -LiteralPath $record -PathType Leaf)){continue}
            Assert-NoReparsePoint $record
            $pending=Get-Content -LiteralPath $record -Raw -Encoding UTF8 | ConvertFrom-Json
            if($pending.output -cnotmatch '^\.planhub-partial-[a-zA-Z0-9]{6}$' -or $pending.destination -cnotmatch '^planhub-\d{8}-\d{6}-\d{3}$'){continue}
            $destination=Join-Path $root ('release/'+$pending.destination)
            if((Test-Path -LiteralPath $destination) -or -not (Test-Path -LiteralPath (Join-Path $root ('release/'+$pending.output)) -PathType Container)){continue}
            return [pscustomobject]@{batchId=$batch.Name.Substring(6);destination=$destination}
        } catch {Write-Warning ('无法读取上次打包记录 '+$record)}
    }
}
$resume=$null
$batchApps=$apps
if (-not $BuildOnly -and -not $All -and -not $selective) {
    if($NonInteractive){throw 'Use -All to package all applications or -AppIds to select applications.'}
    Write-Host '0. 打包全部应用及 Windows 运行环境（首次交付选此项）'
    Write-Host '1. 打包全部应用，仅程序（B 复用旧完整包的运行环境）'
    Write-Host '2. 只打包选定应用（可多选，B 保留其他应用和运行环境）'
    $pending=Get-PendingDelivery
    if($pending){
        Write-Host ('R. 重新校验并完成上次改名失败的包（不包含之后的代码修改） '+$pending.destination)
        Write-Host '输入 0、1、2 或 R，然后按回车。'
    }else{Write-Host '输入 0、1 或 2，然后按回车。'}
    $selected=Read-Host
    if($pending -and $selected -eq 'R'){$resume=$pending}
    elseif($selected -notin @('0','1','2')){throw '请输入 0、1 或 2。'}
    $selective=$selected -eq '2'
    $All=-not $selective -and -not $resume
    $WithoutRuntime=$selected -eq '1'
}
if($selective){
    $WithoutRuntime=$true
    $byNumber=-not $PSBoundParameters.ContainsKey('AppIds')
    if($byNumber){
        Write-Host '请选择要更新的应用。首次交付或增删入口时请打包全部应用。'
        $idByNumber=@{}
        for($i=0;$i -lt $apps.Count;$i++){
            $idByNumber[[string]($i+1)]=$apps[$i].id
            Write-Host ('{0}. {1} ({2})' -f ($i+1),$apps[$i].name,$apps[$i].id)
        }
        Write-Host '输入一个或多个编号，用逗号或空格分隔，例如 1,3 或 1 3，然后按回车。'
        $AppIds=[string](Read-Host)
    }
    $ids=foreach($token in $AppIds.Trim() -split '\s*[,，]\s*|\s+'){
        if($byNumber){
            if(-not $idByNumber.ContainsKey($token)){throw '请输入列表中的有效应用编号，不能留空。'}
            $idByNumber[$token]
        } else {
            if($token -cnotin $apps.id){throw '请填写已启用的应用 ID，不能留空。'}
            $token
        }
    }
    # Filtering the registry preserves its order and removes duplicate choices.
    $batchApps=@($apps | Where-Object {$_.id -cin $ids})
    Write-Host ('本次打包方式：2（仅选定应用） '+($batchApps.id -join ', '))
} elseif($All){
    if($WithoutRuntime){Write-Host '本次打包方式：1（仅程序）'}
    else{
        Write-Host '本次打包方式：0（含 Windows 运行环境）'
        & node (Join-Path $root 'scripts/build-delivery.mjs') --check-node-runtime | Out-Host
        if($LASTEXITCODE -ne 0){throw 'Node.js runtime preflight failed. See the exact version and license error above; no applications have been rebuilt.'}
    }
}
function Publish-Delivery {
    if($Version){Assert-PublishVersion $Version}
    $BatchId=[Guid]::NewGuid().ToString('N')
    $batchPath=Join-Path $stagingRoot ('batch-'+$BatchId)
    New-Item -ItemType Directory -Path $batchPath | Out-Null
    Write-Host ("本次打包暂存目录："+$batchPath)
    $completed=@()
    $failures=@()
    foreach($app in $batchApps) {
        Write-Host ("`n正在打包：{0} ({1})" -f $app.name,$app.id)
        try {
            $completed+=Publish-AppVersion -AppId $app.id -Version $Version -WorkRoot $batchPath
        } catch {
            $message=$_.Exception.Message
            $failures+=[pscustomobject]@{appId=$app.id;message=$message}
            Write-Host ("打包失败：{0}；{1}" -f $app.id,$message)
        }
    }
    Write-Host ("`n打包汇总：成功 {0}，失败 {1}。" -f $completed.Count,$failures.Count)
    foreach($item in $completed){Write-Host ("已校验 {0} {1}" -f $item.appId,$item.version)}
    foreach($item in $failures){Write-Host ("失败 {0}：{1}" -f $item.appId,$item.message)}
    if($failures.Count){throw 'Some applications could not be packaged. See the summary above; this batch is incomplete.'}
    if($selective){Write-Host '正在整理选定应用，不打包 Windows 运行环境。'}
    elseif($WithoutRuntime){Write-Host '正在整理全部应用程序，不打包 Windows 运行环境；此步骤不需要 Docker。'}else{Write-Host '正在整理应用及 Windows 运行环境；此步骤不需要 Docker。'}
    $bundleDestination=Join-Path $root ('release/planhub-'+(Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
    $deliveryArguments=@(if($selective){'--selective'}else{'--complete'})
    if($WithoutRuntime){$deliveryArguments+='--without-runtime'}
    $releasePaths=@($completed.releasePath)
    & node (Join-Path $root 'scripts/build-delivery.mjs') @deliveryArguments --python $runtimePython $bundleDestination @releasePaths --publish-config $ConfigPath --batch-id $BatchId | Out-Host
    if($LASTEXITCODE -ne 0){throw '发布包未生成，请查看上方具体错误。'}
    Complete-PublishDelivery $BatchId $bundleDestination
}

function Get-ReferencedPublishBatches {
    # A prepared application can be configured to use an earlier staged release.
    $paths=@($ConfigPath,$runtimePython)
    foreach($settings in @($defaults,$config)){
        $profiles=Get-PublishValue $settings 'applications'
        if($null -eq $profiles){continue}
        foreach($property in $profiles.PSObject.Properties){
            $profile=$property.Value
            $builder=Get-PublishValue $profile 'build'
            $paths+=Get-PublishValue $profile 'releasePath'
            $paths+=Get-PublishValue $profile 'sourceRoot'
            $paths+=Get-PublishValue $builder 'cwd'
            $paths+=Get-PublishValue $builder 'command'
        }
    }
    $prefix=$stagingRoot+[IO.Path]::DirectorySeparatorChar
    foreach($value in $paths){
        if(-not $value){continue}
        $absolute=Resolve-PublishPath $value $root
        if($absolute.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)){
            $absolute.Substring($prefix.Length).Split([IO.Path]::DirectorySeparatorChar)[0]
        }
    }
}

function Clear-PublishStaging {
    param([string]$CompletedBatchId)
    $history=-not $PSBoundParameters.ContainsKey('CompletedBatchId')
    try {
        if($history){
            $scope='历史'
            $protected=@(Get-ReferencedPublishBatches)
            $names=@(Get-PublishBatches | Select-Object -ExpandProperty Name)
            if(-not $names.Count){Write-Host '没有待清理的历史暂存批次。';return}
        }else{
            $scope='本次'
            $names=@('batch-'+$CompletedBatchId)
        }
    } catch {
        Write-Warning ('无法检查历史暂存批次，跳过清理。'+$_.Exception.Message)
        return
    }
    # Share a single 30-second retry schedule across all locked directories.
    $delays=@(250,750,1500,2500,5000,5000,5000,5000,5000)
    for($attempt=0;$names.Count;$attempt++){
        $retry=@()
        foreach($name in $names){
            if($name -cnotmatch '^batch-[a-f0-9]{32}\z'){throw 'Unexpected staging batch name.'}
            $batchPath=Join-Path $stagingRoot $name
            try {
                $batchItem=Get-Item -LiteralPath $batchPath -Force
                if(-not $batchItem.PSIsContainer -or $batchItem.Parent.FullName -ne $stagingRoot -or $batchItem.Name -cne $name){throw 'Unexpected staging directory.'}
                Assert-NoReparsePoint $batchItem.FullName
                if($history -and $protected -contains $name){
                    Write-Host ("保留发布配置正在使用的暂存目录："+$batchPath)
                    continue
                }
                $record=Join-Path $batchPath 'pending.json'
                if($history -and (Test-Path -LiteralPath $record)){
                    Write-Host ("保留含恢复记录的暂存目录："+$batchPath)
                    continue
                }
                Get-ChildItem -LiteralPath $batchPath -Recurse -Force | ForEach-Object {
                    if($_.Attributes -band [IO.FileAttributes]::ReparsePoint){throw "暂存目录含有链接：$($_.FullName)"}
                }
                # A successful R no longer needs its marker, even if another file stays locked.
                if(-not $history -and (Test-Path -LiteralPath $record -PathType Leaf)){
                    Remove-Item -LiteralPath $record -Force
                }
                Remove-Item -LiteralPath $batchItem.FullName -Recurse -Force
                if(Test-Path -LiteralPath $batchPath){throw '删除后仍存在。'}
                Write-Host ($scope+'暂存目录已清理：'+$batchPath)
            } catch {
                $reason=$_.Exception.GetBaseException()
                if($attempt -lt $delays.Count -and ($reason.HResult -band 65535) -in @(5,32,33,145)){
                    $retry+=$name
                    if($attempt -eq 0){Write-Host ($scope+'暂存目录清理受阻：'+$batchPath+'。'+$reason.Message)}
                }else{
                    $warning=if($history){'历史暂存目录未完全清理：'}else{'交付包已生成，本次暂存目录未完全清理：'}
                    Write-Warning ($warning+$batchPath+'。'+$reason.Message+' 下次发布前将再次尝试。')
                }
            }
        }
        $names=$retry
        if($names.Count){
            Write-Host ('{0}暂存清理将在 {1} 秒后重试 {2}/{3}，剩余 {4} 个批次。' -f $scope,($delays[$attempt]/1000),($attempt+1),$delays.Count,$names.Count)
            Start-Sleep -Milliseconds $delays[$attempt]
        }
    }
}

function Complete-PublishDelivery([string]$BatchId,[string]$bundleDestination) {
    Clear-PublishStaging -CompletedBatchId $BatchId
    Write-Host "`n打包完成。版本文件夹："
    Write-Host $bundleDestination
    Write-Host 'Windows 试运行建议（仅根据 A 的打包记录，B 以 preview.cmd 预检为准）'
    try {
        $advice=Join-Path $root 'scripts/publish-advice.py'
        $reference=Join-Path $root 'config.local/publish-reference.json'
        if(-not (Test-Path -LiteralPath $runtimePython -PathType Leaf)){throw "找不到 $runtimePython"}
        & $runtimePython -I -B -X utf8 $advice $bundleDestination $reference | Out-Host
        if($LASTEXITCODE -ne 0){throw "Python exitCode=$LASTEXITCODE"}
    } catch {
        Write-Host ('无法核对试运行环境，请检查 A 的 runtimePython。'+$_.Exception.Message)
    }
    if(Test-Path -LiteralPath (Join-Path $bundleDestination 'runtime/node/node.exe') -PathType Leaf){Write-Host '把本次版本文件夹完整复制到 B，按 README.md 准备数据后运行 preview.cmd。'}
    if($NonInteractive){return [pscustomobject]@{deliveryPath=$bundleDestination}}
    Open-PublishDeliveryFolder -Path $bundleDestination
}

function Publish-AppVersion {
    param([string]$AppId,[string]$Version,[string]$ReleasePath,[string]$WorkRoot)
    Assert-PublishId $AppId
    if(-not @($apps | Where-Object {$_.id -ceq $AppId}).Count){throw 'Register the application before publishing it.'}
    if(-not $Action) {
        $Action='Package'
    }
    $explicitVersion=!!$Version
    if(-not $Version){$Version=Get-Date -Format 'yyyyMMdd-HHmmss-fff'}
    Assert-PublishVersion $Version
    $profile=Resolve-AppProfile $AppId
    $kind=[string](Get-PublishValue $profile 'kind' '')
    if(-not $ReleasePath){$ReleasePath=[string](Get-PublishValue $profile 'releasePath' '')}
    if(-not $ReleasePath -and -not $kind){
        # New static apps can use the registered collector; dynamic apps need a source-owned release.
        $integration=Get-Content -LiteralPath (Join-Path $root 'integration/apps.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        $binding=Get-PublishValue $integration.applications $AppId
        $type=Get-PublishValue $binding 'type' ''
        $localMap=Join-Path $root 'config.local/apps.json'
        if(Test-Path -LiteralPath $localMap){
            $local=Get-Content -LiteralPath $localMap -Raw -Encoding UTF8 | ConvertFrom-Json
            $localBinding=Get-PublishValue $local.applications $AppId
            $type=Get-PublishValue $localBinding 'type' $type
        }
        if($type -eq 'static'){$kind='static'}
        elseif(-not $BuildOnly -or $NonInteractive){throw 'Configure applications.<id>.releasePath or a source-owned build command in publish.json.'}
        else{$ReleasePath=Read-Host '请输入原项目已生成的发布包目录（不选择整个源码目录）'}
    }
    $built=$null
    if($ReleasePath){
        $prepared=Resolve-PublishPath $ReleasePath $root
        if(Test-Path -LiteralPath (Join-Path $prepared 'app-release.json')){$kind='release'}
        elseif(Test-Path -LiteralPath (Join-Path $prepared 'sop-release.json')){$kind='sop'}
        elseif($kind -ne 'payload'){throw 'Missing release manifest. Configure an explicitly prepared payload with kind=payload.'}
    } elseif($kind -eq 'portal') {
        if($AppId -ne 'planhub'){throw 'Only planhub can use the portal profile.'}
        $sourcePortal=Join-Path $root 'portal'
        $prepared=Join-Path $WorkRoot ("build/planhub-"+$Version)
        if(Test-Path -LiteralPath $prepared){throw 'Portal build output exists. Use a new version.'}
        $portalFiles=Get-AppPayloadFiles $sourcePortal
        foreach($relative in $portalFiles.Keys){
            $target=Join-Path $prepared $relative
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
            Copy-Item -LiteralPath $portalFiles[$relative] -Destination $target
        }
    } elseif($kind -eq 'static') {
        & node (Join-Path $root 'scripts/prepare-apps.mjs') $AppId | Out-Host
        if($LASTEXITCODE -ne 0){throw 'Static application collection failed.'}
        $prepared=Join-Path $root ("apps/"+$AppId)
    } else {
        if($AppId -eq 'orderiq' -and $kind -eq 'payload'){
            $profile=Resolve-OrderiqBuildProfile $profile (Get-PublishValue $defaults.applications $AppId)
        }
        $builder=Get-PublishValue $profile 'build'
        if(-not $builder){throw 'Provide a prepared releasePath or configure the original project build command.'}
        $command=Resolve-PublishPath ([string]$builder.command) $root
        $cwdValue=[string](Get-PublishValue $builder 'cwd' (Get-PublishValue $profile 'sourceRoot' ''))
        $cwd=Resolve-PublishPath $cwdValue $root
        if(-not(Test-Path -LiteralPath $command -PathType Leaf)){throw 'Configured build executable is missing.'}
        Assert-NoReparsePoint $cwd
        $prepared=Join-Path $WorkRoot ("build/"+$AppId+"-"+$Version)
        if(Test-Path -LiteralPath $prepared){throw 'Build output exists. Use a new version.'}
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $prepared) | Out-Null
        $arguments=@($builder.args | ForEach-Object {([string]$_).Replace('{version}',$Version).Replace('{output}',$prepared)})
        Push-Location -LiteralPath $cwd
        try {
            $global:LASTEXITCODE=0
            & $command @arguments | Out-Host
            if($LASTEXITCODE -ne 0){throw 'The original project build failed. Nothing has been sent or deployed.'}
        } finally {Pop-Location}
    }
    if($kind -eq 'release'){
        $built=Assert-AppRelease $prepared
        if($built.Manifest.appId -cne $AppId){throw 'Selected release belongs to a different application.'}
        if($explicitVersion -and $built.Manifest.version -cne $Version){throw 'Requested version differs from the immutable release manifest.'}
        $Version=$built.Manifest.version
    }
    $existingInput=if($ReleasePath -and $kind -eq 'release'){$built}
    Assert-PublishVersionAvailable -Root $root -AppId $AppId -Version $Version -PreparedRelease $existingInput
    $destination=Join-Path $WorkRoot ("releases/"+$AppId+"-"+$Version)
    if(Test-Path -LiteralPath $destination){
        if($kind -ne 'release' -or -not $ReleasePath){throw 'Packaged version already exists. Choose a new version.'}
        $final=Assert-AppRelease $destination
        # Staging reserializes JSON. Both manifests and their payload checksums have been validated.
        $incomingManifest=ConvertTo-Json -InputObject $built.Manifest -Depth 32 -Compress
        if((ConvertTo-Json -InputObject $final.Manifest -Depth 32 -Compress) -cne $incomingManifest){throw 'Prepared release differs from the staged immutable version. Provide a new version.'}
    } elseif($kind -eq 'release'){
        $final=Copy-ValidatedRelease $built $destination
    } else {
        if($kind -eq 'sop') {
            if($AppId -ne 'sop'){throw 'SOP format is only valid for sop.'}
            $sop=Assert-SopRelease $prepared
            $payload=Join-Path $destination 'payload'
            foreach($relative in $sop.Files.Keys){
                $to=Join-Path $payload $relative
                New-Item -ItemType Directory -Force -Path (Split-Path -Parent $to) | Out-Null
                Copy-Item -LiteralPath $sop.Files[$relative] -Destination $to
            }
            $revision=if($sop.Manifest.sourceCommit){[string]$sop.Manifest.sourceCommit+$(if($sop.Manifest.sourceDirty){'-dirty'}else{''})}else{'sop-prepared-'+$Version}
            $manifest=New-AppManifest -PayloadPath $payload -AppId $AppId -Version $Version -Type service -EntryPoint server.py -SourceRevision $revision -DataMode external -HealthPath ([string](Get-PublishValue $profile 'healthPath' '/api/health'))
            Write-AppReleaseJson (Join-Path $destination 'app-release.json') $manifest
            $final=Assert-AppRelease $destination
        } else {
            $static=$kind -in @('portal','static')
            $type=if($static){'static'}else{[string](Get-PublishValue $profile 'type' 'service')}
            $entry=if($static){'index.html'}else{[string](Get-PublishValue $profile 'entryPoint' '')}
            $mode=if($static){'stateless'}else{[string](Get-PublishValue $profile 'dataMode' '')}
            $health=if($static){'/'}else{[string](Get-PublishValue $profile 'healthPath' '')}
            $revision=[string](Get-PublishValue $profile 'sourceRevision' '')
            if(-not $revision){
                $source=[string](Get-PublishValue $profile 'sourceRoot' '')
                if($kind -eq 'portal'){$source=$root}
                if($source){$revision=Get-PublishRevision (Resolve-PublishPath $source $root)}
                else{$revision='prepared-entry-sha256:'+(Get-FileHash -LiteralPath (Join-Path $prepared $entry) -Algorithm SHA256).Hash.ToLowerInvariant()}
            }
            & (Join-Path $PSScriptRoot 'New-AppRelease.ps1') -PayloadPath $prepared -Destination $destination -AppId $AppId -Version $Version -Type $type -EntryPoint $entry -SourceRevision $revision -DataMode $mode -HealthPath $health | Out-Null
            $final=Assert-AppRelease $destination
        }
    }
    if($AppId -eq 'planhub' -and $final.Manifest.sourceRevision -match '^[a-f0-9]{40}(-dirty)?$'){
        Write-Host ('门户源码版本：'+$final.Manifest.sourceRevision)
    }
    Write-Host ("应用校验通过：{0} {1}" -f $AppId,$Version)
    return [pscustomobject]@{appId=$AppId;version=$Version;releasePath=$destination;action=$Action}
}

# Serialize publishing so two callers cannot claim the same immutable version.
New-Item -ItemType Directory -Path $stagingRoot -Force | Out-Null
Assert-NoReparsePoint $stagingRoot
$lockPath=Join-Path $stagingRoot '.publish.lock'
try {
    $publishLock=[IO.FileStream]::new($lockPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None,4096,[IO.FileOptions]::DeleteOnClose)
} catch [IO.IOException] {
    if(Test-Path -LiteralPath $lockPath){throw '另一个打包任务正在使用本工作区，请在它完成后重试。'}
    throw
}
try {
    if(-not $BuildOnly){Clear-PublishStaging}
    if($BuildOnly){Publish-AppVersion -AppId $AppId -Version $Version -ReleasePath $ReleasePath -WorkRoot $stagingRoot}
    elseif($resume){
        & node (Join-Path $root 'scripts/build-delivery.mjs') --resume $resume.batchId | Out-Host
        if($LASTEXITCODE -ne 0){throw '上次打包仍未完成。请根据上方错误处理，勿复制临时目录。'}
        Complete-PublishDelivery $resume.batchId $resume.destination
    }
    else{Publish-Delivery}
} finally {
    $publishLock.Dispose()
}
