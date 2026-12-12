import { firebaseConfig, hasFirebaseConfig } from './firebase-config.js?v=2026-12-12-9';

let app = null;
let auth = null;
let db = null;
let fb = null;

async function loadFirebase() {
  if (fb) return fb;
  const appMod = await import('https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js');
  const authMod = await import('https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js');
  const fsMod = await import('https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js');
  fb = { appMod, authMod, fsMod };
  return fb;
}

function normPhone(input) {
  const digits = String(input || '').replace(/[^\d]/g, '');
  return digits;
}
function phoneToEmail(phone) {
  const d = normPhone(phone);
  if (!d) return '';
  return `p${d}@jarvis-user.local`;
}

export const Auth = {
  ready: false,
  user: null,

  async init() {
    if (!hasFirebaseConfig()) {
      this.ready = false;
      return { configured: false };
    }
    const { appMod, authMod, fsMod } = await loadFirebase();
    app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(firebaseConfig);
    auth = authMod.getAuth(app);
    db = fsMod.getFirestore(app);
    this.ready = true;
    return { configured: true };
  },

  isConfigured() { return hasFirebaseConfig(); },

  onChange(cb) {
    if (!auth || !fb) return () => {};
    return fb.authMod.onAuthStateChanged(auth, (u) => cb(u || null));
  },

  currentUser() { return auth?.currentUser || null; },

  async signUp({ method, identifier, password }) {
    if (!auth) throw new Error('Firebase is not configured.');
    const { authMod } = fb;
    const email = method === 'phone' ? phoneToEmail(identifier) : String(identifier || '').trim().toLowerCase();
    if (!email) throw new Error('Enter a valid Gmail/number.');
    if (!password || password.length < 6) throw new Error('Password must be at least 6 characters.');
    const cred = await authMod.createUserWithEmailAndPassword(auth, email, password);
    await this.saveProfile(cred.user, { method, identifier: String(identifier||'').trim() });
    return cred.user;
  },

  async signIn({ method, identifier, password }) {
    if (!auth) throw new Error('Firebase is not configured.');
    const { authMod } = fb;
    const email = method === 'phone' ? phoneToEmail(identifier) : String(identifier || '').trim().toLowerCase();
    if (!email) throw new Error('Enter a valid Gmail/number.');
    if (!password) throw new Error('Enter your password.');
    const cred = await authMod.signInWithEmailAndPassword(auth, email, password);
    return cred.user;
  },

  // Log in, and if the account does not exist yet, create it with the same
  // details. Prevents the common "login failed" dead end for new users.
  async signInOrCreate({ method, identifier, password }) {
    try {
      return await this.signIn({ method, identifier, password });
    } catch (e) {
      const code = e?.code || '';
      const missing = code === 'auth/user-not-found'
        || code === 'auth/invalid-credential'
        || code === 'auth/invalid-login-credentials';
      if (!missing) throw e;
      try {
        return await this.signUp({ method, identifier, password });
      } catch (e2) {
        // Account actually exists -> the original attempt had a bad password.
        if (e2?.code === 'auth/email-already-in-use') throw e;
        throw e2;
      }
    }
  },

  async signOut() {
    if (!auth) return;
    await fb.authMod.signOut(auth);
  },

  async saveProfile(user, extra = {}) {
    if (!db || !user) return;
    const { fsMod } = fb;
    const ref = fsMod.doc(db, 'users', user.uid);
    await fsMod.setDoc(ref, {
      uid: user.uid,
      email: user.email || null,
      updatedAt: Date.now(),
      ...extra
    }, { merge: true });
  },

  async loadUserData() {
    if (!db || !auth?.currentUser) return null;
    const { fsMod } = fb;
    const ref = fsMod.doc(db, 'users', auth.currentUser.uid);
    const snap = await fsMod.getDoc(ref);
    return snap.exists() ? snap.data() : null;
  },

  async saveUserData(patch) {
    if (!db || !auth?.currentUser) return false;
    const { fsMod } = fb;
    const ref = fsMod.doc(db, 'users', auth.currentUser.uid);
    await fsMod.setDoc(ref, { ...patch, updatedAt: Date.now() }, { merge: true });
    return true;
  }
};
