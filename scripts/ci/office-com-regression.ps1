<#
.SYNOPSIS
    Layer 2 Windows Microsoft Office COM regression gate for Selection tri-suite outputs.

.DESCRIPTION
    Validates .pptx, .docx, and .xlsx files using real installed Microsoft Office COM
    automation (PowerPoint.Application, Word.Application, Excel.Application) with no
    repair dialogs and guaranteed process cleanup in finally blocks:

      - PowerPoint (.pptx): Read-only open without repair / HRESULT 0x80070570,
        verify slide count >= 1, export slides to PNG, verify PNG count & headers.
      - Word (.docx): Read-only open without repair, compute page count, export PDF,
        verify %PDF- signature and non-empty output.
      - Excel (.xlsx): Verify all worksheets load intact, extract stored OOXML formula
        cache (<v>) before Excel opens the workbook, execute CalculateFull(), assert
        zero formula error cells and max numeric drift <= Tolerance (default 1e-6).

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts/ci/office-com-regression.ps1 -SelfTest
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts/ci/office-com-regression.ps1 -InputDir .\artifacts -ReportPath .\com-report.json
#>

[CmdletBinding()]
param(
    [string]$InputDir = "",
    [string[]]$Files = @(),
    [string]$OutputDir = "",
    [string]$ReportPath = "",
    [double]$Tolerance = 1e-6,
    [int]$ComTimeoutSeconds = 45,
    [switch]$SelfTest,
    [switch]$SkipMissingApps,
    [switch]$WordSkipPdfExport,
    [switch]$KeepExports,
    [switch]$JsonOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Write-Info {
    param([string]$Message)
    if (-not $JsonOnly) {
        Write-Host $Message
    }
}

function Release-ComObjectSafe {
    param([object]$ComObj)
    if ($null -ne $ComObj) {
        try {
            if ([System.Runtime.InteropServices.Marshal]::IsComObject($ComObj)) {
                [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($ComObj)
            }
        } catch {
            # Best-effort RCW release
        }
    }
}

function Get-ProcessIdSet {
    param([string]$ProcessName)
    $ids = @()
    try {
        $ids = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
    } catch {
        $ids = @()
    }
    return $ids
}

function Cleanup-SpawnedOfficeProcesses {
    param(
        [string]$ProcessName,
        [int[]]$BeforeIds,
        [int]$GraceWaitMs = 2500
    )
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()

    $deadline = (Get-Date).AddMilliseconds($GraceWaitMs)
    while ((Get-Date) -lt $deadline) {
        $lingering = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue | Where-Object { $BeforeIds -notcontains $_.Id })
        if ($lingering.Count -eq 0) {
            return
        }
        Start-Sleep -Milliseconds 150
    }

    $stillRunning = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue | Where-Object { $BeforeIds -notcontains $_.Id })
    foreach ($proc in $stillRunning) {
        try {
            Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        } catch {
            # Best-effort cleanup
        }
    }
}

function Invoke-WithOfficeWatchdog {
    param(
        [string]$ProcessName,
        [int[]]$BeforeIds,
        [int]$TimeoutSeconds,
        [scriptblock]$Action
    )
    if ($TimeoutSeconds -le 0) {
        return (& $Action)
    }
    $flagFile = Join-Path ([System.IO.Path]::GetTempPath()) ("selection-com-timeout-" + [System.Guid]::NewGuid().ToString("N") + ".flag")
    $watchdogJob = Start-Job -ScriptBlock {
        param($ProcName, $PreIds, $Secs, $Flag)
        Start-Sleep -Seconds $Secs
        $spawned = @(Get-Process -Name $ProcName -ErrorAction SilentlyContinue | Where-Object { $PreIds -notcontains $_.Id })
        if ($spawned.Count -gt 0) {
            Set-Content -LiteralPath $Flag -Value ("Timed out after ${Secs}s waiting for $ProcName COM call") -Encoding UTF8
            foreach ($p in $spawned) {
                Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
            }
        }
    } -ArgumentList $ProcessName, $BeforeIds, $TimeoutSeconds, $flagFile

    try {
        $result = & $Action
        if (Test-Path -LiteralPath $flagFile) {
            $reason = (Get-Content -LiteralPath $flagFile -Raw -ErrorAction SilentlyContinue).Trim()
            throw $reason
        }
        return $result
    } catch {
        if (Test-Path -LiteralPath $flagFile) {
            $reason = (Get-Content -LiteralPath $flagFile -Raw -ErrorAction SilentlyContinue).Trim()
            throw $reason
        }
        throw
    } finally {
        Stop-Job -Job $watchdogJob -ErrorAction SilentlyContinue | Out-Null
        Remove-Job -Job $watchdogJob -Force -ErrorAction SilentlyContinue | Out-Null
        Remove-Item -LiteralPath $flagFile -Force -ErrorAction SilentlyContinue
    }
}

