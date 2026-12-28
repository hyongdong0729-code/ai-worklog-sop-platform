param(
    [int]$Port = 8787
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PublicDir = Join-Path $RootDir "public"
$DataDir = Join-Path $RootDir "data"
$LogsArchiveDir = Join-Path $DataDir "logs"
$WorklogsPath = Join-Path $DataDir "worklogs.json"
$SettingsPath = Join-Path $DataDir "settings.json"

$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

if (-not (Test-Path $DataDir)) { New-Item -ItemType Directory -Path $DataDir -Force | Out-Null }
if (-not (Test-Path $LogsArchiveDir)) { New-Item -ItemType Directory -Path $LogsArchiveDir -Force | Out-Null }

function Read-Utf8File([string]$Path) {
    if (-not (Test-Path $Path)) { return $null }
    return [System.IO.File]::ReadAllText($Path, $Utf8NoBom)
}

function Write-Utf8File([string]$Path, [string]$Content) {
    $parent = Split-Path -Parent $Path
    if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    [System.IO.File]::WriteAllText($Path, $Content, $Utf8NoBom)
}

function ConvertTo-SafeJsonArray($Items) {
    $arr = @($Items)
    if ($arr.Count -eq 0) { return "[]" }
    if ($arr.Count -eq 1) { return "[" + ($arr[0] | ConvertTo-Json -Depth 12) + "]" }
    return ($arr | ConvertTo-Json -Depth 12)
}

function Load-Worklogs {
    $raw = Read-Utf8File $WorklogsPath
    if ([string]::IsNullOrWhiteSpace($raw)) { return @() }
    $parsed = $raw | ConvertFrom-Json
    if ($null -eq $parsed) { return @() }
    return @($parsed)
}

function Save-Worklogs($Logs) {
    $json = ConvertTo-SafeJsonArray $Logs
    Write-Utf8File $WorklogsPath $json
}

function Load-Settings {
    $raw = Read-Utf8File $SettingsPath
    if ([string]::IsNullOrWhiteSpace($raw)) {
        return @{
            user = @{ name = "김민수"; empId = "EMP104"; role = "주무관"; department = "자치행정과"; team = "주민참여지원팀"; accessRole = "staff" }
            security = @{ defaultLevel = "L2_Internal"; autoMaskOnSave = $false; strictFactCheck = $true }
            ai = @{ mode = "local_rule"; provider = "gemini"; geminiApiKey = ""; geminiModel = "gemini-2.5-flash"; internalEndpoint = ""; internalModel = "local-llm" }
            workAreas = @("고향사랑기부제·지정기부", "주민참여예산", "민원·행정심판", "보조금·예산집행", "정보공개·기록관리", "일반서무·기타")
        }
    }
    return ($raw | ConvertFrom-Json)
}

function Build-StandardMarkdown($Log) {
    $areas = @()
    if ($Log.tasks) {
        foreach ($t in @($Log.tasks)) {
            if ($t.area -and ($areas -notcontains $t.area)) { $areas += $t.area }
        }
    }
    $areaLines = if ($areas.Count -gt 0) { ($areas | ForEach-Object { "  - $_" }) -join "`n" } else { "  - 일반서무·기타" }
    $hasBlocker = $false
    if ($Log.issues) {
        foreach ($i in @($Log.issues)) { if ($i.isBlocker) { $hasBlocker = $true } }
    }

    $sb = New-Object System.Text.StringBuilder
    [void]$sb.AppendLine("---")
    [void]$sb.AppendLine("doc_id: $($Log.id)")
    [void]$sb.AppendLine("spec_ref: STD-MOIS-AIOS-001")
    [void]$sb.AppendLine("type: DailyWorkLog")
    [void]$sb.AppendLine("date: `"$($Log.date)`"")
    [void]$sb.AppendLine("author: `"$($Log.author)`"")
    [void]$sb.AppendLine("emp_id: `"$($Log.empId)`"")
    [void]$sb.AppendLine("department: `"$($Log.department)`"")
    [void]$sb.AppendLine("team: `"$($Log.team)`"")
    [void]$sb.AppendLine("security_level: $($Log.securityLevel)")
    [void]$sb.AppendLine("has_blocker: $($hasBlocker.ToString().ToLower())")
    [void]$sb.AppendLine("pii_masked_count: $([int]$Log.piiMaskedCount)")
    [void]$sb.AppendLine("work_areas:")
    [void]$sb.AppendLine($areaLines)
    [void]$sb.AppendLine("---")
    [void]$sb.AppendLine("")
    [void]$sb.AppendLine("# 일일 업무일지 ($($Log.date))")
    [void]$sb.AppendLine("")
    [void]$sb.AppendLine("- **문서 ID**: ``$($Log.id)``")
    [void]$sb.AppendLine("- **작성자 및 소속**: $($Log.department) $($Log.team) $($Log.author) ($($Log.empId))")
    [void]$sb.AppendLine("- **보안 등급**: ``$($Log.securityLevel)``")
    [void]$sb.AppendLine("")
    [void]$sb.AppendLine("## 3. 처리한 업무 (자세한 내용)")
    if ($Log.tasks -and @($Log.tasks).Count -gt 0) {
        $idx = 1
        foreach ($t in @($Log.tasks)) {
            [void]$sb.AppendLine("### $idx. [$($t.area)] $($t.title)")
            [void]$sb.AppendLine("- **처리 내용 및 근거**: $($t.detail)")
            if ($t.reference) { [void]$sb.AppendLine("- **관련 문서·협조처**: $($t.reference)") }
            [void]$sb.AppendLine("")
            $idx++
        }
    } else {
        [void]$sb.AppendLine("- 기록된 처리 업무 없음")
        [void]$sb.AppendLine("")
    }

    [void]$sb.AppendLine("## 4. 처리하면서 어려웠던 점 (쟁점·예외)")
    if ($Log.issues -and @($Log.issues).Count -gt 0) {
        foreach ($i in @($Log.issues)) {
            $tagLabel = if ($i.tag -eq "가정") { "[가정(검토중)]" } else { "[팩트(근거확인)]" }
            $blockerLabel = if ($i.isBlocker) { " [BLOCKER: 지연/의사결정 필요]" } else { "" }
            [void]$sb.AppendLine("- **$tagLabel$blockerLabel** ($($i.area)) $($i.content)")
            if ($i.resolutionNote) { [void]$sb.AppendLine("  - 검토/조치 방향: $($i.resolutionNote)") }
        }
    } else {
        [void]$sb.AppendLine("- 특이사항 없음")
    }
    [void]$sb.AppendLine("")

    [void]$sb.AppendLine("## 5. 잘한 업무 (모범사례·노하우)")
    if ($Log.bestPractices -and @($Log.bestPractices).Count -gt 0) {
        foreach ($b in @($Log.bestPractices)) {
            $sopLabel = if ($b.isSopCandidate) { " [연말 업무지침 반영 후보]" } else { "" }
            [void]$sb.AppendLine("- ($($b.area))$sopLabel $($b.content)")
        }
    } else {
        [void]$sb.AppendLine("- 기록 없음")
    }
    [void]$sb.AppendLine("")

    [void]$sb.AppendLine("## 6. 향후 일주일 이내 할 일")
    if ($Log.nextTodos -and @($Log.nextTodos).Count -gt 0) {
        foreach ($td in @($Log.nextTodos)) {
            $check = if ($td.done) { "x" } else { " " }
            [void]$sb.AppendLine("- [$check] ($($td.dueDate)) [$($td.area)] $($td.text)")
        }
    } else {
        [void]$sb.AppendLine("- 등록된 예정 업무 없음")
    }

    return $sb.ToString()
}

function Sync-MarkdownArchive($Logs) {
    foreach ($log in @($Logs)) {
        if ($log.id) {
            $mdPath = Join-Path $LogsArchiveDir "$($log.id).md"
            $mdContent = Build-StandardMarkdown $log
            Write-Utf8File $mdPath $mdContent
        }
    }
}

# Initial sync of seed logs to STD-MOIS-AIOS-001 markdown archive
$initialLogs = Load-Worklogs
if ($initialLogs.Count -gt 0) {
    Sync-MarkdownArchive $initialLogs
}

function Get-MimeType([string]$FilePath) {
    $ext = [System.IO.Path]::GetExtension($FilePath).ToLowerInvariant()
    switch ($ext) {
        ".html" { return "text/html; charset=utf-8" }
        ".css"  { return "text/css; charset=utf-8" }
        ".js"   { return "application/javascript; charset=utf-8" }
        ".json" { return "application/json; charset=utf-8" }
        ".svg"  { return "image/svg+xml" }
        ".png"  { return "image/png" }
        ".ico"  { return "image/x-icon" }
        ".md"   { return "text/markdown; charset=utf-8" }
        default { return "application/octet-stream" }
    }
}

function Send-Response($Response, [int]$StatusCode, [string]$ContentType, [string]$Body) {
    $Response.StatusCode = $StatusCode
    $Response.ContentType = $ContentType
    $Response.Headers.Add("Cache-Control", "no-store")
    $bytes = $Utf8NoBom.GetBytes($Body)
    $Response.ContentLength64 = $bytes.Length
    $Response.OutputStream.Write($bytes, 0, $bytes.Length)
    $Response.OutputStream.Close()
}

function Send-Json($Response, [int]$StatusCode, $Obj) {
    $json = if ($Obj -is [string]) { $Obj } else { ($Obj | ConvertTo-Json -Depth 12) }
    Send-Response $Response $StatusCode "application/json; charset=utf-8" $json
}

function Read-RequestBody($Request) {
    $reader = New-Object System.IO.StreamReader($Request.InputStream, $Utf8NoBom)
    try { return $reader.ReadToEnd() } finally { $reader.Close() }
}

$Listener = New-Object System.Net.HttpListener
$Prefix = "http://localhost:$Port/"
$Listener.Prefixes.Add($Prefix)
$Listener.Start()

Write-Output "================================================================"
Write-Output " AI WorkLog-to-SOP Platform (STD-MOIS-AIOS-001) MVP Server"
Write-Output " Running at: $Prefix"
Write-Output " Data Dir:   $DataDir"
Write-Output " Press Ctrl+C to stop."
Write-Output "================================================================"

try {
    while ($Listener.IsListening) {
        $Context = $Listener.GetContext()
        $Request = $Context.Request
        $Response = $Context.Response
        $Method = $Request.HttpMethod.ToUpperInvariant()
        $Path = $Request.Url.AbsolutePath

        try {
            if ($Path -eq "/api/health" -and $Method -eq "GET") {
                Send-Json $Response 200 @{
                    ok = $true
                    spec = "STD-MOIS-AIOS-001"
                    version = "1.0.0-mvp"
                    archiveDir = $LogsArchiveDir
                    timestamp = (Get-Date).ToString("o")
                }
                continue
            }

            if ($Path -eq "/api/logs" -and $Method -eq "GET") {
                $logs = Load-Worklogs
                $sorted = @($logs | Sort-Object -Property date -Descending)
                Send-Json $Response 200 (ConvertTo-SafeJsonArray $sorted)
                continue
            }

            if ($Path -eq "/api/logs" -and $Method -eq "POST") {
                $body = Read-RequestBody $Request
                $entry = $body | ConvertFrom-Json
                if (-not $entry.date) { $entry | Add-Member -NotePropertyName date -NotePropertyValue (Get-Date -Format "yyyy-MM-dd") -Force }
                if (-not $entry.empId) { $entry | Add-Member -NotePropertyName empId -NotePropertyValue "EMP104" -Force }
                if (-not $entry.id) {
                    $compactDate = ($entry.date -replace "-", "")
                    $genId = "LOG-$compactDate-$($entry.empId)"
                    $entry | Add-Member -NotePropertyName id -NotePropertyValue $genId -Force
                }
                $nowIso = (Get-Date).ToString("o")
                if (-not $entry.createdAt) { $entry | Add-Member -NotePropertyName createdAt -NotePropertyValue $nowIso -Force }
                $entry | Add-Member -NotePropertyName updatedAt -NotePropertyValue $nowIso -Force

                $logs = @(Load-Worklogs | Where-Object { $_.id -ne $entry.id })
                $logs += $entry
                $sorted = @($logs | Sort-Object -Property date -Descending)
                Save-Worklogs $sorted

                $mdContent = Build-StandardMarkdown $entry
                $mdPath = Join-Path $LogsArchiveDir "$($entry.id).md"
                Write-Utf8File $mdPath $mdContent

                Send-Json $Response 200 @{
                    ok = $true
                    log = $entry
                    markdownPath = $mdPath
                    markdown = $mdContent
                }
                continue
            }

            if ($Path -match "^/api/logs/([^/]+)$" -and $Method -eq "DELETE") {
                $targetId = [System.Uri]::UnescapeDataString($Matches[1])
                $logs = @(Load-Worklogs | Where-Object { $_.id -ne $targetId })
                Save-Worklogs $logs
                $mdPath = Join-Path $LogsArchiveDir "$targetId.md"
                if (Test-Path $mdPath) { Remove-Item $mdPath -Force -ErrorAction SilentlyContinue }
                Send-Json $Response 200 @{ ok = $true; deletedId = $targetId }
                continue
            }

            if ($Path -eq "/api/logs/import" -and $Method -eq "POST") {
                $body = Read-RequestBody $Request
                $incoming = @($body | ConvertFrom-Json)
                $existing = @(Load-Worklogs)
                $map = @{}
                foreach ($item in $existing) { $map[$item.id] = $item }
                $importedCount = 0
                foreach ($item in $incoming) {
                    if ($item.id) {
                        $map[$item.id] = $item
                        $importedCount++
                    }
                }
                $merged = @($map.Values | Sort-Object -Property date -Descending)
                Save-Worklogs $merged
                Sync-MarkdownArchive $merged
                Send-Json $Response 200 @{ ok = $true; imported = $importedCount; total = $merged.Count }
                continue
            }

            if ($Path -eq "/api/settings" -and $Method -eq "GET") {
                $settings = Load-Settings
                Send-Json $Response 200 $settings
                continue
            }

            if ($Path -eq "/api/settings" -and $Method -eq "POST") {
                $body = Read-RequestBody $Request
                $settings = $body | ConvertFrom-Json
                Write-Utf8File $SettingsPath ($settings | ConvertTo-Json -Depth 10)
                Send-Json $Response 200 @{ ok = $true; settings = $settings }
                continue
            }

            if ($Path -eq "/api/ai/generate" -and $Method -eq "POST") {
                $body = Read-RequestBody $Request
                $payload = $body | ConvertFrom-Json
                $settings = Load-Settings
                $secLevel = if ($payload.securityLevel) { $payload.securityLevel } else { "L2_Internal" }

                # Server-side Security Level Routing Enforcement (F2)
                if ($secLevel -eq "L4_Confidential") {
                    Send-Json $Response 403 @{
                        ok = $false
                        blocked = $true
                        reason = "L4_Confidential(비밀) 등급 문서는 모든 AI 처리 및 외부 전송이 차단됩니다."
                    }
                    continue
                }

                $aiMode = if ($settings.ai -and $settings.ai.mode) { $settings.ai.mode } else { "local_rule" }

                if ($secLevel -eq "L3_Restricted" -and $aiMode -eq "gemini") {
                    Send-Json $Response 403 @{
                        ok = $false
                        blocked = $true
                        reason = "L3_Restricted(대외비) 등급 문서는 외부 클라우드 AI(Gemini) 전송이 차단됩니다. 내부 폐쇄망 LLM 또는 오프라인 로컬 엔진을 사용하세요."
                    }
                    continue
                }

                if ($aiMode -eq "gemini" -and $settings.ai.geminiApiKey) {
                    $model = if ($settings.ai.geminiModel) { $settings.ai.geminiModel } else { "gemini-2.5-flash" }
                    $apiUrl = "https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=$($settings.ai.geminiApiKey)"
                    $reqObj = @{
                        system_instruction = @{ parts = @(@{ text = $payload.systemPrompt }) }
                        contents = @(@{ role = "user"; parts = @(@{ text = $payload.userPrompt }) })
                        generationConfig = @{ temperature = 0.2 }
                    }
                    $reqJson = $reqObj | ConvertTo-Json -Depth 10
                    $reqBytes = $Utf8NoBom.GetBytes($reqJson)
                    try {
                        $resp = Invoke-RestMethod -Method Post -Uri $apiUrl -ContentType "application/json; charset=utf-8" -Body $reqBytes -TimeoutSec 45
                        $text = $resp.candidates[0].content.parts[0].text
                        Send-Json $Response 200 @{ ok = $true; engine = "gemini ($model)"; text = $text }
                    } catch {
                        Send-Json $Response 200 @{ ok = $true; fallback = $true; engine = "local_rule"; warning = "Gemini API 호출 실패로 로컬 분석 엔진으로 전환되었습니다: $($_.Exception.Message)" }
                    }
                    continue
                }

                if ($aiMode -eq "internal_llm" -and $settings.ai.internalEndpoint) {
                    $endpoint = $settings.ai.internalEndpoint.TrimEnd("/") + "/v1/chat/completions"
                    $model = if ($settings.ai.internalModel) { $settings.ai.internalModel } else { "local-llm" }
                    $reqObj = @{
                        model = $model
                        temperature = 0.2
                        messages = @(
                            @{ role = "system"; content = $payload.systemPrompt },
                            @{ role = "user"; content = $payload.userPrompt }
                        )
                    }
                    $reqJson = $reqObj | ConvertTo-Json -Depth 10
                    $reqBytes = $Utf8NoBom.GetBytes($reqJson)
                    try {
                        $resp = Invoke-RestMethod -Method Post -Uri $endpoint -ContentType "application/json; charset=utf-8" -Body $reqBytes -TimeoutSec 45
                        $text = $resp.choices[0].message.content
                        Send-Json $Response 200 @{ ok = $true; engine = "internal_llm ($model)"; text = $text }
                    } catch {
                        Send-Json $Response 200 @{ ok = $true; fallback = $true; engine = "local_rule"; warning = "내부 폐쇄망 LLM 연결 실패로 오프라인 로컬 엔진으로 전환되었습니다: $($_.Exception.Message)" }
                    }
                    continue
                }

                Send-Json $Response 200 @{ ok = $true; fallback = $true; engine = "local_rule" }
                continue
            }

            # Static File Serving
            $relPath = if ($Path -eq "/" -or [string]::IsNullOrEmpty($Path)) { "index.html" } else { $Path.TrimStart("/") -replace "/", "\" }
            if ($relPath.Contains("..")) {
                Send-Response $Response 403 "text/plain; charset=utf-8" "Forbidden"
                continue
            }
            $fullPath = Join-Path $PublicDir $relPath
            if (Test-Path $fullPath -PathType Leaf) {
                $mime = Get-MimeType $fullPath
                $fileBytes = [System.IO.File]::ReadAllBytes($fullPath)
                $Response.StatusCode = 200
                $Response.ContentType = $mime
                $Response.Headers.Add("Cache-Control", "no-store")
                $Response.ContentLength64 = $fileBytes.Length
                $Response.OutputStream.Write($fileBytes, 0, $fileBytes.Length)
                $Response.OutputStream.Close()
            } else {
                Send-Response $Response 404 "text/plain; charset=utf-8" "Not Found: $Path"
            }
        } catch {
            try {
                Send-Json $Response 500 @{ ok = $false; error = $_.Exception.Message }
            } catch {}
        }
    }
} finally {
    $Listener.Stop()
    $Listener.Close()
}
