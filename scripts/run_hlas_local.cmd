@echo off
setlocal EnableExtensions DisableDelayedExpansion
if "%~1"=="--frontend" goto startFrontend
if "%~1"=="--production" set "HLAS_DEMO_PRODUCTION=1"
if not defined HLAS_LOCAL_BACKEND_PORT set "HLAS_LOCAL_BACKEND_PORT=8080"
if not defined HLAS_LOCAL_WEB_PORT set "HLAS_LOCAL_WEB_PORT=5173"
for %%I in ("%~dp0..") do set "HLAS_ROOT=%%~fI"
for %%I in ("%HLAS_ROOT%\..\HLAS-DATA\processed\HLAS_MAP_LIBRARY") do if not defined HLAS_MAP_LIBRARY_ROOT set "HLAS_MAP_LIBRARY_ROOT=%%~fI"
set "HLAS_MAP_TILE_SCRIPT=%HLAS_ROOT%\scripts\build_map_library.py"
for %%I in ("%HLAS_ROOT%\..\HLAS-DATA\processed\HLAS_SURVEY") do if not defined HLAS_SURVEY_ROOT set "HLAS_SURVEY_ROOT=%%~fI"
for %%I in ("%HLAS_ROOT%\..\HLAS-DATA\original") do if not defined HLAS_SURVEY_ORIGINAL_ROOT set "HLAS_SURVEY_ORIGINAL_ROOT=%%~fI"
for %%I in ("%HLAS_ROOT%\..\HLAS-DATA\processed\HLAS_CADASTRAL_VECTOR") do if not defined HLAS_VECTOR_ROOT set "HLAS_VECTOR_ROOT=%%~fI"
if not defined HLAS_VECTOR_URL set "HLAS_VECTOR_URL=jdbc:postgresql://127.0.0.1:55439/hlas_cadastral_survey"

if not exist "%HLAS_ROOT%\backend\mvnw.cmd" goto invalidCheckout
if not exist "%HLAS_ROOT%\backend\src\main\java\com\hlas\document\CadastralVectorRepository.java" goto invalidCheckout
if not exist "%HLAS_ROOT%\frontend\package.json" goto invalidCheckout

powershell.exe -NoProfile -Command "$conflict=$false; $ports=@($env:HLAS_LOCAL_BACKEND_PORT,$env:HLAS_LOCAL_WEB_PORT); if($ports[0] -eq $ports[1] -or @($ports|Where-Object {$_ -notmatch '^\d{4,5}$' -or [int]$_ -lt 1024 -or [int]$_ -gt 65535}).Count){Write-Host 'Invalid local ports'; exit 1}; foreach($port in $ports){$tcp=[Net.Sockets.TcpClient]::new(); try{$busy=$tcp.ConnectAsync('127.0.0.1',$port).Wait(500) -and $tcp.Connected}catch{$busy=$false}finally{$tcp.Dispose()}; if($busy){$conflict=$true; $listener=Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue|Select-Object -First 1; $process=if($listener){Get-CimInstance Win32_Process -Filter ('ProcessId='+$listener.OwningProcess) -ErrorAction SilentlyContinue}; $source=''; if($process -and $process.CommandLine -match '(?i)([a-z]:[^;""\r\n]*?)\\backend\\target\\classes'){ $source=' - backend checkout '+$Matches[1] }; Write-Host ('Port '+$port+' is occupied'+$source+'. Stop that run in its own terminal or IntelliJ, then retry.')}}; if($conflict){exit 1}"
if errorlevel 1 exit /b 1

if not exist "%HLAS_MAP_LIBRARY_ROOT%\catalogue.json" (
    echo Map catalogue missing. Set HLAS_MAP_LIBRARY_ROOT to the processed map library.
    exit /b 1
)
powershell.exe -NoProfile -Command "$ErrorActionPreference='Stop'; try{$root=$env:HLAS_MAP_LIBRARY_ROOT; $cat=Get-Content -LiteralPath (Join-Path $root 'catalogue.json') -Raw -Encoding utf8|ConvertFrom-Json; foreach($group in 'CADASTRAL_2014','GENERAL_PLANNING','ZONING_PLANNING','LAND_USE_PLANNING'){$item=$cat.sources|Where-Object group -eq $group|Select-Object -First 1; if(-not $item -or $item.revision -notmatch '^v\d{1,4}-[a-f0-9]{64}$'){throw 'Missing source'}; $folder=Join-Path $root ($group+'\'+$item.revision); if(-not (Test-Path -LiteralPath (Join-Path $folder 'drawing.sqlite') -PathType Leaf) -or -not (Test-Path -LiteralPath (Join-Path $folder 'tiles\0\0\0.png') -PathType Leaf)){throw ('Missing derived assets: '+$group)}}}catch{Write-Host ('Invalid map library: '+$_.Exception.Message); exit 1}"
if errorlevel 1 exit /b 1

