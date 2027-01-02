# Starts Orbit with a double-click on "Start Orbit.cmd", on a computer that may
# have nothing installed: gets Docker Desktop, asks for a first password, starts
# Orbit and opens it. Needs only what comes with Windows. Every step looks before
# it acts, so running it again after a restart or a failure carries on.
#
# ASCII only: Windows PowerShell 5.1 misreads anything else in a file like this.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent

function Say($text) { Write-Host "  $text" }
function Stop-Here($text) { Write-Host ''; Write-Host "  $text" -ForegroundColor Yellow; Write-Host ''; exit 1 }

function Find-Docker {
  foreach ($base in "$env:LOCALAPPDATA\Programs\DockerDesktop", "$env:ProgramFiles\Docker\Docker") {
    if (Test-Path "$base\Docker Desktop.exe") { return $base }
  }
}

function Test-Engine { cmd /c 'docker info >nul 2>&1'; return $LASTEXITCODE -eq 0 }

function Install-Docker {
  $pc = Get-CimInstance Win32_ComputerSystem
  $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
  if (-not $pc.HypervisorPresent -and -not $cpu.VirtualizationFirmwareEnabled) {
    Stop-Here 'Virtualization is turned off on this computer, and Docker needs it. Turn it on in the BIOS or UEFI settings, then start Orbit again.'
  }
  Say 'Orbit runs inside Docker Desktop, which is not on this computer yet.'
  Say 'It is a download of about 600 MB, from docker.com. It is free for personal use and'
  Say 'small companies; larger ones need a paid plan: https://www.docker.com/pricing'
  if ((Read-Host '  Install it now? (y/n)') -notmatch '^y') { Stop-Here 'Nothing was installed.' }

  cmd /c 'wsl.exe --version >nul 2>&1'
  if ($LASTEXITCODE -ne 0) {
    Say 'First, a part of Windows that Docker needs. Windows will ask for permission.'
    try { $wsl = Start-Process wsl.exe '--install', '--no-distribution' -Verb RunAs -Wait -PassThru }
    catch { Stop-Here 'Windows was not given permission, so nothing was installed.' }
    if ($wsl.ExitCode -ne 0) { Stop-Here "Windows could not add it (error $($wsl.ExitCode)). Run Windows Update, then start Orbit again." }
    Stop-Here 'Done. Now restart the computer, then start Orbit again to carry on.'
  }

  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
  $setup = Join-Path $env:TEMP "orbit-docker-setup-$PID.exe"
  try {
    Say 'Downloading Docker Desktop...'
    curl.exe -fL --progress-bar -o $setup "https://desktop.docker.com/win/main/$arch/Docker%20Desktop%20Installer.exe"
    if ($LASTEXITCODE -ne 0) { Stop-Here 'The download failed. Check the internet connection, then start Orbit again.' }
    # About to be run, so it has to be what Docker published.
    $signed = Get-AuthenticodeSignature $setup
    if ($signed.Status -ne 'Valid' -or $signed.SignerCertificate.Subject -notmatch '^CN=Docker Inc,') {
      Stop-Here 'The download is not signed by Docker, so it was not run.'
    }
    Say 'Installing Docker Desktop. This takes a few minutes...'
    $done = Start-Process $setup 'install', '--user', '--quiet' -Wait -PassThru
    if ($done.ExitCode -ne 0) { Stop-Here "Docker Desktop could not be installed (error $($done.ExitCode))." }
  } finally { Remove-Item $setup -ErrorAction SilentlyContinue }
}

function Start-Engine {
  if (Get-Command docker -ErrorAction SilentlyContinue) { if (Test-Engine) { return } }
  if (-not (Find-Docker)) { Install-Docker }
  $base = Find-Docker
  if (-not $base) { Stop-Here 'Docker Desktop was installed, but cannot be found. Restart the computer, then start Orbit again.' }
  # A program installed a moment ago is not on this window's PATH yet.
  $env:Path = "$base\resources\bin;$env:Path"
  if (Test-Engine) { return }
  Say 'Starting Docker. If it shows its terms, accept them to carry on...'
  Start-Process "$base\Docker Desktop.exe"
  $until = (Get-Date).AddMinutes(10)
  while (-not (Test-Engine)) {
    if ((Get-Date) -gt $until) { Stop-Here 'Docker did not start. Open Docker Desktop, see what it says, then start Orbit again.' }
    Start-Sleep 3
  }
}

function New-Secret {
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  return -join ($bytes | ForEach-Object { $_.ToString('x2') })
}

