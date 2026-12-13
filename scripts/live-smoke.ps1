$ErrorActionPreference = 'Stop'
$taskRoot = Split-Path $PSScriptRoot -Parent
$approvalBase = 'https://approval.chenmilin.xyz'
$demoBase = 'https://ai-access-demo.2648740368-855.workers.dev'
$configText = [IO.File]::ReadAllText('D:\Users\26487\Obsidian Vault\阿\中间件配置.md')
$adminKey = [regex]::Match($configText, '(?m)^ADMIN_API_KEY\s*=\s*(.+?)\s*$').Groups[1].Value.Trim()
if (-not $adminKey) { throw 'Administrator key unavailable' }
$siteSession = [Microsoft.PowerShell.Commands.WebRequestSession]::new()
$adminHeaders = @{ Authorization = 'Bearer ' + $adminKey }
function Call-Json($Base, $Path, $Method = 'GET', $Value = $null, $Headers = @{}, $Session = $null) {
 $parameters = @{ Uri = $Base + $Path; Method = $Method; Headers = $Headers; SkipHttpErrorCheck = $true; TimeoutSec = 30 }
 if ($null -ne $Value) { $parameters.Body = [Text.Encoding]::UTF8.GetBytes(($Value | ConvertTo-Json -Depth 20 -Compress)); $parameters.ContentType = 'application/json; charset=utf-8' }
 if ($null -ne $Session) { $parameters.WebSession = $Session }
 $response = $null
 for ($attempt = 0; $attempt -lt 4; $attempt++) {
  try { $response = Invoke-WebRequest @parameters; break }
  catch {
   if ($attempt -eq 3) { throw "Transport error on $Method $Base$Path : $($_.Exception.Message)" }
   Start-Sleep -Milliseconds 500
  }
 }
 $data = $null
 try { $data = $response.Content | ConvertFrom-Json } catch {}
 return @{ Status = [int]$response.StatusCode; Data = $data; Raw = $response.Content }
}
function Assert-Status($Response, $Expected, $Name) {
 if ($Response.Status -ne $Expected) { throw "$Name expected $Expected, got $($Response.Status): $($Response.Raw)" }
}
function Detail($Id) { return (Call-Json $approvalBase ('/api/workflows/requests/' + $Id) 'GET' $null $adminHeaders).Data.data }
function Wait-Notice($Id, $Position) {
 for ($attempt = 0; $attempt -lt 15; $attempt++) {
  $details = Detail $Id
  if ($details.steps[$Position - 1].delivery_status -eq 'sent') { return $details }
  Start-Sleep -Milliseconds 400
 }
 throw 'Approval notification was not delivered in time'
}
$health = Call-Json $approvalBase '/api/health'
Assert-Status $health 200 'Existing worker health'
$demoHealth = Call-Json $demoBase '/api/health'
Assert-Status $demoHealth 200 'Mock website health'
$unauthorized = Call-Json $approvalBase '/api/workflows/templates'
Assert-Status $unauthorized 401 'Administrator protection'
$login = Call-Json $demoBase '/api/session' 'POST' $null (@{ Authorization = 'Bearer ' + $adminKey; Origin = $demoBase }) $siteSession
Assert-Status $login 200 'Mock session'
$siteHeaders = @{ Origin = $demoBase }
$locked = Call-Json $demoBase '/api/use' 'POST' @{ feature = 'AI 写作助手' } $siteHeaders $siteSession
Assert-Status $locked 403 'Feature initially locked'
$submission = Call-Json $demoBase '/api/apply' 'POST' @{ external_id = 'smoke-approve-' + [guid]::NewGuid().ToString(); fields = @{ feature = 'AI 写作助手'; reason = '[自动验收] 两人串行审批后自动开通，模拟数据。' } } $siteHeaders $siteSession
Assert-Status $submission 201 'Mock website submits through external API'
$approvedId = $submission.Data.approval_id
$before = Wait-Notice $approvedId 1
if ($before.steps[1].status -ne 'waiting' -or $before.current_step -ne 1) { throw 'Second step started too early' }
$early = Call-Json $approvalBase ('/api/workflows/requests/' + $approvedId + '/mock-decision') 'POST' @{ position = 2; actor = 'mock-reviewer-2'; decision = 'approve' } $adminHeaders
Assert-Status $early 409 'Cannot approve out of order'
$first = Call-Json $approvalBase ('/api/workflows/requests/' + $approvedId + '/mock-decision') 'POST' @{ position = 1; actor = 'mock-reviewer-1'; decision = 'approve' } $adminHeaders
Assert-Status $first 200 'First reviewer approval'
$afterFirst = Wait-Notice $approvedId 2
if ($afterFirst.status -ne 'pending') { throw 'First approval incorrectly completed request' }
$stillLocked = Call-Json $demoBase '/api/use' 'POST' @{ feature = 'AI 写作助手' } $siteHeaders $siteSession
Assert-Status $stillLocked 403 'Feature stays locked until all reviewers approve'
$second = Call-Json $approvalBase ('/api/workflows/requests/' + $approvedId + '/mock-decision') 'POST' @{ position = 2; actor = 'mock-reviewer-2'; decision = 'approve' } $adminHeaders
Assert-Status $second 200 'Second reviewer approval'
$finished = Detail $approvedId
if ($finished.status -ne 'approved' -or $finished.notification_status -ne 'sent') { throw ('Final callback failed: ' + ($finished | ConvertTo-Json -Depth 20 -Compress)) }
$unlocked = Call-Json $demoBase '/api/use' 'POST' @{ feature = 'AI 写作助手' } $siteHeaders $siteSession
Assert-Status $unlocked 200 'Feature actually unlocked after signed callback'
$rejectSubmission = Call-Json $demoBase '/api/apply' 'POST' @{ external_id = 'smoke-reject-' + [guid]::NewGuid().ToString(); fields = @{ feature = 'AI 代码助手'; reason = '[自动验收] 驳回后立即终止，不开通权限，模拟数据。' } } $siteHeaders $siteSession
Assert-Status $rejectSubmission 201 'Rejection scenario submission'
$rejectedId = $rejectSubmission.Data.approval_id
$null = Wait-Notice $rejectedId 1
$rejection = Call-Json $approvalBase ('/api/workflows/requests/' + $rejectedId + '/mock-decision') 'POST' @{ position = 1; actor = 'mock-reviewer-1'; decision = 'reject' } $adminHeaders
Assert-Status $rejection 200 'First reviewer rejection'
$rejected = Detail $rejectedId
if ($rejected.status -ne 'rejected' -or $rejected.steps[1].status -ne 'cancelled') { throw 'Rejection did not stop the chain' }
$denied = Call-Json $demoBase '/api/use' 'POST' @{ feature = 'AI 代码助手' } $siteHeaders $siteSession
Assert-Status $denied 403 'Rejected request does not grant access'
$legacy = Call-Json $approvalBase '/api/dashboard/approvals' 'GET' $null $adminHeaders
Assert-Status $legacy 200 'Historical records preserved'
$report = [PSCustomObject]@{ verified_at = (Get-Date).ToUniversalTime().ToString('o'); approval_url = $approvalBase + '/admin'; demo_url = $demoBase; approved_request = $approvedId; rejected_request = $rejectedId; approval_status = $finished.status; result_notification = $finished.notification_status; feature_access_after_approval = $unlocked.Status; feature_access_after_rejection = $denied.Status; historical_records = $legacy.Data.total }
$artifactDir = Join-Path $taskRoot 'artifacts'
[IO.Directory]::CreateDirectory($artifactDir) | Out-Null
$report | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $artifactDir 'live-verification.json') -Encoding utf8
$report | ConvertTo-Json -Compress