if not defined HLAS_MAP_TILE_PYTHON for /f "delims=" %%I in ('where.exe python.exe 2^>nul') do if not defined HLAS_MAP_TILE_PYTHON set "HLAS_MAP_TILE_PYTHON=%%I"
if not exist "%HLAS_MAP_TILE_PYTHON%" (
    echo Set HLAS_MAP_TILE_PYTHON to an installed Python executable.
    exit /b 1
)
"%HLAS_MAP_TILE_PYTHON%" -c "import pymupdf, PIL"
if errorlevel 1 (
    echo The map renderer needs PyMuPDF and Pillow. Choose the Python that already has these libraries.
    exit /b 1
)
if "%HLAS_DEMO_PRODUCTION%"=="1" (
    set "HLAS_MAP_CACHE_ONLY=true"
    "%HLAS_MAP_TILE_PYTHON%" -B "%HLAS_MAP_TILE_SCRIPT%" prepare-demo "%HLAS_MAP_LIBRARY_ROOT%" "%HLAS_VECTOR_ROOT%" "%HLAS_MAP_LIBRARY_ROOT%\..\HLAS_1997_P3_MVP" --check
    if errorlevel 1 exit /b 1
)
if not exist "%HLAS_ROOT%\frontend\node_modules\vite\bin\vite.js" (
    echo Frontend dependencies are missing. Run npm ci in the frontend folder first.
    exit /b 1
)
where.exe npm.cmd >nul 2>nul
if errorlevel 1 (
    echo npm.cmd was not found on PATH.
    exit /b 1
)
if not defined HLAS_DB_URL goto missingDatabase
if not defined HLAS_DB_USERNAME goto missingDatabase
if not defined HLAS_DB_PASSWORD goto missingDatabase

powershell.exe -NoProfile -Command "$ErrorActionPreference='Stop'; try{$root=$env:HLAS_VECTOR_ROOT; if($env:HLAS_VECTOR_URL -notmatch '^jdbc:postgresql://127\.0\.0\.1:([0-9]{4,5})/(hlas_cadastral_survey(?:_test)?)$'){throw 'Invalid local vector database URL'}; $port=$Matches[1]; $db=$Matches[2]; if($env:HLAS_DB_URL -match ('/'+$db+'(?:\?|$)')){throw 'Main and vector database must be separate'}; $pg=Join-Path $root 'pgdata'; if(!(Test-Path -LiteralPath (Join-Path $pg 'PG_VERSION'))){throw 'Vector database not prepared'}; if(!(Test-Path -LiteralPath (Join-Path $root '.reader-password'))){throw 'Missing local read-only vector account'}; & pg_ctl -D $pg status *> $null; if($LASTEXITCODE -ne 0){if(Get-NetTCPConnection -LocalPort ([int]$port) -State Listen -ErrorAction SilentlyContinue){throw ('Vector port '+$port+' is in use')}; $log=Join-Path $root 'postgres.log'; $portOptions='-h 127.0.0.1 -p '+$port; & pg_ctl -D $pg -l $log -o $portOptions -w -t 15 start; if($LASTEXITCODE){throw 'Could not start the private vector store'}}; $env:PGPASSWORD=(Get-Content -Raw -LiteralPath (Join-Path $root '.reader-password')).Trim(); $env:PGCONNECT_TIMEOUT='3'; $result=& psql -X -w -A -t -h 127.0.0.1 -p $port -U vector_reader -d $db -c 'SELECT current_database(), EXISTS(SELECT 1 FROM cadastral_vector.maps WHERE year=2014)'; if($LASTEXITCODE -or $result -ne ($db+'|t')){throw 'Vector storage is unavailable or 2014 has not been imported'}; exit 0}catch{Write-Host ('Vector store: '+$_.Exception.Message); exit 1}"
if errorlevel 1 exit /b 1

