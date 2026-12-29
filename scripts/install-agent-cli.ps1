[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$install = Join-Path $env:LOCALAPPDATA 'HoYoCalendarTools/agent-cli'
$bin = (npm.cmd prefix -g).Trim()
if ($LASTEXITCODE -ne 0 -or !$bin) { throw 'Cannot find the npm global command directory.' }
$files = @(
    'package.json', 'skills/hoyocalendar/SKILL.md',
    'src/cli/calendar.js', 'src/cli/proposal.js', 'src/cli/cloud.js',
    'src/cli/cloud-client.js', 'src/cli/cloud-events.js', 'src/cli/cloud-workflow.js',
    'src/core/date-utils.js', 'src/core/event-store.js'
)
foreach ($file in $files) {
    $target = Join-Path $install $file
    New-Item -ItemType Directory -Force (Split-Path $target -Parent) | Out-Null
    Copy-Item -LiteralPath (Join-Path $repo $file) -Destination $target
}
New-Item -ItemType Directory -Force $bin | Out-Null
$shim = Join-Path $bin 'hoyocalendar.cmd'
[IO.File]::WriteAllText($shim, "@echo off`r`nnode `"%LOCALAPPDATA%\HoYoCalendarTools\agent-cli\src\cli\calendar.js`" %*`r`n", [Text.Encoding]::ASCII)
$codex = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$homes = @($codex)
$claude = Join-Path $env:USERPROFILE '.claude'
if (Test-Path -LiteralPath $claude) { $homes += $claude }
foreach ($agentHome in $homes) {
    $skill = Join-Path $agentHome 'skills/hoyocalendar'
    New-Item -ItemType Directory -Force (Join-Path $skill 'agents') | Out-Null
    foreach ($file in 'SKILL.md','agents/openai.yaml') {
        Copy-Item -LiteralPath (Join-Path $repo "skills/hoyocalendar/$file") -Destination (Join-Path $skill $file)
    }
    $rules = if ($agentHome -eq $codex) { 'AGENTS.md' } else { 'CLAUDE.md' }
    $rulesPath = Join-Path $agentHome $rules
    $rule = 'When a conversation yields a concrete commitment, appointment, deadline, or follow-up, use the hoyocalendar skill to ask whether to schedule it. Write only after user consent.'
    if (!(Test-Path -LiteralPath $rulesPath) -or !([IO.File]::ReadAllText($rulesPath).Contains($rule))) {
        [IO.File]::AppendAllText($rulesPath, "`r`n$rule`r`n", [Text.UTF8Encoding]::new($false))
    }
}
Write-Output $shim