function Test-ComProgIdAvailable {
    param([string]$ProgId)
    $type = [Type]::GetTypeFromProgID($ProgId)
    return ($null -ne $type)
}

function Format-ComError {
    param([System.Management.Automation.ErrorRecord]$ErrRecord)
    $ex = $ErrRecord.Exception
    $hrHex = ""
    if ($null -ne $ex -and $ex.HResult -ne 0) {
        $hrHex = ("0x{0:X8}" -f ($ex.HResult -band 0xFFFFFFFF))
    }
    $inner = $ex.InnerException
    if ([string]::IsNullOrEmpty($hrHex) -and $null -ne $inner -and $inner.HResult -ne 0) {
        $hrHex = ("0x{0:X8}" -f ($inner.HResult -band 0xFFFFFFFF))
    }
    $msg = if ($null -ne $ex) { $ex.Message } else { [string]$ErrRecord }
    return [pscustomobject]@{
        HResult = $hrHex
        IsCorrupt0x80070570 = ($hrHex -eq "0x80070570" -or $msg -match "80070570")
        Message = $msg
    }
}

function New-ZipFromEntries {
    param(
        [string]$ZipPath,
        [hashtable]$Entries
    )
    if (Test-Path -LiteralPath $ZipPath) {
        Remove-Item -LiteralPath $ZipPath -Force
    }
    $fs = [System.IO.File]::Open($ZipPath, [System.IO.FileMode]::Create)
    try {
        $archive = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Create, $false)
        try {
            foreach ($key in $Entries.Keys) {
                $entry = $archive.CreateEntry($key, [System.IO.Compression.CompressionLevel]::Optimal)
                $stream = $entry.Open()
                try {
                    $bytes = [System.Text.Encoding]::UTF8.GetBytes([string]$Entries[$key])
                    $stream.Write($bytes, 0, $bytes.Length)
                } finally {
                    $stream.Dispose()
                }
            }
        } finally {
            $archive.Dispose()
        }
    } finally {
        $fs.Dispose()
    }
}

