param(
    [Parameter(Mandatory)][string]$Source,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$ExpectedSha256,
    [Parameter(Mandatory)][string]$Worksheet,
    [Parameter(Mandatory)][string[]]$Cells,
    [Parameter(Mandatory)][string]$SurveyRoot,
    [ValidateRange(1, 30)][int]$HeaderLastRow = 6,
    [ValidatePattern('^[A-Z]{1,2}$')][string]$LastColumn = 'I'
)
$ErrorActionPreference = 'Stop'
$sourcePath = (Get-Item -LiteralPath $Source).FullName
if ([IO.Path]::GetExtension($sourcePath) -ine '.xls') { throw 'Expected a source XLS workbook.' }
if ((Get-FileHash -LiteralPath $sourcePath -Algorithm SHA256).Hash.ToLowerInvariant() -cne $ExpectedSha256) {
    throw 'Workbook does not match the registered SHA-256.'
}
if ([string]::IsNullOrWhiteSpace($Worksheet) -or $Worksheet.Length -gt 31) { throw 'Invalid worksheet.' }
$sheetBytes = [Text.Encoding]::UTF8.GetBytes($Worksheet)
$sha256 = [Security.Cryptography.SHA256]::Create()
try {
    $sheetKey = [BitConverter]::ToString($sha256.ComputeHash($sheetBytes)).Replace('-', '').ToLowerInvariant()
} finally { $sha256.Dispose() }
$root = (Get-Item -LiteralPath $SurveyRoot).FullName
$cache = Join-Path $root ('evidence-preview\' + $ExpectedSha256 + '\' + $sheetKey)
[IO.Directory]::CreateDirectory($cache) | Out-Null
$pending = foreach ($cell in ($Cells | Sort-Object -Unique)) {
    if ($cell -cnotmatch '^([A-Z]{1,2})([1-9][0-9]{0,4})$') { throw 'Invalid cell address.' }
    if ([int]$Matches[2] -le $HeaderLastRow) { throw 'Expected a data row after the header.' }
    $pdfPath = Join-Path $cache ($cell + '.pdf')
    if (!(Test-Path -LiteralPath $pdfPath -PathType Leaf)) { $cell }
}
if (!$pending) { return }

$temp = Join-Path ([IO.Path]::GetTempPath()) ('hlas-excel-' + [Guid]::NewGuid().ToString('N') + '.xls')
$excel = $null
$books = $null
$book = $null
$sheets = $null
$sheet = $null
$layout = $null
function Release-Com($Object) {
    if ($null -ne $Object -and [Runtime.InteropServices.Marshal]::IsComObject($Object)) {
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($Object)
    }
}

try {
    Copy-Item -LiteralPath $sourcePath -Destination $temp
    $excel = New-Object -ComObject Excel.Application
    $excel.Visible = $false
    $excel.DisplayAlerts = $false
    $excel.AutomationSecurity = 3
    $books = $excel.Workbooks
    $book = $books.Open($temp, 0, $true)
    $sheets = $book.Worksheets
    $sheet = $sheets.Item($Worksheet)
    $layout = $sheet.PageSetup
    $layout.Orientation = 2
    $layout.Zoom = $false
    $layout.FitToPagesWide = 1
    $layout.FitToPagesTall = 1
    # Lặp tiêu đề gốc, giữ các dòng lân cận và đánh dấu đúng ô.
    $layout.PrintTitleRows = '$1:$' + $HeaderLastRow
    foreach ($cell in $pending) {
        $selection = $null
        $fill = $null
        $previous = $null
        $scratch = Join-Path $cache ([Guid]::NewGuid().ToString('N') + '.pdf')
        try {
            $selection = $sheet.Range($cell)
            $fill = $selection.Interior
            $previous = $fill.ColorIndex
            $fill.Color = 65535
            $first = [Math]::Max($HeaderLastRow + 1, $selection.Row - 5)
            $last = $selection.Row + 5
            $layout.PrintArea = '$A$' + $first + ':$' + $LastColumn + '$' + $last
            $sheet.ExportAsFixedFormat(0, $scratch, 0, $true, $false, 1, 1, $false)
            $destination = Join-Path $cache ($cell + '.pdf')
            if (!(Test-Path -LiteralPath $destination)) { Move-Item -LiteralPath $scratch -Destination $destination }
        } finally {
            if ($null -ne $fill -and $null -ne $previous) { $fill.ColorIndex = $previous }
            Release-Com $fill
            Release-Com $selection
            if (Test-Path -LiteralPath $scratch) { Remove-Item -LiteralPath $scratch }
        }
    }
} finally {
    try {
        if ($null -ne $book) { $book.Close($false) }
    } finally {
        try {
            if ($null -ne $excel) { $excel.Quit() }
        } finally {
            Release-Com $layout
            Release-Com $sheet
            Release-Com $sheets
            Release-Com $book
            Release-Com $books
            Release-Com $excel
            [GC]::Collect()
            [GC]::WaitForPendingFinalizers()
            if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp }
        }
    }
}
