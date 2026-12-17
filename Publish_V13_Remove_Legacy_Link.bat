@echo off
setlocal EnableExtensions DisableDelayedExpansion
cd /d "%~dp0" || goto failed
title SVMS V13 - remove legacy links only
for %%F in (index.html app.js v13-test.html v13-test-app.js) do if not exist "%%F" goto failed
if exist "_worker.js" goto failed
if exist "_routes.json" goto failed
git rev-parse --is-inside-work-tree >nul 2>&1 || goto failed
git diff --cached --quiet || goto failed
git diff --quiet HEAD -- index.html app.js v13-test-app.js || goto failed
for %%F in (index.html app.js v13-test.html v13-test-app.js) do git ls-files --error-unmatch "%%F" >nul 2>&1 || goto failed
findstr /c:"v13LoginForm" index.html >nul && goto failed
findstr /c:"v13LoginForm" v13-test.html >nul || goto failed
findstr /c:"v13LegacyLogin" /c:"v13LegacyHome" /c:"/v12-legacy" v13-test.html >nul && goto failed
echo Publish ONLY v13-test.html and this batch file. V12 home stays unchanged.
set /p "CONFIRM=Type V13 to publish: "
if /i not "%CONFIRM%"=="V13" goto failed
git add -- v13-test.html Publish_V13_Remove_Legacy_Link.bat || goto failed
git diff --cached --quiet
if errorlevel 2 goto failed
if errorlevel 1 (
 git commit -m "Remove V12 recovery links from V13 entry" || goto failed
)
git push || goto failed
echo Verify Cloudflare Pages deployment:
echo V12: https://svms-mobile.pages.dev/
echo V13: https://svms-mobile.pages.dev/v13-test.html
pause
exit /b 0
:failed
echo STOP: check current files and Git status. No Generate or Master update.
pause
exit /b 1
