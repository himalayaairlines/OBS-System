@echo off
cd /d "%~dp0"
echo Building the iOS app on EAS and sending it to App Store Connect (TestFlight)...
echo This takes about 15-30 minutes. Keep this window open.
echo.
call npx eas-cli build -p ios --profile production --non-interactive --auto-submit
echo.
echo Finished. Check the result above.
pause
