[CmdletBinding()]
param(
  [string]$AdminUser = "postgres",
  [string]$Psql = "C:\Program Files\PostgreSQL\18\bin\psql.exe",
  [string]$DbHost = "127.0.0.1",
  [int]$DbPort = 5432
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$envPath = Join-Path $root ".env.test"

if (-not (Test-Path -LiteralPath $Psql)) {
  throw "No se encontró psql en $Psql"
}

$service = Get-Service -Name "postgresql-x64-18" -ErrorAction SilentlyContinue
if (-not $service) {
  Write-Warning "No se encontró el servicio postgresql-x64-18; se intentará conectar igualmente."
} elseif ($service.Status -ne "Running") {
  throw "El servicio postgresql-x64-18 no está en ejecución (estado: $($service.Status))."
}

function Read-PlainSecret([string]$prompt) {
  $secure = Read-Host -AsSecureString $prompt
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try {
    [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}

function New-TestPassword {
  $bytes = New-Object byte[] 32
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($bytes)
  } finally {
    $rng.Dispose()
  }
  [Convert]::ToBase64String($bytes).TrimEnd("=").Replace("+", "-").Replace("/", "_")
}

function Protect-Diagnostic([string]$text) {
  $clean = $text
  foreach ($secret in @($adminPassword, $appPassword, $migratorPassword)) {
    if (-not [string]::IsNullOrEmpty($secret)) {
      $clean = $clean.Replace($secret, "[REDACTADO]")
    }
  }
  $clean = [regex]::Replace($clean, "(?i)(PASSWORD\s+)'[^']*'", '$1''[REDACTADO]''')
  $clean = [regex]::Replace($clean, "(?i)(password\s*=\s*)\S+", '$1[REDACTADO]')
  if ([string]::IsNullOrWhiteSpace($clean)) {
    return "psql no devolvió detalle."
  }
  return $clean.Trim()
}

function Invoke-Psql([string]$database, [string]$sql, [string]$label) {
  $start = New-Object Diagnostics.ProcessStartInfo
  $start.FileName = $Psql
  $start.Arguments = "-X -q -v ON_ERROR_STOP=1 -w -h `"$DbHost`" -p $DbPort -U `"$AdminUser`" -d `"$database`""
  $start.UseShellExecute = $false
  $start.RedirectStandardInput = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $start.EnvironmentVariables["PGPASSWORD"] = $adminPassword
  $start.EnvironmentVariables["PGCONNECT_TIMEOUT"] = "5"
  $process = [Diagnostics.Process]::Start($start)
  try {
    $process.StandardInput.Write($sql)
    $process.StandardInput.Close()
    $null = $process.StandardOutput.ReadToEnd()
    $stderr = $process.StandardError.ReadToEnd()
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) {
      throw "No se pudo $label sobre $database (código $($process.ExitCode)). Detalle: $(Protect-Diagnostic $stderr)"
    }
  } finally {
    $process.Dispose()
  }
}

function New-EnvFileContent([string]$appPassword, [string]$migratorPassword) {
  @"
TEST_DB_HOST=127.0.0.1
TEST_DB_PORT=5432
TEST_DB_NAME=lct_test
TEST_APP_USER=lct_test_app
TEST_APP_PASSWORD=$appPassword
TEST_MIGRATOR_USER=lct_test_migrator
TEST_MIGRATOR_PASSWORD=$migratorPassword
"@
}

$adminPassword = Read-PlainSecret "Contraseña de PostgreSQL para $AdminUser"
if ([string]::IsNullOrWhiteSpace($adminPassword)) {
  throw "No se ingresó la contraseña administrativa."
}

$appPassword = $null
$migratorPassword = $null
$databaseSql = $null
$schemaSql = $null
$content = $null
$tempEnvPath = $null
$rotated = $false
$completed = $false

try {
  Invoke-Psql "postgres" "SELECT 1;" "conectar como $AdminUser"

  if (Test-Path -LiteralPath $envPath) {
    $answer = Read-Host ".env.test ya existe. Escribe S para reemplazarlo"
    if ($answer -notin @("S", "s", "Sí", "sí", "SI", "si")) {
      throw "Aprovisionamiento cancelado; no se modificó .env.test ni se rotaron credenciales."
    }
  }

  $appPassword = New-TestPassword
  $migratorPassword = New-TestPassword

  # Se prepara el contenido en un temporal antes de tocar credenciales y se
  # publica solo si el aprovisionamiento completa, para no perder las nuevas
  # contraseñas si falla un paso intermedio.
  $content = New-EnvFileContent $appPassword $migratorPassword
  $tempEnvPath = "$envPath.tmp"
  [IO.File]::WriteAllText($tempEnvPath, $content, (New-Object Text.UTF8Encoding($false)))

  $databaseSql = @"
\set ON_ERROR_STOP on
SELECT 'CREATE ROLE lct_test_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lct_test_app')\gexec
SELECT 'CREATE ROLE lct_test_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lct_test_migrator')\gexec
ALTER ROLE lct_test_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '$appPassword';
ALTER ROLE lct_test_migrator NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '$migratorPassword';
SELECT 'CREATE DATABASE lct_test'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'lct_test')\gexec
REVOKE ALL ON DATABASE lct_test FROM PUBLIC;
GRANT CONNECT ON DATABASE lct_test TO lct_test_app, lct_test_migrator;
"@
  $rotated = $true
  Invoke-Psql "postgres" $databaseSql "crear roles y base de prueba"

  $schemaSql = @"
\set ON_ERROR_STOP on
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO lct_test_app;
GRANT USAGE, CREATE ON SCHEMA public TO lct_test_migrator;
"@
  Invoke-Psql "lct_test" $schemaSql "configurar privilegios del esquema"

  [System.IO.File]::Copy($tempEnvPath, $envPath, $true)
  Remove-Item -LiteralPath $tempEnvPath -Force
  $completed = $true
  try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls $envPath /inheritance:r /grant:r "${identity}:(R,W)" | Out-Null
  } catch {
    Write-Warning "No se pudieron restringir permisos de .env.test; revísalos manualmente."
  }

  Write-Host "Aprovisionamiento completado. lct_test está listo y .env.test quedó actualizado."
} finally {
  if ($tempEnvPath -and (Test-Path -LiteralPath $tempEnvPath)) {
    Remove-Item -LiteralPath $tempEnvPath -Force -ErrorAction SilentlyContinue
  }
  if ($rotated -and -not $completed) {
    Write-Warning "El aprovisionamiento no completó; es posible que las credenciales de prueba se hayan rotado. Vuelve a ejecutar el script para sincronizar .env.test."
  }
  $adminPassword = $null
  $appPassword = $null
  $migratorPassword = $null
  $databaseSql = $null
  $schemaSql = $null
  $content = $null
  $tempEnvPath = $null
}
