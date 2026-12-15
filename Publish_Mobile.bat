@echo off
setlocal EnableExtensions
chcp 65001 >nul
cd /d "%~dp0"
title SVMS Mobile Publish V11
set "BASE=%USERPROFILE%\Dropbox\StoreVisitMasterAI_v2"
set "QUERY=%BASE%\SVMS_Query_Engine\query.py"
set "SETTINGS=%BASE%\config\settings.json"
set "SOURCE=%BASE%\output"
if not exist "%QUERY%" goto failed
if not exist "%SETTINGS%" goto failed
if not exist "%SOURCE%" goto failed
git rev-parse --is-inside-work-tree >nul 2>&1
if errorlevel 1 goto failed
echo [1/4] Build Mobile data V11...
python "%QUERY%" --source-dir "%SOURCE%" --settings "%SETTINGS%" --output "%CD%\data\stores_index.json"
if errorlevel 1 goto failed
for %%F in (stores_index gt_index cvs_index cvs_sales_index product_analysis_manifest) do if not exist "data\%%F.json" goto failed
echo [2/4] Stage files and validate size...
git add -- app.js index.html Publish_Mobile.bat data/stores_index.json data/gt_index.json data/cvs_index.json data/cvs_sales_index.json data/product_analysis_manifest.json data/analytics
if errorlevel 1 goto failed
python -c "import subprocess,pathlib,sys; paths=subprocess.check_output(['git','ls-files','-z']).decode('utf-8').split(chr(0)); bad=[(p,pathlib.Path(p).stat().st_size) for p in paths if p and pathlib.Path(p).is_file() and pathlib.Path(p).stat().st_size>25*1024*1024]; print('Oversize files:',bad); sys.exit(bool(bad))"
if errorlevel 1 goto failed
echo [3/4] Commit changes...
git diff --cached --quiet
if errorlevel 2 goto failed
if errorlevel 1 (
  git commit -m "Update Mobile V11 split indexes"
  if errorlevel 1 goto failed
)
echo [4/4] Push to GitHub...
git push
if errorlevel 1 goto failed
echo Publish completed successfully. Check Cloudflare deployment status.
pause
exit /b 0
:failed
echo [ERROR] Publish stopped. Check the output above. Master files unchanged.
pause
exit /b 1