function New-SelfTestFixtures {
    param([string]$TargetDir)
    New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null

    # 1. Self-test PPTX (2 slides, clean independent structure)
    $pptxPath = Join-Path $TargetDir "selftest.pptx"
    $slideRel = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>'
    $makeSlide = {
        param([string]$Title, [string]$Body, [string]$Color)
        return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
            '<p:cSld><p:spTree>' +
            '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
            '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
            '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Header"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
            '<p:spPr><a:xfrm><a:off x="457200" y="457200"/><a:ext cx="8229600" cy="1371600"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="' + $Color + '"/></a:solidFill></p:spPr>' +
            '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2800" b="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>' + $Title + '</a:t></a:r></a:p></p:txBody></p:sp>' +
            '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
            '<p:spPr><a:xfrm><a:off x="457200" y="2100000"/><a:ext cx="8229600" cy="3400000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="F3F4F6"/></a:solidFill></p:spPr>' +
            '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2000"><a:solidFill><a:srgbClr val="111827"/></a:solidFill></a:rPr><a:t>' + $Body + '</a:t></a:r></a:p></p:txBody></p:sp>' +
            '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>'
    }
    New-ZipFromEntries -ZipPath $pptxPath -Entries @{
        '[Content_Types].xml' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>'
        '_rels/.rels' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>'
        'ppt/presentation.xml' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000" type="screen4x3"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>'
        'ppt/_rels/presentation.xml.rels' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>'
        'ppt/slideMasters/slideMaster1.xml' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>'
        'ppt/slideMasters/_rels/slideMaster1.xml.rels' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>'
        'ppt/slideLayouts/slideLayout1.xml' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank"><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>'
        'ppt/slideLayouts/_rels/slideLayout1.xml.rels' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>'
        'ppt/theme/theme1.xml' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="ComTheme"><a:themeElements><a:clrScheme name="Com"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F2937"/></a:dk2><a:lt2><a:srgbClr val="F3F4F6"/></a:lt2><a:accent1><a:srgbClr val="1D4ED8"/></a:accent1><a:accent2><a:srgbClr val="047857"/></a:accent2><a:accent3><a:srgbClr val="B45309"/></a:accent3><a:accent4><a:srgbClr val="6D28D9"/></a:accent4><a:accent5><a:srgbClr val="BE123C"/></a:accent5><a:accent6><a:srgbClr val="0369A1"/></a:accent6><a:hlink><a:srgbClr val="2563EB"/></a:hlink><a:folHlink><a:srgbClr val="7C3AED"/></a:folHlink></a:clrScheme><a:fontScheme name="Com"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Com"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>'
        'ppt/slides/slide1.xml' = (& $makeSlide "Selection COM Regression - Slide 1" "Verifies PowerPoint.Application open without 0x80070570." "1D4ED8")
        'ppt/slides/_rels/slide1.xml.rels' = $slideRel
        'ppt/slides/slide2.xml' = (& $makeSlide "Selection COM Regression - Slide 2" "Verifies slide count and PNG export integrity." "047857")
        'ppt/slides/_rels/slide2.xml.rels' = $slideRel
    }

    # 2. Self-test DOCX
    $docxPath = Join-Path $TargetDir "selftest.docx"
    New-ZipFromEntries -ZipPath $docxPath -Entries @{
        '[Content_Types].xml' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>'
        '_rels/.rels' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
        'word/_rels/document.xml.rels' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'
        'word/styles.xml' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style></w:styles>'
        'word/document.xml' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Selection Word COM Regression</w:t></w:r></w:p><w:p><w:r><w:t>Opens read-only in Word.Application and exports PDF cleanly.</w:t></w:r></w:p><w:sectPr/></w:body></w:document>'
    }

    # 3. Self-test XLSX (2 sheets with accurate pre-cached cross-sheet formula values)
    $xlsxPath = Join-Path $TargetDir "selftest.xlsx"
    New-ZipFromEntries -ZipPath $xlsxPath -Entries @{
        '[Content_Types].xml' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'
        '_rels/.rels' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'
        'xl/workbook.xml' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/><sheet name="Summary" sheetId="2" r:id="rId2"/></sheets></workbook>'
        'xl/_rels/workbook.xml.rels' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'
        'xl/styles.xml' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs></styleSheet>'
        'xl/worksheets/sheet1.xml' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Amount</t></is></c><c r="B1" t="inlineStr"><is><t>Region</t></is></c></row><row r="2"><c r="A2"><v>100.5</v></c><c r="B2" t="inlineStr"><is><t>East</t></is></c></row><row r="3"><c r="A3"><v>250.25</v></c><c r="B3" t="inlineStr"><is><t>West</t></is></c></row><row r="4"><c r="A4"><v>49.25</v></c><c r="B4" t="inlineStr"><is><t>East</t></is></c></row></sheetData></worksheet>'
        'xl/worksheets/sheet2.xml' = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>KPI</t></is></c><c r="B1" t="inlineStr"><is><t>Value</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Total</t></is></c><c r="B2"><f>SUM(Data!A2:A4)</f><v>400</v></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>Average</t></is></c><c r="B3"><f>AVERAGE(Data!A2:A4)</f><v>133.33333333333334</v></c></row><row r="4"><c r="A4" t="inlineStr"><is><t>EastTotal</t></is></c><c r="B4"><f>SUMIF(Data!B2:B4,"East",Data!A2:A4)</f><v>149.75</v></c></row><row r="5"><c r="A5" t="inlineStr"><is><t>Tax15Pct</t></is></c><c r="B5"><f>B2*0.15</f><v>60</v></c></row></sheetData></worksheet>'
    }

    return @($pptxPath, $docxPath, $xlsxPath)
}

