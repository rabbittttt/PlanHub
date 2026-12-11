#requires -Version 5.1
[CmdletBinding()]
param([string]$RuntimeDirectory='')
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'delivery-common.ps1')
$package=(Get-Item -LiteralPath $PSScriptRoot).FullName
Write-Host '正在校验发布包清单和程序文件…'
$manifest=Read-Delivery $package
$runtime=Get-DeliveryRuntime $package $RuntimeDirectory
Write-Host '发布包校验通过，正在检查 Docker 引擎和 Compose…'
Assert-DeliveryDocker
if(-not(Test-Path -LiteralPath (Join-Path $runtime 'config.json') -PathType Leaf)){throw 'Run prepare.cmd before building Docker images.'}
$lock=$null
try{
    $lock=[IO.File]::Open((Join-Path $runtime 'deployment.lock'),[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
    $images=[ordered]@{}
    foreach($entry in $manifest.images.PSObject.Properties){
        $image=$entry.Value
        Write-Host ('正在检查镜像：'+$entry.Name)
        $existingId=Invoke-DeliveryDocker -Arguments @('image','ls','--quiet','--filter',('reference='+$image.tag)) -Capture
        if($existingId){
            Write-Host ('已找到镜像，正在核对指纹：'+$image.tag)
            $actual=@(ConvertFrom-DeliveryJson (Invoke-DeliveryDocker -Arguments @('image','inspect',$image.tag) -Capture) 'docker image inspect')[0]
        }else{
            Write-Host ('正在构建镜像：'+$image.tag)
            Invoke-DeliveryDocker -Arguments @('build','--platform','linux/amd64','--label',('planhub.fingerprint='+$image.fingerprint),'--tag',$image.tag,'--file',(Join-Path $package $image.dockerfile),$package)
            $actual=@(ConvertFrom-DeliveryJson (Invoke-DeliveryDocker -Arguments @('image','inspect',$image.tag) -Capture) 'docker image inspect')[0]
        }
        if($actual.Config.Labels.'planhub.fingerprint' -cne $image.fingerprint){throw ('Immutable image tag has unexpected fingerprint: '+$image.tag)}
        if($actual.Os -cne 'linux' -or $actual.Architecture -cne 'amd64' -or $actual.Id -cnotmatch '^sha256:[a-f0-9]{64}$'){throw 'Unexpected Docker image platform or ID.'}
        $images[$entry.Name]=[ordered]@{tag=$image.tag;id=$actual.Id;fingerprint=$image.fingerprint}
    }
    $recordRoot=Join-Path $runtime 'docker-images';Assert-DeliveryNoLink $recordRoot
    [void][IO.Directory]::CreateDirectory($recordRoot)
    $deliveryHash=(Get-FileHash -LiteralPath (Join-Path $package 'delivery.json')).Hash.ToLowerInvariant()
    $record=Join-Path $recordRoot ($deliveryHash+'.json');Assert-DeliveryNoLink $record
    Write-DeliveryJson $record ([ordered]@{schemaVersion=1;deliveryHash=$deliveryHash;images=$images;createdAt=[DateTime]::UtcNow.ToString('o')})
    Write-Host 'Docker images are ready. Configure the company address, then run start-docker.cmd. No services were started.'
}finally{if($null -ne $lock){$lock.Dispose()}}
