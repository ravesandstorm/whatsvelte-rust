@echo off
setlocal enabledelayedexpansion

:: Accept terminal argument and check if empty
if "%~1"=="" (
    echo usage: release.bat ^<major^|minor^|patch^>
    exit /b 1
)

:: Stop immediately if jq is not installed
where jq >nul 2>&1
if errorlevel 1 (
    echo X Error: jq is not installed. Please install jq before releasing.
    exit /b 1
)

:: Run the core logic
call :bump_version "%~1"
exit /b %errorlevel%

:bump_version
set "part=%~1"

:: Locate the tauri.conf.json file relative to the git repository root
set "GIT_ROOT="
for /f "tokens=*" %%i in ('git rev-parse --show-toplevel 2^>nul') do set "GIT_ROOT=%%i"
if not defined GIT_ROOT (
    echo X Error: Not a git repository^!
    exit /b 1
)
set "GIT_ROOT=%GIT_ROOT:/=\%"

:: Check for uncommitted local changes (including untracked files)
set "UNCOMMITTED="
for /f "delims=" %%i in ('git status --porcelain') do set "UNCOMMITTED=true"
if defined UNCOMMITTED (
    echo X Error: Working directory is not clean. Please commit or stash local changes before releasing.
    exit /b 1
)

:: Ensure local and remote are in sync
echo Fetching latest remote state...
call git fetch -q
if errorlevel 1 (
    echo X Error: Failed to fetch from remote^!
    exit /b 1
)

set "LOCAL_HEAD="
set "REMOTE_HEAD="
for /f "tokens=*" %%i in ('git rev-parse HEAD 2^>nul') do set "LOCAL_HEAD=%%i"
for /f "tokens=*" %%i in ('git rev-parse @{u} 2^>nul') do set "REMOTE_HEAD=%%i"

if not defined LOCAL_HEAD (
    echo X Error: Failed to resolve HEAD^!
    exit /b 1
)
if not defined REMOTE_HEAD (
    echo X Error: No upstream tracking branch configured for the current branch^!
    exit /b 1
)
if not "%LOCAL_HEAD%"=="%REMOTE_HEAD%" (
    echo X Error: Local and remote branches are out of sync. Please pull/push before releasing.
    exit /b 1
)

set "conf=%GIT_ROOT%\src-tauri\tauri.conf.json"

:: Check if the file actually exists
if not exist "%conf%" (
    echo X Error: %conf% not found^!
    exit /b 1
)

:: Get current version using jq
set "cur="
for /f "tokens=*" %%i in ('jq -e -r ".version" "%conf%" 2^>nul') do set "cur=%%i"
if not defined cur (
    echo X Error: Failed to read .version from %conf% using jq^!
    exit /b 1
)

:: Parse and validate major, minor, and patch values
set "major="
set "minor="
set "patch="
set "extra="
for /f "tokens=1,2,3,4 delims=." %%a in ("%cur%") do (
    set "major=%%a"
    set "minor=%%b"
    set "patch=%%c"
    set "extra=%%d"
)
if not defined major goto :invalid_version
if not defined minor goto :invalid_version
if not defined patch goto :invalid_version
if defined extra goto :invalid_version
echo(%major%| findstr /r "^[0-9][0-9]*$" >nul || goto :invalid_version
echo(%minor%| findstr /r "^[0-9][0-9]*$" >nul || goto :invalid_version
echo(%patch%| findstr /r "^[0-9][0-9]*$" >nul || goto :invalid_version
goto :version_ok

:invalid_version
echo X Error: Invalid version "%cur%" in %conf%^!
exit /b 1

:version_ok
:: Increment the version based on input choice
if "%part%"=="major" (
    set /a major+=1
    set "minor=0"
    set "patch=0"
) else if "%part%"=="minor" (
    set /a minor+=1
    set "patch=0"
) else if "%part%"=="patch" (
    set /a patch+=1
) else (
    echo usage: release.bat ^<major^|minor^|patch^>
    exit /b 1
)

set "new=%major%.%minor%.%patch%"

:: Safely update the JSON file using jq arguments
call jq --arg v "%new%" ".version = $v" "%conf%" > "%conf%.tmp"
if errorlevel 1 (
    echo X Error: Failed to update JSON using jq.
    if exist "%conf%.tmp" del /q "%conf%.tmp"
    exit /b 1
)
for %%s in ("%conf%.tmp") do if %%~zs equ 0 (
    echo X Error: jq produced an empty file for %conf%.
    del /q "%conf%.tmp"
    exit /b 1
)
move /y "%conf%.tmp" "%conf%" >nul
if errorlevel 1 (
    echo X Error: Failed to replace %conf%.
    if exist "%conf%.tmp" del /q "%conf%.tmp"
    exit /b 1
)

:: Sync workspace package versions (root + svelte-frontend):
::   1. package.json            .version
::   2. package-lock.json       .version
::   3. package-lock.json       .packages[""].version
set "PKG_FILES="
for %%f in (package.json package-lock.json svelte-frontend\package.json svelte-frontend\package-lock.json) do (
    if not exist "%GIT_ROOT%\%%f" (
        echo X Error: %GIT_ROOT%\%%f not found^!
        exit /b 1
    )
    call jq --arg v "%new%" --arg k "" ".version = $v | if (.packages? // {} | has($k)) then .packages[$k].version = $v else . end" "%GIT_ROOT%\%%f" > "%GIT_ROOT%\%%f.tmp"
    if errorlevel 1 (
        echo X Error: Failed to update %%f using jq.
        if exist "%GIT_ROOT%\%%f.tmp" del /q "%GIT_ROOT%\%%f.tmp"
        exit /b 1
    )
    for %%s in ("%GIT_ROOT%\%%f.tmp") do if %%~zs equ 0 (
        echo X Error: jq produced an empty file for %%f.
        del /q "%GIT_ROOT%\%%f.tmp"
        exit /b 1
    )
    move /y "%GIT_ROOT%\%%f.tmp" "%GIT_ROOT%\%%f" >nul
    if errorlevel 1 (
        echo X Error: Failed to replace %%f.
        if exist "%GIT_ROOT%\%%f.tmp" del /q "%GIT_ROOT%\%%f.tmp"
        exit /b 1
    )
    set PKG_FILES=!PKG_FILES! "%GIT_ROOT%\%%f"
)

:: Git Operations
call git add "%conf%" !PKG_FILES!
if errorlevel 1 exit /b 1
call git commit -m "chore: bump version to v%new%"
if errorlevel 1 exit /b 1
call git tag "v%new%"
if errorlevel 1 exit /b 1
call git push origin main
if errorlevel 1 exit /b 1
call git push origin "v%new%"
if errorlevel 1 exit /b 1
echo Success^! Released v%new%

exit /b 0
