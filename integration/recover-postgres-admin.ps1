[CmdletBinding()]
param(
  [switch]$PreflightOnly,
  [switch]$ConfirmRecovery,
  [ValidateSet("None", "StopAndBackupAndWait", "StartService")]
  [string]$ElevatedAction = "None",
  [string]$StatusPath = "",
  [string]$DonePath = "",
  [int]$TimeoutSeconds = 900
)

$ErrorActionPreference = "Stop"

$ServiceName = "postgresql-x64-18"
$PgRoot = "C:\Program Files\PostgreSQL\18"
$DataDir = Join-Path $PgRoot "data"
$PostgresExe = Join-Path $PgRoot "bin\postgres.exe"
$PsqlExe = Join-Path $PgRoot "bin\psql.exe"
$PgIsReadyExe = Join-Path $PgRoot "bin\pg_isready.exe"
$Repo = Split-Path -Parent $PSScriptRoot
$HealthUrl = "http://127.0.0.1:3000/health"
$script:SingleUserProcess = $null
$script:PlainPassword = $null
$script:HelperCompleted = $false

function Write-Step([string]$message) {
  Write-Host ""
  Write-Host "== $message" -ForegroundColor Cyan
}

function Write-Ok([string]$message) {
  Write-Host "OK: $message" -ForegroundColor Green
}

