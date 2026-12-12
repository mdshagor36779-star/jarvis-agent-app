# Android APK (Capacitor)

This is the same web app packaged as an Android app.

## Build
1. Install Node.js + Android Studio (SDK).
2. In this folder:
   ```bash
   npm install
   npx cap add android
   npx cap sync android
   npx cap open android
   ```
3. In Android Studio build APK/AAB.

## Permissions (for mic/voice)
In `android/app/src/main/AndroidManifest.xml` add:
```xml
<uses-permission android:name="android.permission.INTERNET" />
<uses-permission android:name="android.permission.RECORD_AUDIO" />
<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
```

## Background / other apps
A normal WebView app pauses when backgrounded. For real background voice/agent across other apps, add a native Android foreground service (mic) and connect it to the web UI. This project is already prepared as a web UI; native foreground-service code is the Android-side part.
