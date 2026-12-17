# Windows launcher for the Codex Stop hook.
# Uses the bundled Codex Node runtime so end users do not need Node on PATH.
$ErrorActionPreference = 'SilentlyContinue'
try {
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [Console]::InputEncoding = $utf8
  [Console]::OutputEncoding = $utf8
  $payload = [Console]::In.ReadToEnd()

  $nodeExe = $env:CODEX_AUTO_GROUPER_NODE
  if (-not $nodeExe -or -not (Test-Path -LiteralPath $nodeExe)) {
    $nodeExe = $null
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
    $candidates = Get-ChildItem -LiteralPath 'D:\dsh-home\work\tools' -Recurse -Filter 'node.exe' -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending
    if ($candidates) { $nodeExe = @($candidates)[0].FullName }
  }
  if (-not $nodeExe) { exit 0 }
  $hook = Join-Path $PSScriptRoot 'stop.mjs'
  if (-not (Test-Path -LiteralPath $hook)) { exit 0 }
  $payload | & $nodeExe $hook | Out-Null
} catch {
  # Hooks are best-effort and must never break the Codex turn.
}
exit 0
