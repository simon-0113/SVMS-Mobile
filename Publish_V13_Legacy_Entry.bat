@echo off
setlocal EnableExtensions DisableDelayedExpansion
cd /d "%~dp0" || goto failed
title SVMS V13 - temporary legacy recovery entry
for %%F in (app.js index.html v13-test.html v13-test-app.js v12-legacy.html v12-legacy-app.js Publish_V13_Legacy_Entry.bat) do if not exist "%%F" goto failed
if exist "_worker.js" goto failed
if exist "_routes.json" goto failed
git rev-parse --is-inside-work-tree >nul 2>&1 || goto failed
git diff --cached --quiet || goto failed
git diff --quiet HEAD -- app.js v13-test-app.js v12-legacy.html v12-legacy-app.js || goto failed
for %%F in (index.html v13-test.html app.js v12-legacy.html v12-legacy-app.js) do git ls-files --error-unmatch "%%F" >nul 2>&1 || goto failed
findstr /c:"v13LegacyLogin" index.html >nul || goto failed
findstr /c:"v13LegacyHome" v13-test.html >nul || goto failed
echo Publish ONLY temporary V12 recovery links. No Generate or Master update.
set /p "CONFIRM=Type V13 to publish: "
if /i not "%CONFIRM%"=="V13" goto failed
git add -- index.html v13-test.html Publish_V13_Legacy_Entry.bat || goto failed
git diff --cached --quiet
if errorlevel 2 goto failed
if errorlevel 1 (
 git commit -m "Add temporary V12 recovery links to V13 login and home" || goto failed
)
git push || goto failed
echo Verify Cloudflare Pages deployment and legacy draft access.
echo https://svms-mobile.pages.dev/
pause
exit /b 0
:failed
echo STOP: inspect Git status and current version before retry. Master unchanged.
pause
exit /b 1
