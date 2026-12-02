# ST-G portable SERVER preview. Not the Tauri desktop app or a Windows service.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$node = Join-Path $PSScriptRoot 'node.exe'
if (-not (Test-Path -LiteralPath $node)) { throw 'Bundled node.exe is missing. Extract the complete release ZIP.' }
# Keep data outside the extracted application so upgrades/uninstall do not erase it.
if (-not $env:STG_DATA_DIR) { $env:STG_DATA_DIR = Join-Path $env:LOCALAPPDATA 'ST-G\ServerPreview' }
if (-not [IO.Path]::IsPathRooted($env:STG_DATA_DIR)) { throw 'STG_DATA_DIR must be an absolute path.' }
New-Item -ItemType Directory -Force -Path $env:STG_DATA_DIR | Out-Null
$env:STORAGE_BACKEND = 'local'
$env:HOSTNAME = '127.0.0.1'
if (-not $env:PORT) { $env:PORT = '3000' }
$portNumber = 0
if (-not [int]::TryParse($env:PORT, [ref]$portNumber) -or $portNumber -lt 1 -or $portNumber -gt 65535) { throw 'PORT must be between 1 and 65535.' }
$env:NEXT_PUBLIC_APP_URL = "http://localhost:$portNumber"
# Fail rather than migrating an inherited cloud database by accident.
foreach ($name in @('TURSO_DATABASE_URL','DIRECT_DATABASE_URL','DATABASE_URL','TURSO_AUTH_TOKEN','DIRECT_DATABASE_AUTH_TOKEN')) {
  if ([Environment]::GetEnvironmentVariable($name)) { throw "Unset $name before starting the local portable preview. It only uses its local SQLite database." }
}
$marker = Join-Path $env:STG_DATA_DIR 'preview-admin-configured'
if (-not (Test-Path -LiteralPath $marker)) {
  Write-Host 'ST-G local storage server preview: first administrator setup'
  $env:INITIAL_ADMIN_EMAIL = Read-Host 'Administrator email'
  $secure = Read-Host 'Unique password (at least 12 characters)' -AsSecureString
  $confirm = Read-Host 'Confirm password' -AsSecureString
  $passwordPtr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  $confirmPtr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($confirm)
  try {
    $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordPtr)
    $confirmation = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($confirmPtr)
    if ($password -cne $confirmation) { throw 'Passwords do not match.' }
    $env:INITIAL_ADMIN_PASSWORD = $password
    & $node 'scripts/migrate.mjs'
    if ($LASTEXITCODE -ne 0) { throw 'Administrator setup or database migration failed.' }
    # The marker has no password/token. Existing users are never overwritten.
    [IO.File]::WriteAllText($marker, "Administrator setup ran. The database is the source of truth.`n")
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordPtr)
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($confirmPtr)
    Remove-Item Env:INITIAL_ADMIN_PASSWORD -ErrorAction SilentlyContinue
    Remove-Item Env:INITIAL_ADMIN_EMAIL -ErrorAction SilentlyContinue
    $password = $null; $confirmation = $null; $secure.Dispose(); $confirm.Dispose()
  }
} else {
  # Upgrades run migrations before serving. No default/shared password exists.
  Remove-Item Env:INITIAL_ADMIN_EMAIL -ErrorAction SilentlyContinue
  Remove-Item Env:INITIAL_ADMIN_PASSWORD -ErrorAction SilentlyContinue
  & $node 'scripts/migrate.mjs'
  if ($LASTEXITCODE -ne 0) { throw 'Database migration failed. Server was not started.' }
}
# Generate a new process-lifetime operator grant; never write it to disk or logs.
$random = [Security.Cryptography.RandomNumberGenerator]::Create()
$key = New-Object byte[] 32
try { $random.GetBytes($key) } finally { $random.Dispose() }
$env:STG_LOCAL_MANAGEMENT_TOKEN = [Convert]::ToBase64String($key)
[Array]::Clear($key, 0, $key.Length)
Write-Host ''
Write-Host 'Development preview only. This console must stay open; closing it stops storage.'
Write-Host 'Tauri, Windows service/autostart, managed Cloudflare Tunnel and installer are NOT included.'
Write-Host "Application data: $env:STG_DATA_DIR"
Write-Host "Open http://localhost:$portNumber/admin/login in your browser."
Write-Host 'To authorize drive approvals, the operator token can be copied to the Windows clipboard.'
$copy = Read-Host 'Copy this process-lifetime operator token to clipboard? (type YES)'
if ($copy -ceq 'YES') {
  Set-Clipboard -Value $env:STG_LOCAL_MANAGEMENT_TOKEN
  Write-Host 'Paste it into Drives & Volumes, then clear your clipboard and clipboard history.'
}
# Do not auto-open the browser before the actual server is ready.
try {
  & $node 'server.js'
  if ($LASTEXITCODE -ne 0) { throw "Server exited with code $LASTEXITCODE" }
} finally {
  Remove-Item Env:STG_LOCAL_MANAGEMENT_TOKEN -ErrorAction SilentlyContinue
}
