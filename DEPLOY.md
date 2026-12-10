# Deploy (Firebase Hosting - Google free tier)

This is a static web app (no server code). Firebase Hosting free tier is enough.

## 1) Install Firebase CLI
```sh
npm install -g firebase-tools
```

## 2) Login to Google
```sh
firebase login
```

## 3) Create/select a Firebase project
- Create a project at https://console.firebase.google.com (free)
- Put the project id in `.firebaserc` (replace `YOUR_FIREBASE_PROJECT_ID`)

## 4) Deploy
```sh
cd ~/projects/jarvis-agent
firebase deploy --only hosting
```

You will get a URL like `https://<project-id>.web.app`.

## Notes
- The app calls Gemini API directly from the browser. Keep your API key private.
- For mic to work, the app must be served over HTTPS (Firebase Hosting provides HTTPS).
