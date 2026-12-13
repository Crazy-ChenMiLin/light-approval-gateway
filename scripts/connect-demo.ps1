$ErrorActionPreference = 'Stop'
$taskRoot = Split-Path $PSScriptRoot -Parent
$configText = [IO.File]::ReadAllText('D:\Users\26487\Obsidian Vault\阿\中间件配置.md')
$adminKey = [regex]::Match($configText, '(?m)^ADMIN_API_KEY\s*=\s*(.+?)\s*$').Groups[1].Value.Trim()
if (-not $adminKey) { throw 'Administrator key was not found in the configured local note.' }
$headers = @{ Authorization = 'Bearer ' + $adminKey }
$approvalBase = 'https://approval.chenmilin.xyz'
$setup = Invoke-RestMethod -Uri ($approvalBase + '/api/workflows/setup-demo') -Method Post -Headers $headers
$integration = Invoke-RestMethod -Uri ($approvalBase + '/api/workflows/templates/ai-access/integration') -Headers $headers
$secretPath = Join-Path $taskRoot '.env.production'
$envText = [IO.File]::ReadAllText($secretPath)
$envText = [regex]::Replace($envText, '(?m)^SUBMIT_KEY=.*\r?\n?', '')
[IO.File]::WriteAllText($secretPath, $envText.TrimEnd() + "`nSUBMIT_KEY=" + $integration.data.key + "`n", [Text.UTF8Encoding]::new($false))
[PSCustomObject]@{ Template = $setup.data.slug; PublishedVersion = $setup.data.version; DemoCredentialSaved = $true } | ConvertTo-Json -Compress
