@echo off
setlocal EnableExtensions DisableDelayedExpansion
cd /d "%~dp0" || goto failed
title SVMS V13 Official - keep legacy until cutover
for %%F in (app.js index.html v12-legacy.html v12-legacy-app.js v13-test.html v13-test-app.js data\stores_index.json data\gt_index.json data\cvs_index.json data\cvs_sales_index.json) do if not exist "%%F" goto failed
if exist "_worker.js" goto failed
if exist "_routes.json" goto failed
git rev-parse --is-inside-work-tree >nul 2>&1 || goto failed
git diff --cached --quiet || goto failed
for %%F in (data/stores_index.json data/gt_index.json data/cvs_index.json data/cvs_sales_index.json) do (
 git ls-files --error-unmatch "%%F" >nul 2>&1 || goto failed
)
echo Back up the old Mobile and Worker OUTSIDE Git first.
echo Confirm Worker updated, V13_CUTOVER not 1, and no existing Pages routing.
echo V13 root will replace V12 root. V12 drafts can be opened at /v12-legacy.
echo Both versions share public indexes until cutover. No Master changes.
set /p "CONFIRM=Type V13 to publish: "
if /i not "%CONFIRM%"=="V13" goto failed
git add -- app.js index.html v12-legacy.html v12-legacy-app.js v13-test.html v13-test-app.js Publish_V13_Official_Now.bat || goto failed
git diff --cached --quiet
if errorlevel 2 goto failed
if errorlevel 1 (
 git commit -m "SVMS V13 official homepage with temporary V12 legacy entry" || goto failed
)
git push || goto failed
echo Verify Cloudflare deployment, both versions, and pending drafts.
echo V13: https://svms-mobile.pages.dev/
echo V12: https://svms-mobile.pages.dev/v12-legacy
pause
exit /b 0
:failed
echo STOP: check Git status, backup and routing. No Generate or Master update.
pause
exit /b 1
