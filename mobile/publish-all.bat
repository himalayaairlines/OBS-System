@echo off
cd /d "%~dp0"
echo Building the store versions for iOS and Android and sending them to
echo App Store Connect (TestFlight) and Google Play. About 20-40 minutes.
echo.
call npx eas-cli build -p all --profile production --auto-submit
echo.
echo Finished. Check the result above.
pause
