
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";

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
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
export const db = getFirestore(app);
export const functions = getFunctions(app, "asia-south1");
export const storage = getStorage(app);
