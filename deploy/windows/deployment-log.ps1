#requires -Version 5.1
# Each CMD runs this wrapper in a fresh Windows PowerShell host. Keep the action
# in its own host so its normal parameter binding, native stderr and exit code survive.
param([ValidateSet('publish','prepare','preview','stop-preview','build-docker','start-docker','stop-docker')][string]$Operation)
$forward = $args
$package = $PSScriptRoot
if ($Operation -eq 'publish') {
    $package = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
    $logLabel = '本次打包日志'
    $directoryLabel = '源码目录'
    $fallbackDirectory = 'planhub-publish-logs'
} else {
    $logLabel = '本次部署日志'
    $directoryLabel = '版本目录'
    $fallbackDirectory = 'planhub-deployment-logs'
}

function Open-DeploymentLog([string]$directory, [string]$name) {
    # The operation itself checks linked data paths. Logging must not write into
    # an unchecked junction first. CreateNew also avoids overwriting an old file.
    for ($item=[IO.DirectoryInfo]::new($directory); $null -ne $item; $item=$item.Parent) {
        try { $attributes = [IO.File]::GetAttributes($item.FullName) }
        catch [IO.FileNotFoundException] { continue }
        catch [IO.DirectoryNotFoundException] { continue }
        if ($attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked log directory: $($item.FullName)" }
    }
    [void][IO.Directory]::CreateDirectory($directory)
    $file = Join-Path $directory $name
    $stream = [IO.File]::Open($file, 'CreateNew', 'Write', 'Read')
    try {
        $writer = [IO.StreamWriter]::new($stream, [Text.UTF8Encoding]::new($true))
        $writer.AutoFlush = $true
        return $writer
    } catch { $stream.Dispose(); throw }
}

$logName = '{0}-{1}-{2}.log' -f (Get-Date -Format 'yyyyMMdd-HHmmss-fff'),$Operation,([Guid]::NewGuid().ToString('N').Substring(0,8))
$writer = $null
try {
    if ($Operation -eq 'publish') {
        $logDirectory = Join-Path $package 'logs/publish'
    } else {
        $runtime = Join-Path (Split-Path -Parent $package) 'planhub-runtime'
        $directoryOption = if ($Operation -in @('preview','stop-preview')) {'-SourceDirectory'} else {'-RuntimeDirectory'}
        for ($i=0; $i+1 -lt $forward.Count; $i++) {
            if ($forward[$i] -ieq $directoryOption) { $runtime = $forward[$i+1]; break }
        }
        $runtime = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($runtime).TrimEnd('\','/')
        if (!$runtime -or $runtime -eq [IO.Path]::GetPathRoot($runtime).TrimEnd('\','/') -or
            $runtime -ieq $package -or $runtime.StartsWith($package+'\',[StringComparison]::OrdinalIgnoreCase) -or
            $package.StartsWith($runtime+'\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid external runtime directory' }
        if ($Operation -ne 'prepare' -and ![IO.Directory]::Exists($runtime)) { throw 'Runtime directory has not been prepared' }
        $logDirectory = Join-Path $runtime 'logs/deployment'
    }
    $writer = Open-DeploymentLog $logDirectory $logName
} catch {
    Write-Warning ('无法保存'+$logLabel+'，尝试写入当前用户的临时目录。')
    try { $writer = Open-DeploymentLog (Join-Path ([IO.Path]::GetTempPath()) $fallbackDirectory) $logName }
    catch { Write-Warning '临时目录也无法写入，本次操作的输出仅显示在窗口中。' }
}
function Write-DeploymentLine([string]$text) {
    # Log emitted diagnostics only. Raw invocation arguments, configuration,
    # environment dumps and secret-bearing output lines do not belong here.
    if ($text -match '(?i)(?:[\w-]*(?:secret|token|password|passwd|api[_-]?key)|authorization|x-planhub-key|\blease)["'']?\s*[:=]|(?:https?://)[^/\s]+:[^/\s]+@') {
        $text = '[已省略包含凭据的输出]'
    }
    if ($script:writer) {
        try { $script:writer.WriteLine(('[{0}] {1}' -f ([DateTimeOffset]::Now.ToString('o')),$text)) }
        catch {
            Write-Warning '写入日志时失败，后续输出仍会显示在窗口中。'
            $script:writer.Dispose()
            $script:writer = $null
        }
    }
    Write-Host $text
}

function Invoke-PreviewLauncher([string[]]$Arguments) {
    # The preview worker can outlive the launcher and keep its output handles open.
    # Wait for the launcher's exit code, then drain buffered lines without waiting for EOF.
    $process = [Diagnostics.Process]::new()
    $info = $process.StartInfo
    $info.FileName = Join-Path $PSHOME 'powershell.exe'
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = $info.StandardErrorEncoding = [Console]::OutputEncoding
    # Windows PowerShell 5.1 uses a single command line. Quote paths including trailing slashes.
    $quoted = foreach ($arg in $Arguments) {
        '"' + ($arg -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
    }
    $info.Arguments = '-NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File ' + ($quoted -join ' ')
    try {
        [void]$process.Start()
        $streams = @($process.StandardOutput, $process.StandardError)
        $pending = @($streams[0].ReadLineAsync(), $streams[1].ReadLineAsync())
        do {
            $exited = $process.WaitForExit(50)
            foreach ($i in 0,1) {
                while ($pending[$i] -and ($pending[$i].IsCompleted -or ($exited -and $pending[$i].Wait(200)))) {
                    $line = $pending[$i].GetAwaiter().GetResult()
                    if ($null -eq $line) {
                        $pending[$i] = $null
                        break
                    }
                    $line
                    $pending[$i] = $streams[$i].ReadLineAsync()
                }
            }
        } until ($exited)
        $script:result = $process.ExitCode
    } finally {
        $process.Dispose()
    }
}

$child = switch ($Operation) {
    'publish'      { @('deploy/Publish-App.ps1') }
    'prepare'      { @('deploy.ps1','-Action','Prepare') }
    'preview'      { @('preview.ps1','-Action','Start','-ReportBrowserUrl') }
    'stop-preview' { @('preview.ps1','-Action','Stop') }
    'build-docker' { @('build-docker.ps1') }
    'start-docker' { @('deploy.ps1','-Action','Start') }
    'stop-docker'  { @('deploy.ps1','-Action','Stop') }
}
$child = @($child)
$child[0] = Join-Path $package $child[0]
$started = [Diagnostics.Stopwatch]::StartNew()
$result = 1
$encoding = [Console]::OutputEncoding
try {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    if ($writer) { Write-Host ($logLabel+'：'+$writer.BaseStream.Name) }
    Write-DeploymentLine ("开始：$Operation   "+$directoryLabel+'：'+$package)
    $previewUrl = $null
    if ($Operation -eq 'preview') {
        Invoke-PreviewLauncher -Arguments ($child + $forward) | ForEach-Object {
            if ($_ -cmatch '^PLANHUB_READY_URL=(http://127\.0\.0\.1:[0-9]{1,5}/\?preview=[0-9a-f]{16})$') {
                $previewUrl = $Matches[1]
                Write-DeploymentLine "后台已就绪，管理地址 $previewUrl"
            } else {
                Write-DeploymentLine $_
            }
        }
    } else {
        & "$PSHOME\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File @child @forward 2>&1 |
            ForEach-Object { Write-DeploymentLine $_.ToString() }
        $result = $LASTEXITCODE
    }
    if ($Operation -eq 'preview' -and $result -eq 0) {
        if (!$previewUrl) { throw '试运行未返回管理地址，请查看上方日志。' }
        Write-DeploymentLine '启动脚本已退出，正在调用默认浏览器。'
        try {
            Start-Process -FilePath $previewUrl -ErrorAction Stop
            Write-DeploymentLine '已向默认浏览器发送打开请求。'
        } catch {
            throw "后台已就绪，浏览器调用失败。请手动打开 $previewUrl。$($_.Exception.Message)"
        }
    }
} catch {
    $result = 1
    Write-DeploymentLine $_.Exception.Message
} finally {
    Write-DeploymentLine ('完成：{0}   exitCode={1}   耗时 {2:N1} 秒' -f $Operation,$result,$started.Elapsed.TotalSeconds)
    if ($writer) {
        Write-Host ($logLabel+'：'+$writer.BaseStream.Name)
        $writer.Dispose()
    }
    [Console]::OutputEncoding = $encoding
}
exit $result
