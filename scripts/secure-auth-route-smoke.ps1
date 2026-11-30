param(
  [Parameter(Mandatory = $false)]
  [ValidateSet("route-audit", "e2e-production-smoke")]
  [string] $Mode = "route-audit",

  [Parameter(Mandatory = $false)]
  [string] $Email = $env:E2E_AUTH_EMAIL,

  [Parameter(Mandatory = $false)]
  [string] $PasswordFile = $env:E2E_AUTH_PASSWORD_FILE,

  [Parameter(Mandatory = $false)]
  [string] $AppBaseUrl = $(if ($env:E2E_BASE_URL) { $env:E2E_BASE_URL } else { "https://app.dz23.com.br" }),

  [Parameter(Mandatory = $false)]
  [string] $PublicBaseUrl = $(if ($env:PUBLIC_BASE_URL) { $env:PUBLIC_BASE_URL } else { "https://www.dz23.com.br" }),

  [Parameter(Mandatory = $false)]
  [string] $ApiBaseUrl = $(if ($env:VITE_API_URL) { $env:VITE_API_URL } else { "https://api.dz23.com.br" }),

  [Parameter(Mandatory = $false)]
  [switch] $DryRun
)

$ErrorActionPreference = "Stop"

function ConvertTo-PlainText {
  param([Parameter(Mandatory = $true)][securestring] $SecureValue)

  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecureValue)
  try {
    [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    if ($bstr -ne [IntPtr]::Zero) {
      [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
  }
}

function Set-Or-ClearEnv {
  param(
    [Parameter(Mandatory = $true)][string] $Name,
    [AllowNull()][string] $Value
  )

  if ([string]::IsNullOrEmpty($Value)) {
    Remove-Item "Env:$Name" -ErrorAction SilentlyContinue
  } else {
    Set-Item "Env:$Name" $Value
  }
}

if ([string]::IsNullOrWhiteSpace($Email)) {
  $Email = Read-Host "E2E auth email"
}

if ([string]::IsNullOrWhiteSpace($Email)) {
  throw "E2E auth email is required."
}

$createdPasswordFile = $false
$effectivePasswordFile = $PasswordFile

if ([string]::IsNullOrWhiteSpace($effectivePasswordFile)) {
  if ($DryRun) {
    $effectivePasswordFile = $null
  } else {
    $securePassword = Read-Host "E2E auth password" -AsSecureString
    $plainPassword = ConvertTo-PlainText -SecureValue $securePassword
    try {
      if ([string]::IsNullOrEmpty($plainPassword)) {
        throw "E2E auth password is required."
      }

      $effectivePasswordFile = Join-Path ([IO.Path]::GetTempPath()) ("dz23-e2e-password-{0}.txt" -f ([Guid]::NewGuid().ToString("N")))
      Set-Content -LiteralPath $effectivePasswordFile -Value $plainPassword -NoNewline -Encoding utf8
      $createdPasswordFile = $true
    } finally {
      $plainPassword = $null
      if ($securePassword) {
        $securePassword.Dispose()
      }
    }
  }
}

if (-not $DryRun -and -not (Test-Path -LiteralPath $effectivePasswordFile -PathType Leaf)) {
  throw "E2E password file was not found."
}

$previousEnv = @{
  E2E_AUTH_EMAIL = $env:E2E_AUTH_EMAIL
  E2E_AUTH_PASSWORD = $env:E2E_AUTH_PASSWORD
  E2E_AUTH_PASSWORD_FILE = $env:E2E_AUTH_PASSWORD_FILE
  E2E_BASE_URL = $env:E2E_BASE_URL
  PUBLIC_BASE_URL = $env:PUBLIC_BASE_URL
  VITE_API_URL = $env:VITE_API_URL
  ROUTE_AUDIT_AUTH = $env:ROUTE_AUDIT_AUTH
  ROUTE_AUDIT_HEADLESS = $env:ROUTE_AUDIT_HEADLESS
}

try {
  Set-Or-ClearEnv -Name "E2E_AUTH_EMAIL" -Value $Email
  Remove-Item Env:E2E_AUTH_PASSWORD -ErrorAction SilentlyContinue
  if ($DryRun -and [string]::IsNullOrWhiteSpace($effectivePasswordFile)) {
    Remove-Item Env:E2E_AUTH_PASSWORD_FILE -ErrorAction SilentlyContinue
  } else {
    Set-Or-ClearEnv -Name "E2E_AUTH_PASSWORD_FILE" -Value $effectivePasswordFile
  }
  Set-Or-ClearEnv -Name "E2E_BASE_URL" -Value $AppBaseUrl
  Set-Or-ClearEnv -Name "PUBLIC_BASE_URL" -Value $PublicBaseUrl
  Set-Or-ClearEnv -Name "VITE_API_URL" -Value $ApiBaseUrl

  Write-Host "Secure authenticated smoke configuration:"
  Write-Host "- mode: $Mode"
  Write-Host "- E2E_AUTH_EMAIL: set"
  Write-Host "- E2E_AUTH_PASSWORD_FILE: $(if ([string]::IsNullOrWhiteSpace($effectivePasswordFile)) { "missing" } else { "set" })"
  Write-Host "- E2E_AUTH_PASSWORD: unset"
  Write-Host "- E2E_BASE_URL: $AppBaseUrl"
  Write-Host "- PUBLIC_BASE_URL: $PublicBaseUrl"
  Write-Host "- VITE_API_URL: $ApiBaseUrl"

  if ($DryRun) {
    Write-Host "Dry run only. No browser login was executed."
    $script:SmokeExitCode = 0
    return
  }

  if ($Mode -eq "route-audit") {
    Set-Or-ClearEnv -Name "ROUTE_AUDIT_AUTH" -Value "true"
    Set-Or-ClearEnv -Name "ROUTE_AUDIT_HEADLESS" -Value "true"
    npm run audit:routes
    $script:SmokeExitCode = $LASTEXITCODE
    return
  }

  npm run smoke:e2e:prod
  $script:SmokeExitCode = $LASTEXITCODE
} finally {
  foreach ($entry in $previousEnv.GetEnumerator()) {
    Set-Or-ClearEnv -Name $entry.Key -Value $entry.Value
  }

  if ($createdPasswordFile -and (Test-Path -LiteralPath $effectivePasswordFile -PathType Leaf)) {
    Remove-Item -LiteralPath $effectivePasswordFile -Force
  }
}

exit $script:SmokeExitCode