if not defined HLAS_TESSERACT_PATH if exist "%ProgramFiles%\Tesseract-OCR\tesseract.exe" set "HLAS_TESSERACT_PATH=%ProgramFiles%\Tesseract-OCR\tesseract.exe"
if defined HLAS_TESSERACT_PATH if not defined HLAS_TESSDATA_DIR for %%I in ("%HLAS_TESSERACT_PATH%") do if exist "%%~dpItessdata\vie.traineddata" set "HLAS_TESSDATA_DIR=%%~dpItessdata"
if not defined HLAS_DOCUMENT_STORAGE_ROOT echo To upload or reopen documents, set HLAS_DOCUMENT_STORAGE_ROOT to the existing document store.
if "%HLAS_DEMO_PRODUCTION%"=="1" (
    pushd "%HLAS_ROOT%\frontend"
    if errorlevel 1 exit /b 1
    call npm.cmd run build
    if errorlevel 1 (
        popd
        exit /b 1
    )
    popd
)
set "SERVER_PORT=%HLAS_LOCAL_BACKEND_PORT%"
set "SERVER_ADDRESS=127.0.0.1"
echo Starting HLAS from "%HLAS_ROOT%".
start "HLAS Backend" /D "%HLAS_ROOT%\backend" cmd.exe /D /K call mvnw.cmd -B spring-boot:run
powershell.exe -NoProfile -Command "$deadline=(Get-Date).AddSeconds(60); do{try{$health=Invoke-RestMethod ('http://127.0.0.1:'+$env:HLAS_LOCAL_BACKEND_PORT+'/api/health') -TimeoutSec 2; if($health.backend -eq 'UP'){try{Invoke-WebRequest ('http://127.0.0.1:'+$env:HLAS_LOCAL_BACKEND_PORT+'/api/map-library') -UseBasicParsing -TimeoutSec 2|Out-Null}catch{if($_.Exception.Response.StatusCode -eq 401){exit 0}}; break}}catch{}; Start-Sleep -Milliseconds 500}while((Get-Date) -lt $deadline); Write-Host 'Backend or map API is unavailable. See the HLAS Backend window.'; exit 1"
if errorlevel 1 exit /b 1
start "HLAS Frontend" /D "%HLAS_ROOT%\frontend" cmd.exe /D /K call "%~f0" --frontend
echo HLAS: http://127.0.0.1:%HLAS_LOCAL_WEB_PORT%
exit /b 0

:startFrontend
if "%HLAS_DEMO_PRODUCTION%"=="1" (
    node.exe node_modules\vite\bin\vite.js preview
    exit /b
)
if "%HLAS_LOCAL_BACKEND_PORT%:%HLAS_LOCAL_WEB_PORT%"=="8080:5173" (
    call npm.cmd run dev
    exit /b
)
node.exe -e "import('vite').then(async ({createServer})=>{const server=await createServer({server:{port:Number(process.env.HLAS_LOCAL_WEB_PORT),proxy:{'/api':'http://127.0.0.1:'+process.env.HLAS_LOCAL_BACKEND_PORT}}});await server.listen();server.printUrls()}).catch(error=>{console.error(error.message);process.exitCode=1})"
exit /b %ERRORLEVEL%

:invalidCheckout
echo This launcher must run from the HLAS checkout that contains the map library API.
exit /b 1

:missingDatabase
set "HLAS_LAUNCHER=%~f0"
powershell.exe -NoProfile -Command "$ErrorActionPreference='Stop'; if(-not $env:HLAS_DB_URL){$env:HLAS_DB_URL=Read-Host 'JDBC URL of the prepared local HLAS database (V9 applied)'}; if(-not $env:HLAS_DB_USERNAME){$env:HLAS_DB_USERNAME=Read-Host 'Database user'}; if(-not $env:HLAS_DB_PASSWORD){$password=Read-Host 'Database password' -AsSecureString; if($password.Length -eq 0){exit 1}; $buffer=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($password); try{$env:HLAS_DB_PASSWORD=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($buffer)}finally{[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($buffer)}}; if(-not $env:HLAS_DB_URL -or -not $env:HLAS_DB_USERNAME -or -not $env:HLAS_DB_PASSWORD){exit 1}; & $env:HLAS_LAUNCHER; exit $LASTEXITCODE"
exit /b %ERRORLEVEL%
