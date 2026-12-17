# Windows CLI launcher for codex-auto-session-grouper.
# Finds the bundled Codex Node runtime when node.exe is not on PATH.
param(
  [Parameter(Position = 0, ValueFromRemainingArguments = $true)]
  [string[]]$CliArgs
)
$ErrorActionPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$nodeExe = $env:CODEX_AUTO_GROUPER_NODE
if (-not $nodeExe -or -not (Test-Path -LiteralPath $nodeExe)) {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { $nodeExe = $cmd.Source }
}
if (-not $nodeExe) {
  $runtimeRoot = Join-Path $env:LOCALAPPDATA 'OpenAI\Codex\runtimes\cua_node'
  $candidates = Get-ChildItem -LiteralPath $runtimeRoot -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -notlike '.*' } |
    ForEach-Object { Join-Path $_.FullName 'bin\node.exe' } |
    Where-Object { Test-Path -LiteralPath $_ } |
    Sort-Object { (Get-Item -LiteralPath $_).LastWriteTime } -Descending
  if ($candidates) { $nodeExe = @($candidates)[0] }
}
if (-not $nodeExe) {
  Write-Error 'No Node.js runtime found. Set CODEX_AUTO_GROUPER_NODE to node.exe.'
  exit 1
}
$cli = Join-Path $PSScriptRoot 'grouper.mjs'
& $nodeExe $cli @CliArgs
exit $LASTEXITCODE