function Read-XlsxCachedFormulaValues {
    param([string]$XlsxPath)
    $cached = @{}
    $archive = [System.IO.Compression.ZipFile]::OpenRead($XlsxPath)
    try {
        $wbEntry = $archive.GetEntry("xl/workbook.xml")
        $relsEntry = $archive.GetEntry("xl/_rels/workbook.xml.rels")
        if ($null -eq $wbEntry -or $null -eq $relsEntry) {
            return $cached
        }
        $wbXml = New-Object System.Xml.XmlDocument
        $wbStream = $wbEntry.Open()
        try { $wbXml.Load($wbStream) } finally { $wbStream.Dispose() }

        $relsXml = New-Object System.Xml.XmlDocument
        $relsStream = $relsEntry.Open()
        try { $relsXml.Load($relsStream) } finally { $relsStream.Dispose() }

        $relMap = @{}
        foreach ($node in $relsXml.DocumentElement.ChildNodes) {
            if ($node.LocalName -eq "Relationship") {
                $id = $node.GetAttribute("Id")
                $target = $node.GetAttribute("Target").TrimStart("/")
                if (-not $target.StartsWith("xl/")) { $target = "xl/" + $target }
                $relMap[$id] = $target
            }
        }

        $nsMgr = New-Object System.Xml.XmlNamespaceManager($wbXml.NameTable)
        $nsMgr.AddNamespace("s", "http://schemas.openxmlformats.org/spreadsheetml/2006/main")
        $nsMgr.AddNamespace("r", "http://schemas.openxmlformats.org/officeDocument/2006/relationships")
        $sheetNodes = $wbXml.SelectNodes("//s:sheets/s:sheet", $nsMgr)

        foreach ($sheetNode in $sheetNodes) {
            $sheetName = $sheetNode.GetAttribute("name")
            $rid = $sheetNode.GetAttribute("id", "http://schemas.openxmlformats.org/officeDocument/2006/relationships")
            if (-not $relMap.ContainsKey($rid)) { continue }
            $sheetEntry = $archive.GetEntry($relMap[$rid])
            if ($null -eq $sheetEntry) { continue }

            $sheetXml = New-Object System.Xml.XmlDocument
            $sStream = $sheetEntry.Open()
            try { $sheetXml.Load($sStream) } finally { $sStream.Dispose() }

            $sNs = New-Object System.Xml.XmlNamespaceManager($sheetXml.NameTable)
            $sNs.AddNamespace("s", "http://schemas.openxmlformats.org/spreadsheetml/2006/main")
            $formulaCells = $sheetXml.SelectNodes("//s:sheetData/s:row/s:c[s:f]", $sNs)
            foreach ($cell in $formulaCells) {
                $ref = $cell.GetAttribute("r")
                $cellType = $cell.GetAttribute("t")
                $vNode = $cell.SelectSingleNode("s:v", $sNs)
                $key = "${sheetName}!${ref}"
                if ($null -eq $vNode) {
                    $cached[$key] = [pscustomobject]@{ HasCache = $false; IsNumeric = $false; NumericValue = $null; Raw = $null; CellType = $cellType }
                } else {
                    $raw = $vNode.InnerText
                    $parsed = 0.0
                    $isNumeric = ($cellType -eq "" -or $cellType -eq "n") -and [double]::TryParse($raw, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$parsed)
                    $cached[$key] = [pscustomobject]@{ HasCache = $true; IsNumeric = $isNumeric; NumericValue = $(if ($isNumeric) { $parsed } else { $null }); Raw = $raw; CellType = $cellType }
                }
            }
        }
    } finally {
        $archive.Dispose()
    }
    return $cached
}

function Test-ExcelComErrorCode {
    param([object]$Value)
    $errorMap = @{
        -2146826288 = "#NULL!"
        -2146826281 = "#DIV/0!"
        -2146826273 = "#VALUE!"
        -2146826265 = "#REF!"
        -2146826259 = "#NAME?"
        -2146826252 = "#NUM!"
        -2146826246 = "#N/A"
    }
    if ($Value -is [int] -and $errorMap.ContainsKey($Value)) {
        return $errorMap[$Value]
    }
    return $null
}

