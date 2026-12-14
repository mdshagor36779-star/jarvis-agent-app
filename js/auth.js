import { firebaseConfig, hasFirebaseConfig } from './firebase-config.js?v=2026-12-14-10';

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
    try {
      auth = authMod.initializeAuth(app, {
        persistence: [authMod.indexedDBLocalPersistence, authMod.browserLocalPersistence]
      });
    } catch {
      auth = authMod.getAuth(app);
    }
    db = fsMod.getFirestore(app);
    this.ready = true;
    return { configured: true };
  },

  isConfigured() { return hasFirebaseConfig(); },

  normalizedId(method, identifier) {
    if (method === 'phone') return normPhone(identifier);
    return String(identifier || '').trim().toLowerCase();
  },

  async checkEmailMethods(method, identifier) {
    if (!auth || !fb?.authMod?.fetchSignInMethodsForEmail) return null;
    try {
      const email = method === 'phone' ? phoneToEmail(identifier) : String(identifier || '').trim().toLowerCase();
      if (!email) return null;
      return await fb.authMod.fetchSignInMethodsForEmail(auth, email);
    } catch {
      return null;
    }
  },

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
    if (method !== 'phone' && authMod.sendEmailVerification) {
      try { await authMod.sendEmailVerification(cred.user); } catch {}
    }
    // Mark accounts that came through the explicit "Create account" flow. A
    // login can then tell a real account from an old auto-created test entry.
    await this.saveProfile(cred.user, {
      method,
      identifier: String(identifier || '').trim(),
      accountKind: 'registered',
      verifiedEmailRequired: method !== 'phone',
      workspaceAt: Date.now(),
    });
    return cred.user;
  },

  async resendVerification() {
    if (!auth?.currentUser || !fb?.authMod?.sendEmailVerification) throw new Error('No pending email session.');
    await fb.authMod.sendEmailVerification(auth.currentUser);
    return true;
  },

  async checkEmailVerified() {
    if (!auth?.currentUser) return false;
    await auth.currentUser.reload();
    return !!auth.currentUser.emailVerified;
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

  // Login is login only. Creating an account is an explicit, separate action
  // so a mistyped email or a wrong password can never silently become a new
  // account (which also made it look like a wrong password had worked).
  async signInOrCreate({ method, identifier, password }) {
    return this.signIn({ method, identifier, password });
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
    await fsMod.setDoc(ref, { ...patch, workspaceAt: Date.now(), updatedAt: Date.now() }, { merge: true });
    return true;
  },

  /**
   * JARVIS STORAGE backup. Kept in its own document so a large vault can
   * never break the main account save (Firestore rejects documents over
   * 1 MB). The caller size-checks the payload.
   */
  async saveFiles(json) {
    if (!db || !auth?.currentUser) return false;
    const { fsMod } = fb;
    const ref = fsMod.doc(db, 'users', auth.currentUser.uid, 'files', 'vault');
    await fsMod.setDoc(ref, { json: String(json || ''), updatedAt: Date.now() });
    return true;
  },

  async loadFiles() {
    if (!db || !auth?.currentUser) return null;
    const { fsMod } = fb;
    const ref = fsMod.doc(db, 'users', auth.currentUser.uid, 'files', 'vault');
    const snap = await fsMod.getDoc(ref);
    return snap.exists() ? (snap.data().json || null) : null;
  }
};
