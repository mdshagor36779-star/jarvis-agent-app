/**
 * Firebase config.
 * Fill these values from Firebase Console (Project settings > Web app).
 */
export const firebaseConfig = {
  apiKey: "AIzaSyCndsxUPTsLPr3BjmHtrDoB0CXUqZZoUZU",
  authDomain: "jarvis-3f038.firebaseapp.com",
  projectId: "jarvis-3f038",
  storageBucket: "jarvis-3f038.firebasestorage.app",
  messagingSenderId: "851658261367",
  appId: "1:851658261367:web:874fc3e25a31dcb5b19772",
  measurementId: "G-CR30XS5D0L"
};

export function hasFirebaseConfig() {
  return !!(firebaseConfig.apiKey && firebaseConfig.projectId && firebaseConfig.appId);
}