function Test-PowerPointFiles {
    param(
        [string[]]$PptxFiles,
        [string]$ExportRoot
    )
    $results = @()
    if ($PptxFiles.Count -eq 0) { return $results }

    if (-not (Test-ComProgIdAvailable "PowerPoint.Application")) {
        foreach ($f in $PptxFiles) {
            $results += [pscustomobject]@{
                suite = "powerpoint"
                file = $f
                status = $(if ($SkipMissingApps) { "skipped" } else { "failed" })
                error = "PowerPoint.Application COM ProgID is not installed"
                metrics = @{}
            }
        }
        return $results
    }

    $beforePids = Get-ProcessIdSet "POWERPNT"
    $app = $null
    try {
        $app = New-Object -ComObject PowerPoint.Application
        try { $app.DisplayAlerts = 1 } catch {} # ppAlertsNone = 1

        $idx = 0
        foreach ($filePath in $PptxFiles) {
            $idx++
            $fullPath = (Resolve-Path -LiteralPath $filePath).Path
            $pres = $null
            $slides = $null
            try {
                # Open(FileName, ReadOnly=msoTrue(-1), Untitled=msoFalse(0), WithWindow=msoFalse(0))
                $pres = $app.Presentations.Open($fullPath, -1, 0, 0)
                $slides = $pres.Slides
                $slideCount = [int]$slides.Count
                if ($slideCount -lt 1) {
                    throw "Presentation opened with 0 slides"
                }

                $slideExportDir = Join-Path $ExportRoot ("pptx-" + $idx)
                New-Item -ItemType Directory -Force -Path $slideExportDir | Out-Null
                $pres.Export($slideExportDir, "PNG", 1280, 720)

                $pngFiles = @(Get-ChildItem -LiteralPath $slideExportDir -Filter "*.PNG" -File)
                if ($pngFiles.Count -ne $slideCount) {
                    throw "Expected $slideCount exported PNG slides, found $($pngFiles.Count)"
                }
                foreach ($png in $pngFiles) {
                    if ($png.Length -lt 64) {
                        throw "Exported PNG is unexpectedly small ($($png.Length) bytes): $($png.FullName)"
                    }
                    $header = [System.IO.File]::ReadAllBytes($png.FullName)[0..7]
                    if ($header[0] -ne 0x89 -or $header[1] -ne 0x50 -or $header[2] -ne 0x4E -or $header[3] -ne 0x47) {
                        throw "Invalid PNG header in $($png.FullName)"
                    }
                }

                $results += [pscustomobject]@{
                    suite = "powerpoint"
                    file = $fullPath
                    status = "passed"
                    error = $null
                    metrics = @{
                        slideCount = $slideCount
                        exportedPngCount = $pngFiles.Count
                        corrupt0x80070570 = $false
                    }
                }
                Write-Info "  [PASS] PowerPoint: $fullPath ($slideCount slides exported to PNG)"
            } catch {
                $errInfo = Format-ComError $_
                $results += [pscustomobject]@{
                    suite = "powerpoint"
                    file = $fullPath
                    status = "failed"
                    error = $(if ($errInfo.HResult) { "$($errInfo.HResult): $($errInfo.Message)" } else { $errInfo.Message })
                    metrics = @{
                        hresult = $errInfo.HResult
                        corrupt0x80070570 = $errInfo.IsCorrupt0x80070570
                    }
                }
                Write-Info "  [FAIL] PowerPoint: $fullPath -> $($errInfo.Message)"
            } finally {
                Release-ComObjectSafe $slides
                if ($null -ne $pres) {
                    try { $pres.Close() } catch {}
                    Release-ComObjectSafe $pres
                }
            }
        }
    } finally {
        if ($null -ne $app) {
            try { $app.Quit() } catch {}
            Release-ComObjectSafe $app
        }
        Cleanup-SpawnedOfficeProcesses -ProcessName "POWERPNT" -BeforeIds $beforePids
    }
    return $results
}

