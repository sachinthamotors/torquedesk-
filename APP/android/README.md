# TorqueDesk Android app

This native Android app wraps the existing TorqueDesk web application. It does not contain or run the Node.js server or dealership database; a reachable HTTPS TorqueDesk server is required.

## Build a debug APK

1. Install Android Studio and its Android SDK Platform 35.
2. Open this `android` folder as a project in Android Studio and allow Gradle sync to finish. The checked-in wrapper uses Gradle 8.9.
3. Select **Build > Build APK(s)**, or run `.\gradlew.bat assembleDebug` in PowerShell from this folder.
4. The debug APK is written to `app/build/outputs/apk/debug/app-debug.apk`.
5. Install the APK on an Android phone. On first launch, enter the HTTPS server address, for example `https://torquedesk.example.com`. The app opens the `/APP/` entry point.

For a customer/staff release, use **Build > Generate Signed Bundle / APK** in Android Studio and create a private signing key. Keep the keystore and its password private and backed up; do not put them in this project or share them in chat.

## Included device features

- HTTPS-only server setup and same-origin navigation.
- Android camera permission for the web app's barcode scanner.
- Android photo/file picker for job photos and imports.
- Android print dialog for 80 mm receipts and A4 purchase orders. Select a compatible system print service and paper size.

The APK is a native WebView container for the shared web UI; all accounts, API actions and business data remain on the server. The web app's existing offline queue is available after the app shell has loaded, but server-dependent actions still need a connection.
