$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

$port = if ($env:PORT) { [int]$env:PORT } else { 8000 }
$url = "http://127.0.0.1:$port"

function Test-PortOpen {
  param([int]$Port)

  try {
    $tcp = New-Object System.Net.Sockets.TcpClient
    $async = $tcp.BeginConnect("127.0.0.1", $Port, $null, $null)
    $success = $async.AsyncWaitHandle.WaitOne(1000, $false)
    if ($success -and $tcp.Connected) {
      $tcp.EndConnect($async)
      $tcp.Close()
      return $true
    }
    $tcp.Close()
    return $false
  } catch {
    return $false
  }
}

if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  throw "npm nao encontrado. Instale o Node.js 24+ antes de iniciar a aplicacao."
}

if (-not (Get-Command python -ErrorAction SilentlyContinue)) {
  Write-Warning "python nao encontrado. O modo fiel definitivo depende de Python + pycolmap."
} else {
  try {
    python -c "import pycolmap" *> $null
  } catch {
    Write-Warning "pycolmap nao encontrado. Instale com: python -m pip install pycolmap"
  }
}

if (Test-PortOpen -Port $port) {
  Write-Host "Aplicacao ja esta respondendo em $url"
  Start-Process $url
  exit 0
}

Write-Host "Validando build..."
npm run build | Out-Host

Write-Host "Iniciando backend local em $url ..."
$process = Start-Process -FilePath "npm.cmd" -ArgumentList "run", "start" -WorkingDirectory $root -PassThru

$deadline = (Get-Date).AddSeconds(45)
do {
  Start-Sleep -Milliseconds 750
  if (Test-PortOpen -Port $port) {
    Write-Host "Aplicacao iniciada com sucesso."
    Start-Process $url
    exit 0
  }
} while ((Get-Date) -lt $deadline -and -not $process.HasExited)

if ($process.HasExited) {
  throw "O servidor encerrou antes de abrir a porta $port."
}

throw "Timeout ao iniciar a aplicacao em $url."