# The same settings ./orbit up writes, taken from that script so there is one copy.
function New-EnvText([string]$Password, [int]$Cpus, [string]$User) {
  $orbit = [IO.File]::ReadAllText("$root\orbit")
  if ($orbit -notmatch '(?s)cat <<TEMPLATE\r?\n(.*?\n)TEMPLATE') { throw 'no settings template in the orbit script' }
  $secret = New-Secret
  return $Matches[1].Replace("`r", '').Replace('${1}', $secret).Replace('${3}', "$Cpus").Replace('${4}', $User).Replace('${2}', $Password)
}

function Read-Secret($ask) { return (New-Object Net.NetworkCredential '', (Read-Host $ask -AsSecureString)).Password }

function Read-Account {
  while ($true) {
    $user = Read-Host '  Username for the admin account (press Enter for admin)'
    if (-not $user) { $user = 'admin' }
    if ($user -match '^[A-Za-z0-9_.-]{2,64}$') { break }
    Say 'Use 2 to 64 letters, numbers, dots, dashes or underscores.'
  }
  while ($true) {
    $password = Read-Secret '  Password, at least 8 characters'
    $again = Read-Secret '  The same password again'
    if ($password -cne $again) { Say 'Those two were different. Try again.' }
    elseif ($password.Length -lt 8) { Say 'Use at least 8 characters.' }
    elseif ($password.Contains("'")) { Say "The first password cannot contain a single quote (')." }
    else { return @{ User = $user; Password = $password } }
  }
}

function Test-Volume($name) { cmd /c "docker volume inspect $name >nul 2>&1"; return $LASTEXITCODE -eq 0 }

# Which Orbit this start is about. The same questions and rules as ensure_env in the
# orbit script: one that is already here is never overwritten.
function Initialize-Env {
  $file = "$root\.env"
  $old = if (Test-Path $file) { [IO.File]::ReadAllText($file) }
  $volume = if ($old -match '(?m)^DATA_VOLUME=["'']?([\w.-]+)') { $Matches[1] } else { 'orbit-data' }
  $data = Test-Volume $volume
  $new = $true
  if ($old -or $data) {
    $who = if ($old -match '(?m)^ADMIN_USERNAME=["'']?([\w.-]+)') { " (admin account: $($Matches[1]))" }
    Say "Orbit has been set up here before$who."
    Say '  1  Carry on with it: same accounts, tabs and website logins'
    Say '  2  Start new: empty, with a new admin account. The old one is kept, switched off'
    $choices = '', '1', '2'
    if (docker ps -q -f 'name=^orbit$') {
      Say '  3  Stop it: it is running now. Everything is kept for the next start'
      $choices += '3'
    }
    do { $answer = Read-Host '  Type a number (press Enter for 1)' } until ($answer -in $choices)
    if ($answer -eq '3') {
      docker compose down
      Say 'Orbit is stopped. To start it again, open it the same way.'
      Start-Sleep 3
      exit 0
    }
    $new = $answer -eq '2'
    Write-Host ''
  }
  if (-not $new -and $old) { return }

  if ($new) { $account = Read-Account }
  else {
    Say 'Its settings file is missing, so its admin account is needed once more.'
    $account = @{ User = (Read-Host '  Username'); Password = (Read-Secret '  Password') }
  }
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  if ($old) {
    Move-Item $file "$file.old-$stamp"
    # What belongs to this computer, such as the port, stays as it was.
    $keep = $old -split '\r?\n' | Where-Object { $_ -notmatch '^\s*(export\s+)?(SESSION_SECRET|ADMIN_USERNAME|ADMIN_PASSWORD|DATA_VOLUME)=' }
    $text = ($keep -join "`n").TrimEnd() + "`nSESSION_SECRET=$(New-Secret)`nADMIN_USERNAME=$($account.User)`nADMIN_PASSWORD='$($account.Password)'`n"
    Say "To go back to the old one, rename .env.old-$stamp to .env and start Orbit again."
  } else {
    $text = New-EnvText $account.Password ([Math]::Min(6, [int](docker info --format '{{.NCPU}}'))) $account.User
  }
  if ($new -and $data) { $volume = "orbit-data-$stamp" }
  if ($volume -ne 'orbit-data') { $text += "DATA_VOLUME=$volume`n" }
  [IO.File]::WriteAllText($file, $text, (New-Object Text.UTF8Encoding $false))
  Say "Sign in as $($account.User)."
}

function Add-Shortcut {
  $link = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Orbit.lnk'
  $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
  $shortcut.TargetPath = "$root\Start Orbit.cmd"
  $shortcut.WorkingDirectory = $root
  $shortcut.IconLocation = "$root\scripts\orbit.ico"
  $shortcut.Save()
  Say 'There is now an Orbit icon on the desktop. Next time, start it from there.'
}