function Test-WordFiles {
    param(
        [string[]]$DocxFiles,
        [string]$ExportRoot
    )
    $results = @()
    if ($DocxFiles.Count -eq 0) { return $results }

    if (-not (Test-ComProgIdAvailable "Word.Application")) {
        foreach ($f in $DocxFiles) {
            $results += [pscustomobject]@{
                suite = "word"
                file = $f
                status = $(if ($SkipMissingApps) { "skipped" } else { "failed" })
                error = "Word.Application COM ProgID is not installed"
                metrics = @{}
            }
        }
        return $results
    }

    $beforePids = Get-ProcessIdSet "WINWORD"
    $app = $null
    try {
        $app = New-Object -ComObject Word.Application
        $app.Visible = $false
        $app.DisplayAlerts = 0 # wdAlertsNone
        try { $app.Options.SaveNormalPrompt = $false } catch {}
        try { $app.AutomationSecurity = 3 } catch {} # msoAutomationSecurityForceDisable

        $idx = 0
        foreach ($filePath in $DocxFiles) {
            $idx++
            $fullPath = (Resolve-Path -LiteralPath $filePath).Path
            $doc = $null
            try {
                # Open(FileName, ConfirmConversions=$false, ReadOnly=$true, AddToRecentFiles=$false)
                $doc = Invoke-WithOfficeWatchdog -ProcessName "WINWORD" -BeforeIds $beforePids -TimeoutSeconds $ComTimeoutSeconds -Action {
                    $app.Documents.Open($fullPath, $false, $true, $false)
                }
                $pageCount = [int]$doc.ComputeStatistics(2) # wdStatisticPages = 2
                if ($pageCount -lt 1) {
                    throw "Word reported 0 pages"
                }

                $pdfBytesLen = 0
                if (-not $WordSkipPdfExport) {
                    $pdfOut = Join-Path $ExportRoot ("docx-" + $idx + ".pdf")
                    Invoke-WithOfficeWatchdog -ProcessName "WINWORD" -BeforeIds $beforePids -TimeoutSeconds $ComTimeoutSeconds -Action {
                        # Use SaveAs2(wdFormatPDF=17) with boxed [ref] objects: under Office 16 COM
                        # in Windows PowerShell 5.1, 3-arg ExportAsFixedFormat can hang waiting on
                        # hidden printer/export state, whereas SaveAs2 exports PDF reliably headless.
                        $pdfPathObj = [object][string]$pdfOut
                        $pdfFmtObj = [object]17 # wdFormatPDF = 17
                        $doc.SaveAs2([ref]$pdfPathObj, [ref]$pdfFmtObj)
                    } | Out-Null

                    if (-not (Test-Path -LiteralPath $pdfOut)) {
                        throw "Word did not emit PDF at $pdfOut"
                    }
                    $pdfBytes = [System.IO.File]::ReadAllBytes($pdfOut)
                    if ($pdfBytes.Length -lt 512 -or [System.Text.Encoding]::ASCII.GetString($pdfBytes, 0, 5) -ne "%PDF-") {
                        throw "Invalid PDF exported by Word ($($pdfBytes.Length) bytes)"
                    }
                    $pdfBytesLen = $pdfBytes.Length
                }

                $results += [pscustomobject]@{
                    suite = "word"
                    file = $fullPath
                    status = "passed"
                    error = $null
                    metrics = @{
                        pageCount = $pageCount
                        pdfBytes = $pdfBytesLen
                        pdfExportSkipped = [bool]$WordSkipPdfExport
                    }
                }
                Write-Info ("  [PASS] Word: $fullPath ($pageCount page(s)" + $(if ($WordSkipPdfExport) { ", PDF export skipped" } else { ", PDF $pdfBytesLen bytes" }) + ")")
            } catch {
                $errInfo = Format-ComError $_
                $results += [pscustomobject]@{
                    suite = "word"
                    file = $fullPath
                    status = "failed"
                    error = $(if ($errInfo.HResult) { "$($errInfo.HResult): $($errInfo.Message)" } else { $errInfo.Message })
                    metrics = @{ hresult = $errInfo.HResult }
                }
                Write-Info "  [FAIL] Word: $fullPath -> $($errInfo.Message)"
            } finally {
                if ($null -ne $doc) {
                    $saveChanges = 0 # wdDoNotSaveChanges
                    try { $doc.Close([ref]$saveChanges) } catch { try { $doc.Close(0) } catch {} }
                    Release-ComObjectSafe $doc
                }
            }
        }
    } finally {
        if ($null -ne $app) {
            $saveChanges = 0
            try { $app.Quit([ref]$saveChanges) } catch { try { $app.Quit() } catch {} }
            Release-ComObjectSafe $app
        }
        Cleanup-SpawnedOfficeProcesses -ProcessName "WINWORD" -BeforeIds $beforePids
    }
    return $results
}

