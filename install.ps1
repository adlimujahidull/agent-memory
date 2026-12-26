# One-step installer for Windows: wires every detected harness, then runs doctor. Extra args go to `init`.
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$nodeMajor = [int](& node -e "console.log(process.versions.node.split('.')[0])" 2>$null)
if ($LASTEXITCODE -ne 0 -or $nodeMajor -lt 20) { Write-Error "Node >= 20 is required."; exit 1 }

$out = (& node dist/cli.js init --yes @args 2>&1) | Out-String
if ($LASTEXITCODE -ne 0) { Write-Host $out; Write-Error "init failed."; exit 1 }
Write-Host $out
if ($out -match "nothing to do") {
    Write-Host "No harness detected (no ~/.claude, ~/.codex, ~/.config/opencode or ~/.gemini/config yet). Start your agent once, or run: .\install.ps1 --harnesses=claude-code"
    exit 1
}
& node dist/cli.js doctor
if ($LASTEXITCODE -ne 0) { Write-Error "doctor reported problems above."; exit 1 }

Write-Host "`nDone. Start a new session in your project to see the memory context."
Write-Host "- Codex: open the TUI once, run /hooks, approve session-start-codex.cmd (one-time)."
Write-Host "- Undo:  node ~\.agent-memory\bin\cli.js remove   (your notes are kept)"
