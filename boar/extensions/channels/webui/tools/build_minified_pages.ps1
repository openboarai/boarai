param(
    [string]$Source = (Join-Path $PSScriptRoot '..\static\js\pages\sessions.js'),
    [string]$Destination = (Join-Path $PSScriptRoot '..\static\js\pages\sessions.min.js')
)

$ErrorActionPreference = 'Stop'
$js = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $Source).Path)
# Terser treats Vue markup as opaque strings. Only trim the component templates,
# retaining newlines (Vue uses them to distinguish whitespace between elements).
$templates = '(?ms)^(?:  template: |const SESSION_TOOLBAR_SNIPPET = )`\r?\n.*?^ *`[,;]'
$js = [regex]::Replace($js, $templates, {
    param($match)
    $markup = $match.Value -replace '(?s)<!--.*?-->', ''
    return $markup -replace '\r?\n[ \t]*', "`n"
})
$temp = [IO.Path]::GetTempFileName()
try {
    [IO.File]::WriteAllText($temp, $js, [Text.UTF8Encoding]::new($false))
    & npx --yes terser@5.51.4 $temp --compress --mangle --comments false -o $Destination
    if ($LASTEXITCODE -ne 0) { throw "Terser failed with exit code $LASTEXITCODE" }
    Write-Output "Built $Destination"
} finally {
    Remove-Item -LiteralPath $temp -ErrorAction SilentlyContinue
}