function Test-ExcelFiles {
    param(
        [string[]]$XlsxFiles,
        [double]$MaxTolerance
    )
    $results = @()
    if ($XlsxFiles.Count -eq 0) { return $results }

    if (-not (Test-ComProgIdAvailable "Excel.Application")) {
        foreach ($f in $XlsxFiles) {
            $results += [pscustomobject]@{
                suite = "excel"
                file = $f
                status = $(if ($SkipMissingApps) { "skipped" } else { "failed" })
                error = "Excel.Application COM ProgID is not installed"
                metrics = @{}
            }
        }
        return $results
    }

    $beforePids = Get-ProcessIdSet "EXCEL"
    $app = $null
    try {
        $app = New-Object -ComObject Excel.Application
        $app.Visible = $false
        $app.DisplayAlerts = $false
        $app.AskToUpdateLinks = $false
        try { $app.AutomationSecurity = 3 } catch {} # msoAutomationSecurityForceDisable

        foreach ($filePath in $XlsxFiles) {
            $fullPath = (Resolve-Path -LiteralPath $filePath).Path
            $wb = $null
            $sheets = $null
            try {
                # Capture stored OOXML <v> cache before Excel touches the workbook.
                $xmlCached = Read-XlsxCachedFormulaValues -XlsxPath $fullPath

                # Open(Filename, UpdateLinks=0, ReadOnly=$true, ..., CorruptLoad=0 normal)
                $wb = $app.Workbooks.Open($fullPath, 0, $true)
                $sheets = $wb.Worksheets
                $sheetCount = [int]$sheets.Count
                if ($sheetCount -lt 1) {
                    throw "Workbook opened with 0 worksheets"
                }

                $sheetNames = @()
                for ($s = 1; $s -le $sheetCount; $s++) {
                    $ws = $sheets.Item($s)
                    try {
                        $sheetNames += [string]$ws.Name
                    } finally {
                        Release-ComObjectSafe $ws
                    }
                }

                # Full Excel recalculation across the entire workbook dependency graph.
                $app.CalculateFull()

                $checkedFormulas = 0
                $uncachedFormulas = 0
                $maxDrift = 0.0
                $mismatches = @()
                $formulaErrors = @()

                foreach ($key in $xmlCached.Keys) {
                    $parts = $key.Split("!", 2)
                    $sheetName = $parts[0]
                    $cellRef = $parts[1]
                    $cachedInfo = $xmlCached[$key]
                    $ws = $null
                    $rng = $null
                    try {
                        $ws = $sheets.Item($sheetName)
                        $rng = $ws.Range($cellRef)
                        $liveVal = $rng.Value2
                        $errTag = Test-ExcelComErrorCode -Value $liveVal
                        if ($null -ne $errTag) {
                            $formulaErrors += "$key=$errTag"
                            continue
                        }
                        if (-not $cachedInfo.HasCache) {
                            $uncachedFormulas++
                            continue
                        }
                        if ($cachedInfo.IsNumeric -and ($liveVal -is [double] -or $liveVal -is [int] -or $liveVal -is [decimal] -or $liveVal -is [single])) {
                            $checkedFormulas++
                            $liveNum = [double]$liveVal
                            $diff = [Math]::Abs($liveNum - [double]$cachedInfo.NumericValue)
                            if ($diff -gt $maxDrift) { $maxDrift = $diff }
                            if ($diff -gt $MaxTolerance) {
                                $mismatches += "$key (cached=$($cachedInfo.NumericValue), excel=$liveNum, diff=$diff)"
                            }
                        }
                    } finally {
                        Release-ComObjectSafe $rng
                        Release-ComObjectSafe $ws
                    }
                }

                $failureReasons = @()
                if ($formulaErrors.Count -gt 0) {
                    $failureReasons += "Formula errors detected: $($formulaErrors -join ', ')"
                }
                if ($uncachedFormulas -gt 0) {
                    $failureReasons += "$uncachedFormulas formula cell(s) missing cached <v> value"
                }
                if ($mismatches.Count -gt 0) {
                    $failureReasons += "Cached vs CalculateFull drift > ${MaxTolerance}: $($mismatches -join '; ')"
                }
                if ($failureReasons.Count -gt 0) {
                    throw ($failureReasons -join " | ")
                }

                $results += [pscustomobject]@{
                    suite = "excel"
                    file = $fullPath
                    status = "passed"
                    error = $null
                    metrics = @{
                        sheetCount = $sheetCount
                        sheetNames = $sheetNames
                        formulaCount = $xmlCached.Count
                        checkedNumericFormulas = $checkedFormulas
                        uncachedFormulas = $uncachedFormulas
                        maxFormulaDrift = $maxDrift
                    }
                }
                Write-Info "  [PASS] Excel: $fullPath ($sheetCount sheet(s), $checkedFormulas numeric formulas verified, maxDrift=$maxDrift)"
            } catch {
                $errInfo = Format-ComError $_
                $results += [pscustomobject]@{
                    suite = "excel"
                    file = $fullPath
                    status = "failed"
                    error = $(if ($errInfo.HResult) { "$($errInfo.HResult): $($errInfo.Message)" } else { $errInfo.Message })
                    metrics = @{ hresult = $errInfo.HResult }
                }
                Write-Info "  [FAIL] Excel: $fullPath -> $($errInfo.Message)"
            } finally {
                Release-ComObjectSafe $sheets
                if ($null -ne $wb) {
                    try { $wb.Close($false) } catch {}
                    Release-ComObjectSafe $wb
                }
            }
        }
    } finally {
        if ($null -ne $app) {
            try { $app.Quit() } catch {}
            Release-ComObjectSafe $app
        }
        Cleanup-SpawnedOfficeProcesses -ProcessName "EXCEL" -BeforeIds $beforePids
    }
    return $results
}

# --- Main entry ---

