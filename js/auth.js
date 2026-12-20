import { firebaseConfig, hasFirebaseConfig } from './firebase-config.js?v=2026-12-18-13';

let app = null;
let auth = null;
let db = null;
let fb = null;
let recaptchaVerifier = null;
let phoneConfirmation = null;

async function loadFirebase() {
  if (fb) return fb;
  const appMod = await import('https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js');
  const authMod = await import('https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js');
  const fsMod = await import('https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js');
  fb = { appMod, authMod, fsMod };
  return fb;
}

function normPhone(input) {
  let digits = String(input || '').replace(/[^\d]/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('8801') && digits.length === 13) digits = digits.slice(2);
  return digits;
}
function toE164Phone(input) {
  const raw = String(input || '').trim();
  const digits = String(input || '').replace(/[^\d]/g, '');
  if (!digits) return '';
  if (raw.startsWith('+')) return `+${digits}`;
  if (digits.startsWith('00')) return `+${digits.slice(2)}`;
  if (digits.startsWith('01') && digits.length === 11) return `+88${digits}`;
  if (digits.startsWith('8801') && digits.length === 13) return `+${digits}`;
  return `+${digits}`;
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

  async waitForInitialUser(timeoutMs = 8000) {
    if (!auth || !fb?.authMod) return this.currentUser();
    try {
      if (typeof auth.authStateReady === 'function') {
        await Promise.race([
          auth.authStateReady(),
          new Promise((resolve) => setTimeout(resolve, timeoutMs)),
        ]);
        return this.currentUser();
      }
    } catch {}
    return await new Promise((resolve) => {
      let done = false;
      const finish = (u = null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { unsub && unsub(); } catch {}
        resolve(u || this.currentUser() || null);
      };
      const timer = setTimeout(() => finish(this.currentUser()), timeoutMs);
      let unsub = () => {};
      try {
        unsub = fb.authMod.onAuthStateChanged(auth, (u) => finish(u || null), () => finish(this.currentUser()));
      } catch {
        finish(this.currentUser());
      }
    });
  },

  currentUser() { return auth?.currentUser || null; },

  async signUp({ method, identifier, password }) {
    if (!auth) throw new Error('Firebase is not configured.');
    const { authMod } = fb;
    const email = method === 'phone' ? phoneToEmail(identifier) : String(identifier || '').trim().toLowerCase();
    if (!email) throw new Error('Enter a valid Gmail/number.');
    if (!password || password.length < 6) throw new Error('Password must be at least 6 characters.');
    const cred = await authMod.createUserWithEmailAndPassword(auth, email, password);
    // Helper: Firebase calls can retry forever on a flaky network. Nothing
    // after account creation is allowed to hold the "CREATING…" button.
    const bounded = (p, ms) => Promise.race([p, new Promise(resolve => setTimeout(resolve, ms))]);
    // Verification mail is best-effort only.
    if (method !== 'phone' && authMod.sendEmailVerification) {
      try { await bounded(authMod.sendEmailVerification(cred.user), 2500); } catch {}
    }
    // Mark accounts that came through the explicit "Create account" flow. A
    // login can then tell a real account from an old auto-created test entry.
    // The Firebase Auth account already exists at this point.
    try {
      await bounded(this.saveProfile(cred.user, {
        method,
        identifier: String(identifier || '').trim(),
        accountKind: 'registered',
        verifiedEmailRequired: method !== 'phone',
        workspaceAt: Date.now(),
      }), 3000);
    } catch (e) { console.warn('profile save skipped:', e?.code || e); }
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

  clearRecaptcha() {
    try { recaptchaVerifier?.clear(); } catch {}
    recaptchaVerifier = null;
    const host = document.getElementById('authRecaptcha');
    if (host) host.innerHTML = '';
  },

  async sendPhoneOtp(identifier) {
    if (!auth) throw new Error('Firebase is not configured.');
    const { authMod } = fb;
    const e164 = toE164Phone(identifier);
    if (!/^\+\d{10,15}$/.test(e164)) {
      throw Object.assign(new Error('Invalid mobile number.'), { code: 'auth/invalid-phone-number' });
    }
    this.clearRecaptcha();
    const host = document.getElementById('authRecaptcha');
    if (!host) throw new Error('reCAPTCHA container missing.');
    try { authMod.useDeviceLanguage?.(auth) || auth?.useDeviceLanguage?.(); } catch {}
    recaptchaVerifier = new authMod.RecaptchaVerifier(auth, 'authRecaptcha', {
      size: 'invisible'
    });
    try {
      let otpTimer = 0;
      phoneConfirmation = await Promise.race([
        authMod.signInWithPhoneNumber(auth, e164, recaptchaVerifier),
        new Promise((_, reject) => {
          otpTimer = setTimeout(() => {
            reject(Object.assign(
              new Error('Verification timed out. Check your internet connection and try again.'),
              { code: 'auth/network-request-failed' }
            ));
          }, 15000);
        }),
      ]).finally(() => clearTimeout(otpTimer));
      return e164;
    } catch (e) {
      this.clearRecaptcha();
      throw e;
    }
  },

  async confirmPhoneOtp({ otp, identifier, password, isSignUp = false }) {
    if (!auth) throw new Error('Firebase is not configured.');
    if (!phoneConfirmation) throw Object.assign(new Error('OTP session expired.'), { code: 'auth/code-expired' });
    const code = String(otp || '').replace(/\D/g, '');
    if (code.length < 4) throw Object.assign(new Error('Enter the 6-digit OTP code.'), { code: 'auth/invalid-verification-code' });
    const { authMod } = fb;
    const cred = await phoneConfirmation.confirm(code);
    phoneConfirmation = null;
    this.clearRecaptcha();
    if (isSignUp && password && password.length >= 6 && authMod.EmailAuthProvider && authMod.linkWithCredential) {
      const email = phoneToEmail(identifier);
      const hasPwProvider = Array.isArray(cred.user?.providerData)
        && cred.user.providerData.some(p => p?.providerId === 'password');
      if (email && !hasPwProvider) {
        try {
          const emailCred = authMod.EmailAuthProvider.credential(email, password);
          await authMod.linkWithCredential(cred.user, emailCred);
        } catch (linkErr) {
          if (linkErr?.code !== 'auth/provider-already-linked' && linkErr?.code !== 'auth/credential-already-in-use') {
            console.warn('phone password link skipped:', linkErr?.code || linkErr);
          }
        }
      }
    }
    if (isSignUp) {
      try {
        await Promise.race([
          this.saveProfile(cred.user, {
            method: 'phone',
            identifier: String(identifier || '').trim(),
            phoneNumber: cred.user?.phoneNumber || toE164Phone(identifier),
            accountKind: 'registered',
            verifiedPhone: true,
            workspaceAt: Date.now(),
          }),
          new Promise(resolve => setTimeout(resolve, 3000)),
        ]);
      } catch (e) { console.warn('phone profile save skipped:', e?.code || e); }
    }
    return cred.user;
  },

  async signOut() {
    if (!auth) return;
    phoneConfirmation = null;
    this.clearRecaptcha();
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
