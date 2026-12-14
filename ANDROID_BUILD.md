# Android APK build (Capacitor)

The same web app packaged as an Android app. The web code is ready; the APK
needs Android Studio on a computer (it cannot be compiled inside the phone
workspace).

## 1. What you need on your computer

| Item | Why |
| --- | --- |
| Node.js 18+ | runs Capacitor commands |
| Android Studio (latest) + Android SDK + JDK 17/21 | compiles the APK |
| This project folder | already contains `capacitor.config.json` and Capacitor in `package.json` |
| A keystore file (`.jks`) | signs the release APK; keep the password safe |

## 2. Build steps

```bash
cd jarvis-agent
npm install
npx cap add android          # only the first time
npx cap sync android
npx cap open android         # opens Android Studio
```

In Android Studio: **Build → Generate Signed Bundle / APK → APK → release**.
Create or select your keystore, then build. The APK appears in
`android/app/release/`.

For a quick debug APK you can also run `cd android && ./gradlew assembleDebug`.

## 3. Firebase — what is actually needed

The app already uses **Firebase JS SDK** (email/password login + Firestore)
inside the WebView. That keeps working in the APK **without** the native
Firebase Android SDK and **without** `google-services.json`.

Add native Firebase only if you later want:
- native Google Sign-In (instead of the email/password form),
- phone OTP without a browser,
- push notifications (FCM).

In that case: create an Android app in Firebase console with package
`com.jarvis.agent`, download `google-services.json` into `android/app/`, and add
the Google Services Gradle plugin. Nothing else in this app needs it.

If you ever use OAuth popup/redirect login, add `https://localhost` to
Firebase → Authentication → Settings → Authorized domains.

### Firestore rules for JARVIS STORAGE backups

Project files are backed up in a subcollection so a large vault can never
break the 1 MB account document. Allow the signed-in user to read and write
both the account document and that subcollection:

```
match /users/{uid} {
  allow read, write: if request.auth != null && request.auth.uid == uid;
  match /files/{docId} {
    allow read, write: if request.auth != null && request.auth.uid == uid;
  }
}
```

If the subcollection is blocked, the app still saves everything to the device
and shows the error only in the console; chats/settings/tasks keep syncing
normally.

### Google Drive button (JARVIS STORAGE → Link your Google Drive)

Google does not allow an app to ship someone else's OAuth client secret, so
the app owner creates one free **OAuth Web client ID**:

1. Google Cloud Console → APIs & Services → Enable **Google Drive API**.
2. Credentials → Create credentials → OAuth client ID → **Web application**.
3. Authorised JavaScript origins: add every origin the app runs on, e.g.
   `https://mdshagor36779-star.github.io` and `https://localhost`.
4. Copy the client ID (ends with `.apps.googleusercontent.com`).
5. In the app: Storage → JARVIS STORAGE → **LINK YOUR GOOGLE DRIVE** and paste it.

The app requests only `drive.file` (files it creates), never the rest of the
user's Drive. Google blocks OAuth popups inside some embedded WebViews; if the
button reports an error in the APK, connect Drive in the browser version once,
or use the account backup (Firestore) and the manual `.json` export instead.

## 4. Permissions (mic/voice)

After `npx cap add android`, put these in
`android/app/src/main/AndroidManifest.xml`:

```xml
<uses-permission android:name="android.permission.INTERNET" />
<uses-permission android:name="android.permission.RECORD_AUDIO" />
<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_MICROPHONE" />
<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
<uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" />
<uses-permission android:name="android.permission.MANAGE_EXTERNAL_STORAGE" />
```

`MANAGE_EXTERNAL_STORAGE` powers **MOBILE STORAGE** (browse the phone's real
files). Android 11+ never grants it automatically: the app's Storage screen has
a **GRANT FILE ACCESS** button that opens the system “All files access” page.
The manifest also sets `android:requestLegacyExternalStorage="true"` for
Android 10. Without that permission, JARVIS STORAGE and Google Drive still work
normally; only the phone file browser is limited.

Android 13+ asks the user for the microphone permission on first use; allow it.

## 5. Background use (other apps open)

A normal WebView pauses when the app goes to the background. For voice/agent
work while other apps are open, add a native **foreground service** with a
microphone type and a persistent notification, and let it own the mic stream.
This is Android-side code; the web UI is already prepared for it.

## 6. Real CPU / GPU / temperature in the APK

A browser cannot read total CPU load, GPU load or the temperature sensor, so the
web HUD shows measured thread/render load (values prefixed with `≈`) and `N/A`
for temperature. **This is not fake data** — it is what the browser exposes.

In the APK you can show true device values with the included bridge:

1. Copy `android-native/JarvisNative.java` to
   `android/app/src/main/java/com/jarvis/agent/JarvisNative.java`.
2. In `MainActivity.java` (`onCreate`):

   ```java
   getBridge().getWebView().addJavascriptInterface(
       new JarvisNative(this), "JarvisNative");
   ```

3. Rebuild. The HUD detects `window.JarvisNative`, reads real CPU load from
   `/proc/stat`, GPU busy from the vendor sysfs path when available, and the
   temperature from a thermal zone (battery temperature as fallback).

Some phones lock thermal/GPU sysfs files; the HUD then shows `N/A` for that row
instead of inventing a number.

## 7. What was verified here

- Web app boots, login works, HUD renders.
- HUD command log scrolls inside a fixed box; dock/mic buttons no longer move
  when the log fills.
- No random CPU/GPU/temperature values remain.