function Get-EnvValue($name, $default) {
  if ((Get-Content "$root\.env" -Raw) -match "(?m)^$name=[""']?([\w.-]+)") { return $Matches[1] }
  return $default
}

function Set-Port($port) {
  $keep = [IO.File]::ReadAllText("$root\.env") -split '\r?\n' | Where-Object { $_ -notmatch '^\s*(export\s+)?APP_PORT=' }
  [IO.File]::WriteAllText("$root\.env", ($keep -join "`n").TrimEnd() + "`nAPP_PORT=$port`n", (New-Object Text.UTF8Encoding $false))
}

function Test-PortInUse($port) {
  $probe = New-Object Net.Sockets.TcpClient
  try { $probe.Connect('127.0.0.1', $port); return $true } catch { return $false } finally { $probe.Dispose() }
}

# The port chosen in the dashboard, if one is waiting. Orbit cannot move by itself:
# Docker publishes the port, from outside the container.
function Get-NextPort {
  $volume = Get-EnvValue 'DATA_VOLUME' 'orbit-data'
  if (-not (docker image ls -q orbit:latest) -or -not (Test-Volume $volume)) { return }
  $port = cmd /c "docker run --rm --network none -v ${volume}:/data:ro --entrypoint cat orbit:latest /data/next-port 2>nul"
  if ($port -match '^\d{4,5}$') { return $port }
}

# The address other devices can use. Nothing is sent: this only asks Windows which
# connection it would take.
function Get-LanAddress {
  $socket = New-Object Net.Sockets.UdpClient
  try { $socket.Connect('8.8.8.8', 53); return $socket.Client.LocalEndPoint.Address.ToString() }
  catch { return '' } finally { $socket.Dispose() }
}

function Start-Orbit {
  Set-Location $root
  Write-Host ''
  Start-Engine

  $first = -not (Test-Path .env)
  Initialize-Env

  Say $(if ($first) { 'Setting up Orbit. The first time takes several minutes...' } else { 'Starting Orbit...' })
  $was = Get-EnvValue 'APP_PORT' '3030'
  $port = $was
  $next = Get-NextPort
  if ($next -and $next -ne $was) {
    if (Test-PortInUse $next) { Say "Port $next, chosen in the dashboard, is used by another program. Staying on $was." }
    else {
      Say "Moving to port $next, as chosen in the dashboard. Everyone needs the new address."
      Set-Port $next
      $port = $next
    }
  }
  docker compose up -d --build
  if ($LASTEXITCODE -ne 0) {
    # Building needs the internet. Starting what was built before does not.
    $started = $false
    if (docker image ls -q orbit:latest) {
      Say 'Could not check for a newer version, so starting the one that is here...'
      docker compose up -d --no-build
      $started = $LASTEXITCODE -eq 0
      if (-not $started -and $port -ne $was) {
        Say "Orbit could not start on port $port, so going back to $was."
        Set-Port $was
        $port = $was
        docker compose up -d --no-build
        $started = $LASTEXITCODE -eq 0
      }
    }
    if (-not $started) { Stop-Here 'Orbit could not be started. The lines above say why.' }
  }

  # Already up, but an admin stopped the browser in it: starting Orbit means that too.
  if ((curl.exe -s -m 3 "http://127.0.0.1:$port/api/health") -match '"stopped"') { docker compose restart }
  $until = (Get-Date).AddMinutes(2)
  while ($true) {
    curl.exe -fs -m 3 -o NUL "http://127.0.0.1:$port/api/health"
    if ($LASTEXITCODE -eq 0) { break }
    if ((Get-Date) -gt $until) { Stop-Here 'Orbit started but does not answer yet. Wait a minute, then start it again.' }
    Start-Sleep 1
  }
  if ($first) { Add-Shortcut }
  # What the dashboard shows as the network address, and the chosen port is dealt with.
  $lan = Get-LanAddress
  docker exec orbit sh -c "echo '$lan' > /data/lan-address; rm -f /data/next-port"
  Say "On this computer:  http://127.0.0.1:$port"
  if ($lan) { Say "On your network:   http://${lan}:$port" }
  Say 'Orbit is running. Opening it in your browser.'
  Start-Process "http://127.0.0.1:$port"
  Start-Sleep 3
}

# Not when a test loads this file for its functions.
if ($MyInvocation.InvocationName -ne '.') {
  try { Start-Orbit } catch { Stop-Here "Something went wrong: $($_.Exception.Message)" }
}