$startedAt = Get-Date
$tempRoot = $null
$autoCreatedOutput = $false

try {
    $discoveredFiles = New-Object System.Collections.Generic.List[string]

    foreach ($f in $Files) {
        if (-not [string]::IsNullOrWhiteSpace($f)) {
            $discoveredFiles.Add((Resolve-Path -LiteralPath $f).Path)
        }
    }

    if (-not [string]::IsNullOrWhiteSpace($InputDir)) {
        if (-not (Test-Path -LiteralPath $InputDir)) {
            throw "InputDir does not exist: $InputDir"
        }
        $found = Get-ChildItem -LiteralPath $InputDir -Recurse -File | Where-Object {
            $_.Extension -in @(".pptx", ".docx", ".xlsx") -and -not $_.Name.StartsWith("~$")
        }
        foreach ($item in $found) {
            $discoveredFiles.Add($item.FullName)
        }
    }

    if ($SelfTest -or $discoveredFiles.Count -eq 0) {
        $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("selection-office-com-" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))
        $fixtureDir = Join-Path $tempRoot "fixtures"
        $generated = New-SelfTestFixtures -TargetDir $fixtureDir
        foreach ($g in $generated) {
            $discoveredFiles.Add($g)
        }
    }

    if ([string]::IsNullOrWhiteSpace($OutputDir)) {
        if ($null -eq $tempRoot) {
            $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("selection-office-com-" + [System.Guid]::NewGuid().ToString("N").Substring(0, 8))
        }
        $OutputDir = Join-Path $tempRoot "exports"
        $autoCreatedOutput = $true
    }
    New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null

    $pptxList = @($discoveredFiles | Where-Object { [System.IO.Path]::GetExtension($_).ToLowerInvariant() -eq ".pptx" })
    $docxList = @($discoveredFiles | Where-Object { [System.IO.Path]::GetExtension($_).ToLowerInvariant() -eq ".docx" })
    $xlsxList = @($discoveredFiles | Where-Object { [System.IO.Path]::GetExtension($_).ToLowerInvariant() -eq ".xlsx" })

    Write-Info "`n=== Selection Microsoft Office COM Regression Gate ==="
    Write-Info "  Files: $($pptxList.Count) .pptx, $($docxList.Count) .docx, $($xlsxList.Count) .xlsx (tolerance=$Tolerance)"

    $allResults = @()
    $allResults += Test-PowerPointFiles -PptxFiles $pptxList -ExportRoot $OutputDir
    $allResults += Test-WordFiles -DocxFiles $docxList -ExportRoot $OutputDir
    $allResults += Test-ExcelFiles -XlsxFiles $xlsxList -MaxTolerance $Tolerance

    $passedCount = @($allResults | Where-Object { $_.status -eq "passed" }).Count
    $failedCount = @($allResults | Where-Object { $_.status -eq "failed" }).Count
    $skippedCount = @($allResults | Where-Object { $_.status -eq "skipped" }).Count

    $report = [ordered]@{
        schemaVersion = 1
        timestamp = (Get-Date).ToUniversalTime().ToString("o")
        machine = $env:COMPUTERNAME
        powershellVersion = $PSVersionTable.PSVersion.ToString()
        tolerance = $Tolerance
        durationMs = [int]((Get-Date) - $startedAt).TotalMilliseconds
        summary = [ordered]@{
            total = $allResults.Count
            passed = $passedCount
            failed = $failedCount
            skipped = $skippedCount
        }
        results = $allResults
    }

    $jsonText = $report | ConvertTo-Json -Depth 8
    if (-not [string]::IsNullOrWhiteSpace($ReportPath)) {
        $reportDir = Split-Path -Parent $ReportPath
        if (-not [string]::IsNullOrWhiteSpace($reportDir) -and -not (Test-Path -LiteralPath $reportDir)) {
            New-Item -ItemType Directory -Force -Path $reportDir | Out-Null
        }
        [System.IO.File]::WriteAllText($ReportPath, $jsonText, (New-Object System.Text.UTF8Encoding($false)))
    }

    if ($JsonOnly) {
        Write-Output $jsonText
    } else {
        Write-Info "`nSummary: $passedCount passed, $failedCount failed, $skippedCount skipped (total $($allResults.Count), $($report.durationMs)ms)"
        Write-Output $jsonText
    }

    if ($failedCount -gt 0) {
        exit 1
    }
    exit 0
} finally {
    if ($null -ne $tempRoot -and $autoCreatedOutput -and -not $KeepExports) {
        Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
