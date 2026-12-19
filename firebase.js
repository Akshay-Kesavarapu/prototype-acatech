
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import {
  initializeAppCheck,
  ReCaptchaEnterpriseProvider
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app-check.js";

import {
  getAuth,
  GoogleAuthProvider
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";

import { getFirestore } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { getFunctions } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-functions.js";
import { getStorage } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-storage.js";

const firebaseConfig = {
  apiKey: "AIzaSyDpw2BAZCtxKmEm9TY2vperpiUWed_Fwi8",
  authDomain: "hiretrainers-acatechnologies.firebaseapp.com",
  projectId: "hiretrainers-acatechnologies",
  storageBucket: "hiretrainers-acatechnologies.firebasestorage.app",
  messagingSenderId: "1080639118322",
  appId: "1:1080639118322:web:82da5205df577b5093e96b"
};

export const app = initializeApp(firebaseConfig);

// App Check (owner decision, 19 Dec 2026): proves that calls come from this website, so
// scripts elsewhere cannot use the server functions, database or storage.
// The reCAPTCHA Enterprise SITE key is public and safe in Git (it is not a secret).
// Empty = App Check is off. See docs/DEPLOY-RUNBOOK.md, Fix 14.
const APP_CHECK_SITE_KEY = "";

if (APP_CHECK_SITE_KEY) {
  // Local testing (localhost): the browser console prints a debug token once. Add it in the
  // Firebase console (App Check > Apps > Manage debug tokens). Never put that token in code.
  if (["localhost", "127.0.0.1"].includes(location.hostname)) {
    self.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
  }
  try {
    initializeAppCheck(app, {
      provider: new ReCaptchaEnterpriseProvider(APP_CHECK_SITE_KEY),
      isTokenAutoRefreshEnabled: true
    });
  } catch (error) {
    console.error("App Check could not start:", error);
  }
}
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
export const db = getFirestore(app);
export const functions = getFunctions(app, "asia-south1");
export const storage = getStorage(app);
