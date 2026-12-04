# plan-lens installer / updater for Windows.
#
#   irm https://raw.githubusercontent.com/SuperPyonchiX/plan-lens/main/install.ps1 | iex
#
# Run the same line again to update. Messages are ASCII only so that Windows
# PowerShell 5.1 shows them correctly whatever the file encoding.
#
# Environment variables (optional):
#   PLAN_LENS_DIR   install folder (default: %USERPROFILE%\.plan-lens\app)
#   PLAN_LENS_REPO  git URL to clone (default: the GitHub repository)

& {
  $ErrorActionPreference = 'Stop'
  $repo = if ($env:PLAN_LENS_REPO) { $env:PLAN_LENS_REPO } else { 'https://github.com/SuperPyonchiX/plan-lens.git' }
  $dir = if ($env:PLAN_LENS_DIR) { $env:PLAN_LENS_DIR } else { Join-Path $env:USERPROFILE '.plan-lens\app' }

  function Fail($message) {
    Write-Host "plan-lens: $message" -ForegroundColor Red
    # Throw instead of 'exit': with 'irm | iex', exit would close the user's window.
    throw 'plan-lens install stopped.'
  }

  if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Fail 'git was not found. Install it first (for example: winget install Git.Git), then open a new window and run this again.'
  }
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Fail 'Node.js was not found. Install Node.js 18 or later (for example: winget install OpenJS.NodeJS.LTS), then open a new window and run this again.'
  }
  # 'node --version' prints e.g. v24.11.1. (Do not pass quoted JS to node: PowerShell 5.1 drops inner quotes.)
  $major = [int](((node --version) | Out-String).Trim().TrimStart('v').Split('.')[0])
  if ($major -lt 18) { Fail "Node.js 18 or later is required (found $major)." }

  if (Test-Path (Join-Path $dir '.git')) {
    Write-Host "plan-lens: updating $dir"
    git -C $dir pull --ff-only --quiet
    if ($LASTEXITCODE -ne 0) { Fail "git pull failed in $dir. Remove the folder and run this again." }
  } elseif (Test-Path $dir) {
    Fail "$dir exists but is not a git checkout. Remove it or set PLAN_LENS_DIR, then run this again."
  } else {
    Write-Host "plan-lens: installing to $dir"
    git clone --depth 1 --quiet $repo $dir
    if ($LASTEXITCODE -ne 0) { Fail "git clone failed: $repo" }
  }

  # Stop a viewer that is still running old code. The next hook starts the new one.
  Get-CimInstance Win32_Process -Filter "name='node.exe'" |
    Where-Object { $_.CommandLine -match 'plan-lens\.js"?\s+serve' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

  $cli = Join-Path $dir 'bin\plan-lens.js'
  node $cli install
  if ($LASTEXITCODE -ne 0) { Fail 'registering the hooks failed. See the message above.' }

  Write-Host ''
  Write-Host 'plan-lens: done.' -ForegroundColor Green
  Write-Host '  - Start a new Claude Code / Codex session and use Plan Mode. The plan opens in your browser when it is submitted.'
  Write-Host '  - Codex only: run /hooks once and trust the plan-lens hooks.'
  Write-Host '  - Viewer: http://127.0.0.1:47321/'
  Write-Host "  - Uninstall: node `"$cli`" uninstall   (then delete $dir)"
}
