function Test-PrivateReleaseArchive {
    param(
        [string]$ProjectRoot,
        [string]$ScratchRoot,
        [string]$Version,
        [long]$Bytes,
        [string]$Hash,
        [ValidateSet('exe', 'zip')]
        [string]$Extension = 'exe'
    )

    $git = Get-Command git -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1 -ExpandProperty Source
    $gh = Get-Command gh -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1 -ExpandProperty Source
    if (!$git -or !$gh -or $Version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') { return $false }

    $staging = $null
    try {
        $top = & $git -C $ProjectRoot rev-parse --show-toplevel 2>$null
        if ($LASTEXITCODE -ne 0 -or [IO.Path]::GetFullPath($top) -ne [IO.Path]::GetFullPath($ProjectRoot)) {
            return $false
        }
        $origin = & $git -C $ProjectRoot remote get-url origin 2>$null
        if ($LASTEXITCODE -ne 0 -or $origin -notmatch '^(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)([A-Za-z0-9-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?$') {
            return $false
        }
        $repo = $Matches[1]
        $qualifiedRepo = "github.com/$repo"
        $tag = "v$Version"
        $commit = & $git -C $ProjectRoot rev-parse --verify "refs/tags/${tag}^{commit}" 2>$null
        if ($LASTEXITCODE -ne 0 -or $commit -notmatch '^[0-9a-f]{40}$') { return $false }

        $privacy = & $gh repo view $qualifiedRepo --json visibility --jq '.visibility' 2>$null
        if ($LASTEXITCODE -ne 0 -or $privacy -ne 'PRIVATE') { return $false }
        $tagInfo = & $gh api --hostname github.com "repos/$repo/git/ref/tags/$tag" 2>$null | ConvertFrom-Json
        if ($LASTEXITCODE -ne 0 -or $tagInfo.ref -ne "refs/tags/$tag") { return $false }
        $target = $tagInfo.object
        if ($target.type -eq 'tag' -and $target.sha -match '^[0-9a-f]{40}$') {
            $tagObject = & $gh api --hostname github.com "repos/$repo/git/tags/$($target.sha)" 2>$null | ConvertFrom-Json
            if ($LASTEXITCODE -ne 0) { return $false }
            $target = $tagObject.object
        }
        if ($target.type -ne 'commit' -or $target.sha -ne $commit) { return $false }

        $artifactName = "collaboration-canvas-$Version-win-x64.$Extension"
        $release = & $gh release view $tag --repo $qualifiedRepo --json tagName,isDraft,assets 2>$null | ConvertFrom-Json
        if ($LASTEXITCODE -ne 0 -or $release.tagName -ne $tag -or $release.isDraft) { return $false }
        if (!($release.assets | Where-Object { $_.name -ceq $artifactName -and $_.size -eq $Bytes })) {
            return $false
        }
        $staging = Join-Path $ScratchRoot ("archive-verification-" + [Guid]::NewGuid().ToString() + ".$Extension")
        & $gh release download $tag --repo $qualifiedRepo --pattern $artifactName --output $staging 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $staging -PathType Leaf)) { return $false }
        return (Get-FileHash -LiteralPath $staging -Algorithm SHA256).Hash -eq $Hash
    } catch {
        return $false
    } finally {
        if ($staging -and (Test-Path -LiteralPath $staging -PathType Leaf)) {
            Remove-Item -LiteralPath $staging -Force
        }
    }
}

function Test-CanvasZipRuntime {
    param([string]$Archive, [string]$Runtime)

    $zip = $null
    try {
        $root = (Get-Item -LiteralPath $Runtime -Force).FullName
        foreach ($critical in '协作画布.exe', 'resources/app.asar') {
            if (!(Test-Path -LiteralPath (Join-Path $root $critical) -PathType Leaf)) { return $false }
        }
        $entries = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
        $zip = [IO.Compression.ZipFile]::OpenRead($Archive)
        foreach ($entry in $zip.Entries) {
            if (!$entry.Name) { continue }
            if (!$entries.TryAdd($entry.FullName.Replace('\', '/'), $entry)) { return $false }
        }
        $files = @(Get-ChildItem -LiteralPath $root -Recurse -File -Force)
        if ($files.Count -ne $entries.Count) { return $false }
        foreach ($file in $files) {
            $relative = [IO.Path]::GetRelativePath($root, $file.FullName).Replace('\', '/')
            $entry = $null
            if (!$entries.TryGetValue($relative, [ref]$entry) -or $file.Length -ne $entry.Length) { return $false }
            $stream = $entry.Open()
            try {
                if ((Get-FileHash -InputStream $stream).Hash -ne (Get-FileHash -LiteralPath $file.FullName).Hash) {
                    return $false
                }
            } finally {
                $stream.Dispose()
            }
        }
        return $true
    } catch {
        return $false
    } finally {
        if ($zip) { $zip.Dispose() }
    }
}

function Protect-PreviousPortableArtifact {
    param(
        [System.IO.FileInfo]$Artifact,
        [string]$ProjectRoot,
        [string]$ScratchRoot,
        [string]$IncomingHash
    )

    $oldHash = (Get-FileHash -LiteralPath $Artifact.FullName -Algorithm SHA256).Hash
    if ($IncomingHash -eq $oldHash) { return }

    $version = $Artifact.VersionInfo.ProductVersion
    if ($version -match '^(\d+\.\d+\.\d+)\.0$') { $version = $Matches[1] }
    if ($version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') { $version = '版本未知' }
    if (Test-PrivateReleaseArchive $ProjectRoot $ScratchRoot $version $Artifact.Length $oldHash) {
        Write-Output "旧版 $version 已在私有 Release 下载并核对 SHA-256。"
        return
    }

    $history = Join-Path $ProjectRoot '历史版本'
    New-Item -Path $history -ItemType Directory -Force | Out-Null
    $archive = Join-Path $history ("协作画布-$version-" + $oldHash.ToLowerInvariant() + '.exe')
    if (!(Test-Path -LiteralPath $archive -PathType Leaf)) {
        $pending = "$archive." + [Guid]::NewGuid().ToString() + '.tmp'
        try {
            Copy-Item -LiteralPath $Artifact.FullName -Destination $pending
            if ((Get-FileHash -LiteralPath $pending -Algorithm SHA256).Hash -ne $oldHash) {
                throw '旧版 EXE 的本地归档 SHA-256 不一致。'
            }
            [IO.File]::Move($pending, $archive)
        } finally {
            if (Test-Path -LiteralPath $pending) { Remove-Item -LiteralPath $pending -Force }
        }
    }
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $oldHash) {
        throw '已有本地归档的 SHA-256 不一致，已保留当前交付文件。'
    }
    Write-Output "私有 Release 尚未核验，旧版保留在 $archive"
}