function Test-IsElevated {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Assert-Elevated {
  if (-not (Test-IsElevated)) {
    throw "La fase auxiliar requiere PowerShell elevado."
  }
}

function Assert-NonElevated {
  if (Test-IsElevated) {
    throw "Ejecuta este script desde una consola normal, no elevada. El script solicitara UAC solo para las fases de servicio y respaldo."
  }
}

function Protect-Text([string]$text) {
  if ([string]::IsNullOrEmpty($text)) {
    return ""
  }
  $clean = $text
  if (-not [string]::IsNullOrEmpty($script:PlainPassword)) {
    $clean = $clean.Replace($script:PlainPassword, "[REDACTADO]")
  }
  $clean = [regex]::Replace($clean, "(?is)ALTER\s+ROLE\s+postgres\s+WITH\s+PASSWORD\s+'(?:[^']|'')*'", "[SQL REDACTADO]")
  $clean = [regex]::Replace($clean, "(?i)password\s*=\s*\S+", "password=[REDACTADO]")
  return $clean.Trim()
}

function Write-Status([string]$path, [hashtable]$status) {
  $directory = Split-Path -Parent $path
  if (-not (Test-Path -LiteralPath $directory)) {
    New-Item -ItemType Directory -Path $directory -ErrorAction Stop | Out-Null
  }
  $json = $status | ConvertTo-Json -Compress
  $temporary = "$path.tmp"
  [IO.File]::WriteAllText($temporary, $json, (New-Object Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $temporary -Destination $path -Force
}

function Read-Status([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) {
    return $null
  }
  try {
    return (Get-Content -LiteralPath $path -Raw -ErrorAction Stop | ConvertFrom-Json)
  } catch {
    return $null
  }
}

function Convert-SecureToPlain([Security.SecureString]$secure) {
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try {
    return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}

function Get-TestAdminState {
  $node = Get-Command node -ErrorAction Stop
  $code = @'
import { getEnv } from "./src/config/env.ts";
import { createDatabasePool } from "./src/config/database.ts";
const pool = createDatabasePool(getEnv());
try {
  const result = await pool.query(`
    SELECT
      current_database() AS db,
      current_user AS usr,
      (SELECT count(*)::int FROM pg_database WHERE datname = 'lct_test') AS lct_test_db,
      (SELECT count(*)::int FROM pg_roles WHERE rolname IN ('lct_test_app', 'lct_test_migrator')) AS lct_test_roles,
      (SELECT count(*)::int FROM information_schema.tables WHERE table_schema = 'public') AS tables,
      (SELECT count(*)::int FROM pg_roles) AS roles,
      (SELECT count(*)::int FROM public.users) AS users,
      (SELECT count(*)::int FROM public.pgmigrations) AS migrations,
      (SELECT md5(string_agg(table_name, ',' ORDER BY table_name)) FROM information_schema.tables WHERE table_schema = 'public') AS tables_md5,
      (SELECT md5(string_agg(rolname, ',' ORDER BY rolname)) FROM pg_roles) AS roles_md5,
      (SELECT md5(string_agg(username, ',' ORDER BY username)) FROM public.users) AS users_md5,
      (SELECT md5(string_agg(name, ',' ORDER BY name)) FROM public.pgmigrations) AS migrations_md5
  `);
  console.log(JSON.stringify(result.rows[0]));
} finally {
  await pool.end();
}
'@
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $node.Source
  $psi.Arguments = "--import tsx --input-type=module -"
  $psi.WorkingDirectory = $Repo
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.EnvironmentVariables["NODE_NO_WARNINGS"] = "1"
  $process = [Diagnostics.Process]::Start($psi)
  try {
    $outTask = $process.StandardOutput.ReadToEndAsync()
    $errTask = $process.StandardError.ReadToEndAsync()
    $process.StandardInput.Write($code)
    $process.StandardInput.Close()
    if (-not $process.WaitForExit(60000)) {
      try {
        $process.Kill()
        $process.WaitForExit(5000) | Out-Null
      } catch {
        # Se reporta el timeout; el proceso se intento terminar.
      }
      throw "La consulta de estado de lct_dev no termino a tiempo."
    }
    $process.WaitForExit()
    $stdout = $outTask.Result.Trim()
    $stderr = $errTask.Result.Trim()
    if ($process.ExitCode -ne 0) {
      throw "No se pudo consultar lct_dev: $(Protect-Text $stderr)"
    }
    if ([string]::IsNullOrWhiteSpace($stdout)) {
      throw "La consulta de estado de lct_dev no devolvio datos."
    }
    return ($stdout | ConvertFrom-Json)
  } finally {
    $process.Dispose()
  }
}

function Assert-TestDatabaseAbsent($state) {
  if ($null -eq $state) {
    throw "No se pudo leer el estado de la base."
  }
  if ($state.db -ne "lct_dev" -or $state.usr -ne "lct_app") {
    throw "Conexion inesperada: se esperaba lct_app sobre lct_dev."
  }
  if ([int]$state.lct_test_db -ne 0) {
    throw "lct_test ya existe. Este procedimiento no lo crea ni lo modifica; se detiene."
  }
  if ([int]$state.lct_test_roles -ne 0) {
    throw "Ya existen roles lct_test_*. Este procedimiento no los crea ni los modifica; se detiene."
  }
}

function Get-ProgramDataDirectory {
  # No se usa Get-Item/Get-PSDrive: el proveedor FileSystem puede devolver
  # ItemNotFound de forma intermitente en procesos elevados para C:\ProgramData.
  $path = [Environment]::GetFolderPath([Environment+SpecialFolder]::CommonApplicationData)
  if ([string]::IsNullOrWhiteSpace($path)) {
    $path = "C:\ProgramData"
  }
  if (-not [System.IO.Directory]::Exists($path)) {
    throw "No se pudo resolver el directorio ProgramData (valor obtenido: '$path')."
  }
  return $path
}

function Get-VolumeFreeBytes([string]$path) {
  $root = [System.IO.Path]::GetPathRoot($path)
  if ([string]::IsNullOrWhiteSpace($root)) {
    throw "No se pudo determinar la raiz del volumen para '$path'."
  }
  $drive = New-Object System.IO.DriveInfo($root)
  if (-not $drive.IsReady) {
    throw "El volumen '$root' no esta listo para calcular espacio libre."
  }
  return [int64]$drive.AvailableFreeSpace
}

function Get-FileManifest([string]$root) {
  $manifest = @{}
  $directories = Get-ChildItem -LiteralPath $root -Recurse -Directory -Force -ErrorAction Stop
  foreach ($directory in $directories) {
    if ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw "Se detecto un directorio con reparse point ($($directory.FullName)); el respaldo no se considera completo."
    }
  }
  $files = Get-ChildItem -LiteralPath $root -Recurse -File -Force -ErrorAction Stop
  foreach ($file in $files) {
    if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw "Se detecto un reparse point en el directorio de datos; el respaldo no se considera completo."
    }
    $relative = $file.FullName.Substring($root.Length).TrimStart("\")
    $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
    $manifest[$relative] = [pscustomobject]@{
      Length = $file.Length
      Hash = $hash
    }
  }
  return $manifest
}

function Compare-Manifests($source, $backup, [string]$backupPath) {
  if ($source.Count -ne $backup.Count) {
    throw "El respaldo no coincide en cantidad de archivos. Respaldo conservado en: $backupPath"
  }
  foreach ($key in $source.Keys) {
    if (-not $backup.ContainsKey($key)) {
      throw "Falta un archivo en el respaldo: $key. Respaldo conservado en: $backupPath"
    }
    if ($source[$key].Length -ne $backup[$key].Length -or $source[$key].Hash -ne $backup[$key].Hash) {
      throw "El respaldo no coincide en contenido para: $key. Respaldo conservado en: $backupPath"
    }
  }
}

function Set-SecureFolderAcl([string]$path) {
  & icacls.exe $path /inheritance:r /grant:r "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" | Out-Null
  if ($LASTEXITCODE -ne 0) {
    throw "No se pudieron restringir los permisos de la carpeta de respaldo."
  }
}

function New-ColdBackup {
  $tablespaceDir = Join-Path $DataDir "pg_tblspc"
  if (Test-Path -LiteralPath $tablespaceDir) {
    $tablespaces = Get-ChildItem -LiteralPath $tablespaceDir -Force -ErrorAction Stop
    if ($tablespaces) {
      throw "El cluster usa tablespaces. El respaldo en frio de este script no los cubre; se detiene."
    }
  }

  $sourceManifest = Get-FileManifest $DataDir
  $bytes = 0L
  foreach ($value in $sourceManifest.Values) {
    $bytes += [int64]$value.Length
  }

  $programData = Get-ProgramDataDirectory
  $free = Get-VolumeFreeBytes $programData
  if ($free -lt ($bytes * 2 + 100MB)) {
    throw "Espacio insuficiente en el volumen del respaldo para la copia en frio."
  }

  $backupRoot = Join-Path $programData "LCT-PostgreSQL-Backups"
  if (-not (Test-Path -LiteralPath $backupRoot)) {
    New-Item -ItemType Directory -Path $backupRoot -ErrorAction Stop | Out-Null
  }
  Set-SecureFolderAcl $backupRoot

  $backupPath = Join-Path $backupRoot ("cold-" + (Get-Date -Format "yyyyMMdd-HHmmss") + "-" + ([guid]::NewGuid().ToString("N").Substring(0, 8)))
  New-Item -ItemType Directory -Path $backupPath -ErrorAction Stop | Out-Null
  Set-SecureFolderAcl $backupPath

  & robocopy.exe $DataDir $backupPath /E /COPY:DAT /DCOPY:DAT /R:1 /W:1 /XJ /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) {
    throw "robocopy fallo al crear el respaldo. Respaldo conservado en: $backupPath"
  }

  $backupManifest = Get-FileManifest $backupPath
  Compare-Manifests $sourceManifest $backupManifest $backupPath

  $manifestPath = Join-Path $backupRoot ("SHA256SUMS-" + (Split-Path -Leaf $backupPath) + ".txt")
  $lines = @()
  foreach ($key in ($sourceManifest.Keys | Sort-Object)) {
    $lines += "$($sourceManifest[$key].Hash) *$key"
  }
  [IO.File]::WriteAllLines($manifestPath, $lines, (New-Object Text.UTF8Encoding($false)))

  return [pscustomobject]@{
    Path = $backupPath
    Files = $sourceManifest.Count
    Bytes = $bytes
    Manifest = $manifestPath
  }
}

function Test-NoPostgresOnDataDir {
  $processes = @(Get-CimInstance Win32_Process -Filter "Name = 'postgres.exe'" -ErrorAction SilentlyContinue)
  foreach ($process in $processes) {
    $commandLine = $process.CommandLine
    $executablePath = $process.ExecutablePath
    if ([string]::IsNullOrWhiteSpace($commandLine) -and [string]::IsNullOrWhiteSpace($executablePath)) {
      throw "No se puede determinar si un proceso postgres.exe usa el directorio de datos; se detiene por seguridad."
    }
    if ($commandLine -and $commandLine -match [regex]::Escape($DataDir)) {
      throw "Aun hay un proceso postgres.exe sobre el directorio de datos."
    }
  }
  if (Test-Path -LiteralPath (Join-Path $DataDir "postmaster.pid")) {
    throw "postmaster.pid sigue presente."
  }
  if (Test-Path -LiteralPath $PgIsReadyExe) {
    & $PgIsReadyExe -h 127.0.0.1 -p 5432 | Out-Null
    $isReadyCode = $LASTEXITCODE
    # 0=aceptando, 1=rechazando (hay postmaster), 2=sin respuesta, 3=sin intento.
    if ($isReadyCode -ne 2 -and $isReadyCode -ne 3) {
      throw "PostgreSQL sigue respondiendo en 127.0.0.1:5432 (pg_isready=$isReadyCode); no se considera detenido."
    }
  }
}

function Test-SingleUserActive {
  # Fail-safe: ante cualquier duda se considera activo y NO se inicia el servicio.
  if (Test-Path -LiteralPath (Join-Path $DataDir "postmaster.pid")) {
    return $true
  }
  try {
    $processes = @(Get-CimInstance Win32_Process -Filter "Name = 'postgres.exe'" -ErrorAction Stop)
  } catch {
    return $true
  }
  foreach ($process in $processes) {
    $commandLine = $process.CommandLine
    if ([string]::IsNullOrWhiteSpace($commandLine)) {
      return $true
    }
    if ($commandLine -match '--single' -or $commandLine -match [regex]::Escape($DataDir)) {
      return $true
    }
  }
  return $false
}

function Stop-PostgresService {
  $service = Get-Service -Name $ServiceName -ErrorAction Stop
  if ($service.Status -ne "Running") {
    throw "El servicio $ServiceName debe estar en ejecucion antes de iniciar la recuperacion."
  }

  Write-Step "Deteniendo el servicio PostgreSQL"
  Stop-Service -Name $ServiceName -ErrorAction Stop
  $deadline = (Get-Date).AddSeconds(60)
  do {
    Start-Sleep -Seconds 1
    $service.Refresh()
  } while ($service.Status -ne "Stopped" -and (Get-Date) -lt $deadline)

  if ($service.Status -ne "Stopped") {
    throw "El servicio no se detuvo por completo."
  }
  Test-NoPostgresOnDataDir
  Write-Ok "Servicio y procesos detenidos."
}

function Start-PostgresService {
  $service = Get-Service -Name $ServiceName -ErrorAction Stop
  if ($service.Status -ne "Running") {
    Start-Service -Name $ServiceName -ErrorAction Stop
  }
  $deadline = (Get-Date).AddSeconds(60)
  do {
    Start-Sleep -Seconds 1
    $service.Refresh()
  } while ($service.Status -ne "Running" -and (Get-Date) -lt $deadline)

  if ($service.Status -ne "Running") {
    throw "El servicio PostgreSQL no quedo activo."
  }
  if (Test-Path -LiteralPath $PgIsReadyExe) {
    $readyDeadline = (Get-Date).AddSeconds(30)
    $isReadyCode = -1
    do {
      & $PgIsReadyExe -h 127.0.0.1 -p 5432 | Out-Null
      $isReadyCode = $LASTEXITCODE
      if ($isReadyCode -ne 0) {
        Start-Sleep -Seconds 1
      }
    } while ($isReadyCode -ne 0 -and (Get-Date) -lt $readyDeadline)
    if ($isReadyCode -ne 0) {
      throw "El servicio esta Running pero PostgreSQL no acepta conexiones."
    }
  }
  Write-Ok "Servicio PostgreSQL activo."
}

function Invoke-SingleUserPasswordReset([string]$plainPassword) {
  Assert-NonElevated
  if ([string]::IsNullOrWhiteSpace($plainPassword)) {
    throw "No hay contrasena para procesar."
  }
  $escaped = $plainPassword.Replace("'", "''")
  $sql = "ALTER ROLE postgres WITH PASSWORD '$escaped';`n`n"

  $arguments = '--single -D "' + $DataDir + '" -j ' +
    '-c password_encryption=scram-sha-256 ' +
    '-c standard_conforming_strings=on ' +
    '-c client_encoding=UTF8 ' +
    '-c log_statement=none ' +
    '-c log_min_error_statement=panic ' +
    '-c logging_collector=off ' +
    '-c log_destination=stderr postgres'

  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $PostgresExe
  $psi.Arguments = $arguments
  $psi.WorkingDirectory = $DataDir
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true

  $process = [Diagnostics.Process]::Start($psi)
  $script:SingleUserProcess = $process
  try {
    $outTask = $process.StandardOutput.ReadToEndAsync()
    $errTask = $process.StandardError.ReadToEndAsync()
    $process.StandardInput.Write($sql)
    $process.StandardInput.Close()
    $sql = $null

    if (-not $process.WaitForExit(120000)) {
      try {
        $process.Kill()
        $process.WaitForExit(5000) | Out-Null
      } catch {
        # El proceso se deja reportado; no se inicia el servicio si sigue vivo.
      }
      throw "El modo mono-usuario no termino a tiempo. No se inicia el servicio automaticamente mientras el proceso pueda seguir vivo."
    }
    $process.WaitForExit()
    $stdout = $outTask.Result
    $stderr = $errTask.Result
    $combined = "$stdout`n$stderr"

    if ($process.ExitCode -ne 0) {
      throw "El modo mono-usuario fallo con codigo $($process.ExitCode): $(Protect-Text $combined)"
    }
    if ($combined -match "(?im)^\s*(ERROR|FATAL):") {
      throw "El modo mono-usuario reporto un error SQL: $(Protect-Text $combined)"
    }
  } finally {
    if ($process.HasExited) {
      $process.Dispose()
      $script:SingleUserProcess = $null
    }
  }
}

function Invoke-AdminVerification([string]$plainPassword) {
  $query = @'
SELECT current_user,
       current_setting('password_encryption'),
       (SELECT rolpassword LIKE 'SCRAM-SHA-256$%' FROM pg_authid WHERE rolname = 'postgres'),
       (SELECT count(*) FROM pg_hba_file_rules WHERE auth_method = 'trust');
'@
  $query = ($query -replace "\s+", " ").Trim()
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $PsqlExe
  $psi.Arguments = '-X -q -A -t -F "|" -v ON_ERROR_STOP=1 -w -h 127.0.0.1 -p 5432 -U postgres -d postgres -c "' + $query + '"'
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.WorkingDirectory = $PgRoot
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.EnvironmentVariables["PGPASSWORD"] = $plainPassword
  $psi.EnvironmentVariables["PGCONNECT_TIMEOUT"] = "5"

  $process = [Diagnostics.Process]::Start($psi)
  try {
    $outTask = $process.StandardOutput.ReadToEndAsync()
    $errTask = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit(30000)) {
      try {
        $process.Kill()
        $process.WaitForExit(5000) | Out-Null
      } catch {
        # Se reporta el timeout; el proceso se intento terminar.
      }
      throw "La verificacion administrativa no termino a tiempo."
    }
    $process.WaitForExit()
    $stdout = $outTask.Result.Trim()
    $stderr = $errTask.Result.Trim()
    if ($process.ExitCode -ne 0) {
      throw "No se pudo iniciar sesion como postgres: $(Protect-Text $stderr)"
    }
    if ([string]::IsNullOrWhiteSpace($stdout)) {
      throw "La verificacion administrativa no devolvio datos."
    }
  } finally {
    $process.Dispose()
  }

  $parts = $stdout -split "\|"
  if ($parts.Count -lt 4) {
    throw "Respuesta administrativa inesperada."
  }
  if ($parts[0] -ne "postgres") {
    throw "La sesion administrativa no corresponde al rol postgres."
  }
  if ($parts[1] -ne "scram-sha-256") {
    throw "password_encryption efectivo no es scram-sha-256."
  }
  if ($parts[2] -ne "t") {
    throw "El hash de postgres no es SCRAM-SHA-256."
  }
  if ([int]$parts[3] -ne 0) {
    throw "Se detectaron reglas trust activas en pg_hba_file_rules."
  }
  Write-Ok "Acceso administrativo y autenticacion SCRAM-SHA-256 verificados."
}

function Invoke-BackendHealth {
  try {
    $response = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec 5
    if ([int]$response.StatusCode -eq 200) {
      $payload = $response.Content | ConvertFrom-Json
      if ($payload.status -eq "ok" -and $payload.checks.database -eq "up") {
        Write-Ok "GET /health responde 200."
        return
      }
    }
  } catch {
    # Se intenta arrancar el backend solo si el puerto no esta ocupado.
  }

  $listener = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue
  if ($listener) {
    throw "El puerto 3000 esta ocupado pero GET /health no responde correctamente."
  }

  $node = Get-Command node -ErrorAction Stop
  $entryPoint = Join-Path $Repo "dist\server.js"
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $node.Source
  if (Test-Path -LiteralPath $entryPoint) {
    $psi.Arguments = 'dist/server.js'
  } else {
    $psi.Arguments = '--import tsx src/server.ts'
  }
  $psi.WorkingDirectory = $Repo
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.EnvironmentVariables["NODE_NO_WARNINGS"] = "1"

  $process = [Diagnostics.Process]::Start($psi)
  $outTask = $process.StandardOutput.ReadToEndAsync()
  $errTask = $process.StandardError.ReadToEndAsync()
  try {
    $deadline = (Get-Date).AddSeconds(25)
    do {
      Start-Sleep -Milliseconds 500
      try {
        $response = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec 3
        if ([int]$response.StatusCode -eq 200) {
          $payload = $response.Content | ConvertFrom-Json
          if ($payload.status -eq "ok" -and $payload.checks.database -eq "up") {
            Write-Ok "GET /health responde 200 con PostgreSQL disponible."
            return
          }
        }
      } catch {
        # Se sigue intentando hasta el plazo.
      }
      if ($process.HasExited) {
        break
      }
    } while ((Get-Date) -lt $deadline)

    if (-not $process.HasExited) {
      $process.Kill()
      $process.WaitForExit(5000) | Out-Null
    }
    $stderr = $errTask.Result
    throw "GET /health no respondio 200. Detalle: $(Protect-Text $stderr)"
  } finally {
    if (-not $process.HasExited) {
      $process.Kill()
      $process.WaitForExit(5000) | Out-Null
    }
    $process.Dispose()
  }
}

function Assert-PreflightEnvironment {
  Write-Step "Preflight de compatibilidad y privilegios"
  if ($PSVersionTable.PSVersion.Major -lt 5) {
    throw "Se requiere PowerShell 5.1 o superior."
  }
  foreach ($path in @($PostgresExe, $PsqlExe, $DataDir)) {
    if (-not (Test-Path -LiteralPath $path)) {
      throw "No existe la ruta requerida: $path"
    }
  }
  foreach ($file in @("PG_VERSION", "postgresql.conf", "pg_hba.conf")) {
    if (-not (Test-Path -LiteralPath (Join-Path $DataDir $file))) {
      throw "Falta el archivo requerido: $file"
    }
  }

  $version = (& $PostgresExe --version 2>&1 | Out-String).Trim()
  if ($version -notmatch "PostgreSQL\) 18\.7") {
    throw "Se esperaba PostgreSQL 18.7; se obtuvo: $version"
  }
  $help = (& $PostgresExe --help 2>&1 | Out-String)
  if ($help -notmatch "--single") {
    throw "El binario no documenta el modo mono-usuario."
  }

  $node = Get-Command node -ErrorAction Stop
  $nodeVersion = (& $node.Source --version 2>&1 | Out-String).Trim()
  if ($nodeVersion -notmatch "^v(\d+)\." -or [int]$Matches[1] -lt 24) {
    throw "Se requiere Node.js 24 o superior para las verificaciones."
  }
  if (-not (Test-Path -LiteralPath (Join-Path $Repo "node_modules\tsx\package.json"))) {
    throw "No esta instalado tsx en el backend."
  }

  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $isElevated = Test-IsElevated
  $service = Get-Service -Name $ServiceName -ErrorAction Stop
  $serviceInfo = Get-CimInstance Win32_Service -Filter "Name = '$ServiceName'" -ErrorAction Stop
  $serviceDataDirMatch = [regex]::Match([string]$serviceInfo.PathName, '-D\s+"?([^"]+)"?')
  if (-not $serviceDataDirMatch.Success) {
    throw "No se pudo determinar el parametro -D del servicio $ServiceName."
  }
  $serviceDataDir = $serviceDataDirMatch.Groups[1].Value.Trim()
  if ($serviceDataDir.TrimEnd("\") -ne $DataDir.TrimEnd("\")) {
    throw "El servicio $ServiceName usa otro directorio de datos ($serviceDataDir); se esperaba $DataDir."
  }
  $acl = Get-Acl -LiteralPath $DataDir
  $currentSid = $identity.User.Value
  $hasAdminAcl = $false
  $hasNetworkServiceAcl = $false
  $hasCurrentUserAcl = $false
  foreach ($ace in $acl.Access) {
    try {
      $sid = $ace.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
    } catch {
      continue
    }
    if ($ace.AccessControlType -eq "Allow" -and (($ace.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl)) {
      if ($sid -eq "S-1-5-32-544") {
        $hasAdminAcl = $true
      }
      if ($sid -eq "S-1-5-20") {
        $hasNetworkServiceAcl = $true
      }
      if ($sid -eq $currentSid) {
        $hasCurrentUserAcl = $true
      }
    }
  }

  $tablespaceDir = Join-Path $DataDir "pg_tblspc"
  if (Test-Path -LiteralPath $tablespaceDir) {
    $tablespaces = Get-ChildItem -LiteralPath $tablespaceDir -Force -ErrorAction Stop
    if ($tablespaces) {
      throw "El cluster usa tablespaces; el respaldo en frio de este script no los cubre."
    }
  }

  $pgVersion = (Get-Content -LiteralPath (Join-Path $DataDir "PG_VERSION") -Raw).Trim()
  $hbaHash = (Get-FileHash -LiteralPath (Join-Path $DataDir "pg_hba.conf") -Algorithm SHA256).Hash
  $confHash = (Get-FileHash -LiteralPath (Join-Path $DataDir "postgresql.conf") -Algorithm SHA256).Hash

  Write-Host "Usuario: $($identity.Name)"
  Write-Host "Elevado: $isElevated"
  Write-Host "Servicio: $($service.Status) / inicio: $($serviceInfo.StartName)"
  Write-Host "PostgreSQL: $version / PG_VERSION: $pgVersion / Node: $nodeVersion"
  Write-Host "Data directory: $DataDir"
  Write-Host "ACL Administrators FullControl: $hasAdminAcl"
  Write-Host "ACL NETWORK SERVICE FullControl: $hasNetworkServiceAcl"
  Write-Host "ACL usuario actual FullControl: $hasCurrentUserAcl"
  Write-Host "SHA256 pg_hba.conf: $hbaHash"
  Write-Host "SHA256 postgresql.conf: $confHash"

  $programDataDir = Get-ProgramDataDirectory
  $freeBytes = Get-VolumeFreeBytes $programDataDir
  Write-Host "ProgramData: $programDataDir (libre: $([math]::Round($freeBytes / 1GB, 2)) GB)"

  if ($pgVersion -ne "18") {
    throw "PG_VERSION no corresponde a PostgreSQL 18."
  }
  if (-not $hasAdminAcl -or -not $hasNetworkServiceAcl) {
    throw "El directorio de datos no conserva los permisos esperados para Administrators y NETWORK SERVICE."
  }
  if (-not $hasCurrentUserAcl) {
    throw "El usuario actual no tiene FullControl explicito sobre el directorio de datos; el modo mono-usuario no puede ejecutarse sin elevacion."
  }
  if ($service.Status -ne "Running") {
    throw "El servicio $ServiceName debe estar activo antes del preflight."
  }

  return [pscustomobject]@{
    PgVersion = $version
    PgVersionFile = $pgVersion
    HbaHash = $hbaHash
    ConfHash = $confHash
    ServiceStatus = $service.Status
    ServiceStartName = $serviceInfo.StartName
    Elevated = $isElevated
  }
}

function Invoke-ElevatedAction {
  Assert-Elevated
  if ([string]::IsNullOrWhiteSpace($StatusPath)) {
    throw "Falta -StatusPath en la fase auxiliar."
  }

  if ($ElevatedAction -eq "StartService") {
    try {
      Start-PostgresService
      Write-Status $StatusPath @{ ok = $true; phase = "done"; service = "Running" }
      return
    } catch {
      $errorType = $_.Exception.GetType().FullName
      $errorLine = $_.InvocationInfo.ScriptLineNumber
      Write-Status $StatusPath @{ ok = $false; phase = "error"; error = (Protect-Text $_.Exception.Message); errorType = $errorType; line = $errorLine }
      throw
    }
  }

  if ($ElevatedAction -eq "StopAndBackupAndWait") {
    if ([string]::IsNullOrWhiteSpace($DonePath)) {
      throw "Falta -DonePath en la fase auxiliar."
    }
    if ($TimeoutSeconds -lt 300) {
      Write-Status $StatusPath @{ ok = $false; phase = "error"; error = "TimeoutSeconds debe ser al menos 300 para superar la ventana del modo mono-usuario." }
      throw "TimeoutSeconds debe ser al menos 300 para superar la ventana del modo mono-usuario."
    }
    $serviceStopped = $false
    $step = "init"
    try {
      $service = Get-Service -Name $ServiceName -ErrorAction Stop
      if ($service.Status -ne "Running") {
        throw "El servicio $ServiceName debe estar activo para iniciar la recuperacion."
      }

      $hbaHash = (Get-FileHash -LiteralPath (Join-Path $DataDir "pg_hba.conf") -Algorithm SHA256).Hash
      $confHash = (Get-FileHash -LiteralPath (Join-Path $DataDir "postgresql.conf") -Algorithm SHA256).Hash

      $step = "stop-service"
      $serviceStopped = $true
      Stop-PostgresService
      $step = "cold-backup"
      $backup = New-ColdBackup
      Write-Status $StatusPath @{
        ok = $true
        phase = "ready"
        backupPath = $backup.Path
        backupManifest = $backup.Manifest
        files = $backup.Files
        bytes = $backup.Bytes
        hbaHash = $hbaHash
        confHash = $confHash
        serviceStopped = $true
      }

      $step = "wait-signal"
      $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
      while (-not (Test-Path -LiteralPath $DonePath) -and (Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 1
      }
      if (-not (Test-Path -LiteralPath $DonePath)) {
        # No se recibio la senal. Solo se inicia el servicio si es seguro:
        # sin postmaster.pid y sin ningun proceso postgres.exe en modo mono-usuario.
        if (Test-SingleUserActive) {
          Write-Status $StatusPath @{ ok = $false; phase = "timeout-blocked"; error = "No se recibio la senal y el modo mono-usuario parece seguir activo; el servicio NO se inicia automaticamente. Inicia manualmente con: Start-Service $ServiceName"; backupPath = $backup.Path }
          return
        }
        Write-Status $StatusPath @{ ok = $false; phase = "timeout"; error = "No se recibio la senal; se recupera el servicio porque no se detecta proceso mono-usuario activo."; backupPath = $backup.Path }
        Start-PostgresService
        Write-Status $StatusPath @{
          ok = $false
          phase = "timeout-started"
          error = "No se recibio la senal de finalizacion; el servicio se inicio sin confirmacion del restablecimiento."
          service = "Running"
          backupPath = $backup.Path
          backupManifest = $backup.Manifest
          hbaHash = $hbaHash
          confHash = $confHash
        }
        return
      }
      Write-Status $StatusPath @{ ok = $true; phase = "starting"; backupPath = $backup.Path }
      $step = "start-service"
      Start-PostgresService
      Write-Status $StatusPath @{
        ok = $true
        phase = "done"
        service = "Running"
        backupPath = $backup.Path
        backupManifest = $backup.Manifest
        hbaHash = $hbaHash
        confHash = $confHash
      }
      return
    } catch {
      $message = Protect-Text $_.Exception.Message
      $errorType = $_.Exception.GetType().FullName
      $errorLine = $_.InvocationInfo.ScriptLineNumber
      $errorCommand = $_.InvocationInfo.MyCommand.Name
      try {
        Write-Status $StatusPath @{
          ok = $false
          phase = "error"
          step = $step
          error = $message
          errorType = $errorType
          line = $errorLine
          command = $errorCommand
          serviceStopped = $serviceStopped
        }
      } catch {
        # El error original se propaga.
      }
      if ($serviceStopped) {
        try {
          Start-PostgresService
        } catch {
          Write-Warning "No se pudo recuperar el servicio en la fase auxiliar."
        }
      }
      throw
    }
  }

  throw "Fase auxiliar desconocida."
}

function Start-ElevatedHelper([string]$action, [string]$statusFile, [string]$doneFile) {
  $arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -ElevatedAction ' + $action + ' -StatusPath "' + $statusFile + '"'
  if (-not [string]::IsNullOrWhiteSpace($doneFile)) {
    $arguments += ' -DonePath "' + $doneFile + '"'
  }
  $arguments += ' -TimeoutSeconds ' + $TimeoutSeconds
  return Start-Process -FilePath "powershell.exe" -ArgumentList $arguments -Verb RunAs -PassThru -WindowStyle Hidden -ErrorAction Stop
}

function Wait-StatusPhase([string]$statusFile, [string[]]$phases, [int]$timeoutSeconds, $helperProcess) {
  $deadline = (Get-Date).AddSeconds($timeoutSeconds)
  do {
    $status = Read-Status $statusFile
    if ($null -ne $status) {
      if ($status.ok -eq $false) {
        throw "Fase elevada fallo: $($status.error)"
      }
      if ($phases -contains $status.phase) {
        return $status
      }
    }
    if ($null -ne $helperProcess) {
      $alive = Get-Process -Id $helperProcess.Id -ErrorAction SilentlyContinue
      if (-not $alive) {
        Start-Sleep -Milliseconds 200
        $fresh = Read-Status $statusFile
        if ($null -eq $fresh) {
          throw "La fase elevada termino sin escribir estado."
        }
        if ($fresh.ok -eq $false) {
          throw "Fase elevada fallo: $($fresh.error)"
        }
        if ($phases -contains $fresh.phase) {
          return $fresh
        }
        throw "La fase elevada termino en estado '$($fresh.phase)' sin alcanzar: $($phases -join ', ')."
      }
    }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  throw "La fase elevada no alcanzo el estado esperado: $($phases -join ', ')."
}

if ($ElevatedAction -ne "None") {
  try {
    Invoke-ElevatedAction
    exit 0
  } catch {
    exit 1
  }
}

if ($PreflightOnly -and $ConfirmRecovery) {
  throw "Use -PreflightOnly o -ConfirmRecovery, no ambos."
}
if (-not $PreflightOnly -and -not $ConfirmRecovery) {
  Write-Host "Uso:"
  Write-Host "  .\recover-postgres-admin.ps1 -PreflightOnly"
  Write-Host "  .\recover-postgres-admin.ps1 -ConfirmRecovery"
  exit 2
}

$preflight = $null
$caught = $null
$helper = $null
$helperStarted = $false
$preState = $null
$postState = $null
$plainPassword = $null
$securePassword = $null
$backupPath = $null
$backupManifest = $null
$hbaBefore = $null
$confBefore = $null
$statusFile = $null
$doneFile = $null

try {
  $preflight = Assert-PreflightEnvironment
  if ($PreflightOnly) {
    Write-Step "Preflight completado sin cambios"
    Write-Ok "El script esta listo. No se detuvo el servicio ni se modifico PostgreSQL."
    exit 0
  }

  Assert-NonElevated

  Write-Step "Solicitud de nueva contrasena administrativa"
  $secure1 = Read-Host -AsSecureString "Nueva contrasena de postgres"
  $secure2 = Read-Host -AsSecureString "Repite la nueva contrasena de postgres"
  $plain1 = Convert-SecureToPlain $secure1
  $plain2 = Convert-SecureToPlain $secure2
  try {
    if ($plain1 -cne $plain2) {
      throw "Las contrasenas no coinciden. No se modifico nada."
    }
    if ([string]::IsNullOrWhiteSpace($plain1)) {
      throw "La contrasena no puede estar vacia. No se modifico nada."
    }
    if ($plain1.Length -lt 12) {
      throw "La contrasena debe tener al menos 12 caracteres. No se modifico nada."
    }
    if ($plain1.Length -gt 256) {
      throw "La contrasena no debe superar 256 caracteres. No se modifico nada."
    }
    if ($plain1 -match "[\r\n`0]") {
      throw "La contrasena no puede contener saltos de linea ni caracteres de control. No se modifico nada."
    }
    if ($plain1 -notmatch '^[\x20-\x7E]+$') {
      throw "La contrasena solo puede usar caracteres ASCII imprimibles (sin acentos, enie, emoji ni otros caracteres no ASCII). No se modifico nada."
    }
    $securePassword = $secure1
  } finally {
    $plain1 = $null
    $plain2 = $null
    $secure1 = $null
    $secure2 = $null
  }

  $answer = Read-Host "Escribe RECUPERAR para detener el servicio y continuar"
  if ($answer -cne "RECUPERAR") {
    throw "Recuperacion cancelada. No se modifico nada."
  }

  Write-Step "Estado previo de lct_dev"
  $preState = Get-TestAdminState
  Assert-TestDatabaseAbsent $preState
  Write-Ok "lct_dev accesible como lct_app; tablas=$($preState.tables), usuarios=$($preState.users), migraciones=$($preState.migrations), roles=$($preState.roles)."

  $tempDir = Join-Path $env:TEMP ("lct-recovery-" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Path $tempDir -ErrorAction Stop | Out-Null
  $statusFile = Join-Path $tempDir "status.json"
  $doneFile = Join-Path $tempDir "done.signal"

  Write-Step "Solicitando fase elevada de servicio y respaldo"
  $helper = Start-ElevatedHelper "StopAndBackupAndWait" $statusFile $doneFile
  $helperStarted = $true
  $ready = Wait-StatusPhase $statusFile @("ready") 600 $helper
  $backupPath = $ready.backupPath
  $backupManifest = $ready.backupManifest
  $hbaBefore = $ready.hbaHash
  $confBefore = $ready.confHash
  Write-Ok "Respaldo verificado: $($ready.files) archivos, $([math]::Round([double]$ready.bytes / 1MB, 1)) MB."
  Write-Host "Ruta conservada (no se elimina automaticamente): $backupPath"

  $plainPassword = Convert-SecureToPlain $securePassword
  $securePassword = $null
  $script:PlainPassword = $plainPassword

  $serviceBeforeReset = Get-Service -Name $ServiceName -ErrorAction Stop
  if ($serviceBeforeReset.Status -ne "Stopped") {
    throw "El servicio PostgreSQL no esta detenido (estado: $($serviceBeforeReset.Status)); no se ejecutara el modo mono-usuario."
  }
  if (Test-Path -LiteralPath (Join-Path $DataDir "postmaster.pid")) {
    throw "postmaster.pid sigue presente; no se ejecutara el modo mono-usuario."
  }

  try {
    Write-Step "Restablecimiento en modo mono-usuario"
    Invoke-SingleUserPasswordReset $plainPassword
  } finally {
    $singleUserAlive = $script:SingleUserProcess -and -not $script:SingleUserProcess.HasExited
    if ($singleUserAlive) {
      Write-Warning "El proceso mono-usuario sigue activo; no se solicita iniciar el servicio."
    } elseif ($helperStarted -and -not (Test-Path -LiteralPath $doneFile)) {
      [IO.File]::WriteAllText($doneFile, "done", (New-Object Text.UTF8Encoding($false)))
    }
  }

  $done = Wait-StatusPhase $statusFile @("done") 180 $helper
  $script:HelperCompleted = $true
  Write-Ok "Servicio PostgreSQL activo."

  Write-Step "Verificacion administrativa"
  Invoke-AdminVerification $plainPassword

  Write-Step "Verificacion de autenticacion y pg_hba.conf"
  $hbaAfter = (Get-FileHash -LiteralPath (Join-Path $DataDir "pg_hba.conf") -Algorithm SHA256).Hash
  $confAfter = (Get-FileHash -LiteralPath (Join-Path $DataDir "postgresql.conf") -Algorithm SHA256).Hash
  if ($hbaAfter -ne $hbaBefore -or $hbaAfter -ne $preflight.HbaHash) {
    throw "pg_hba.conf cambio de hash; se requiere revision manual."
  }
  if ($confAfter -ne $confBefore -or $confAfter -ne $preflight.ConfHash) {
    throw "postgresql.conf cambio de hash; se requiere revision manual."
  }
  Write-Ok "pg_hba.conf y postgresql.conf conservan su hash."

  Write-Step "Estado posterior de lct_dev"
  $postState = Get-TestAdminState
  Assert-TestDatabaseAbsent $postState
  foreach ($field in @("db", "usr", "tables", "roles", "users", "migrations", "tables_md5", "roles_md5", "users_md5", "migrations_md5")) {
    if ($preState.$field -ne $postState.$field) {
      throw "Cambio inesperado en lct_dev: $field."
    }
  }
  Write-Ok "Tablas, roles, usuarios y migraciones de lct_dev se conservan."

  Write-Step "Verificacion del backend"
  Invoke-BackendHealth

  Write-Step "Recuperacion completada"
  Write-Ok "Servicio activo, postgres con SCRAM-SHA-256, lct_app/lct_dev accesibles y GET /health correcto."
  Write-Host "Respaldo conservado: $backupPath"
  Write-Host "Manifiesto: $backupManifest"
  Write-Host "No se elimino el respaldo. Solicita aprobacion antes de borrarlo."
  if ($tempDir -and (Test-Path -LiteralPath $tempDir)) {
    Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
  }
} catch {
  $caught = $_
} finally {
  # El servicio no puede iniciarse mientras el proceso mono-usuario siga vivo:
  # primero se garantiza su terminacion y solo despues se senaliza el arranque.
  if ($script:SingleUserProcess -and -not $script:SingleUserProcess.HasExited) {
    try {
      $script:SingleUserProcess.Kill()
      $script:SingleUserProcess.WaitForExit(5000) | Out-Null
    } catch {
      Write-Warning "El proceso mono-usuario sigue activo; no se debe iniciar el servicio hasta que termine."
    }
  }
  $singleUserStillAlive = $script:SingleUserProcess -and -not $script:SingleUserProcess.HasExited
  if ($singleUserStillAlive) {
    Write-Warning "Proceso mono-usuario aun activo tras intentar terminarlo; no se inicia el servicio automaticamente."
    Write-Warning "Cierra cualquier proceso 'postgres.exe --single' manualmente y luego inicia el servicio con: Start-Service $ServiceName"
  } else {
    if ($helperStarted -and -not $script:HelperCompleted) {
      try {
        if (-not (Test-Path -LiteralPath $doneFile)) {
          [IO.File]::WriteAllText($doneFile, "done", (New-Object Text.UTF8Encoding($false)))
        }
        $null = Wait-StatusPhase $statusFile @("done") 180 $helper
        $script:HelperCompleted = $true
      } catch {
        Write-Warning "No se pudo confirmar el arranque del servicio: $(Protect-Text $_.Exception.Message)"
      }
    }

    $service = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    $helperStillAlive = $false
    if ($null -ne $helper) {
      try {
        $helperStillAlive = -not $helper.HasExited
      } catch {
        $helperStillAlive = $true
      }
    }
    if ($helperStarted) {
      $serviceRunning = ($null -ne $service -and $service.Status -eq "Running")
      if (-not $serviceRunning) {
        $latestStatus = Read-Status $statusFile
        $policyBlocked = ($null -ne $latestStatus -and $latestStatus.phase -eq "timeout-blocked")
        if ($policyBlocked) {
          Write-Warning "La fase elevada determino que no era seguro iniciar el servicio (timeout-blocked)."
          Write-Warning "Limpiar procesos manualmente y luego iniciar con: Start-Service $ServiceName"
        } elseif (-not $helperStillAlive) {
          if (Test-SingleUserActive) {
            Write-Warning "Se detecta un posible proceso mono-usuario activo; no se inicia el servicio automaticamente."
            Write-Warning "Inicia el servicio manualmente con: Start-Service $ServiceName"
          } else {
            try {
              Write-Step "Recuperacion final del servicio PostgreSQL"
              $fallbackStatus = Join-Path $env:TEMP ("lct-recovery-start-" + [guid]::NewGuid().ToString("N") + ".json")
              $fallbackHelper = Start-ElevatedHelper "StartService" $fallbackStatus ""
              $null = Wait-StatusPhase $fallbackStatus @("done") 300 $fallbackHelper
              Write-Ok "Servicio PostgreSQL recuperado."
            } catch {
              Write-Warning "No se pudo recuperar el servicio automaticamente: $(Protect-Text $_.Exception.Message)"
              Write-Warning "Inicia el servicio manualmente con: Start-Service $ServiceName"
            }
          }
        } else {
          Write-Warning "La fase elevada aun esta en curso; no se inicia el servicio por separado. Si no termina, inicia manualmente con: Start-Service $ServiceName"
        }
      }
    }
  }

  $plainPassword = $null
  $securePassword = $null
  $script:PlainPassword = $null
}

if ($caught) {
  Write-Host ""
  Write-Host "ERROR: $(Protect-Text $caught.Exception.Message)" -ForegroundColor Red
  if ($backupPath) {
    Write-Host "Respaldo conservado: $backupPath"
  }
  exit 1
}
