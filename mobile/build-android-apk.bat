@echo off
cd /d "%~dp0"
echo Installing packages (adds Face ID / fingerprint support)...
call npm install
if errorlevel 1 goto failed
echo.
echo Building a test APK for Android on EAS (about 10-20 minutes)...
echo When it finishes, EAS shows a link and a QR code to download the APK.
echo.
call npx eas-cli build -p android --profile preview
if errorlevel 1 goto failed
echo.
echo Done. Open the link above on your phone, download the APK and install it.
pause
exit /b 0
:failed
echo.
echo Something went wrong. Read the messages above.
pause
exit /b 1
