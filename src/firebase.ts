import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import { doc, getDocFromServer, getFirestore } from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);

// CRITICAL: Pass firebaseConfig.firestoreDatabaseId explicitly
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo: auth.currentUser?.providerData?.map(provider => ({
        providerId: provider.providerId,
        email: provider.email,
      })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection(): Promise<void> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

if (typeof window !== 'undefined') {
  void testConnection();
}

const ALLOWED_OWNER_EMAIL_SHA256 = '84929926659a9d4150fdd371e8990b6db4f0c0b026c9c214218a375714117207';

async function sha256Hex(value: string): Promise<string> {
  const encoded = new TextEncoder().encode(value);
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  }
  return '';
}

export async function isAuthorizedOwnerUser(user: User | null): Promise<boolean> {
  if (!user || !user.email || !user.emailVerified) return false;
  const hash = await sha256Hex(user.email.trim().toLowerCase());
  return hash === ALLOWED_OWNER_EMAIL_SHA256;
}

export function getDeviceTag(): 'DESKTOP' | 'MOBILE' | 'TABLET' {
  if (typeof navigator === 'undefined') return 'DESKTOP';
  const ua = navigator.userAgent.toLowerCase();
  if (/ipad|tablet|playbook|silk/.test(ua) || (/android/.test(ua) && !/mobile/.test(ua))) {
    return 'TABLET';
  }
  if (/mobi|iphone|ipod|android/.test(ua)) {
    return 'MOBILE';
  }
  return 'DESKTOP';
}

export function getFirebaseAuthSettingsUrl(): string {
  return `https://console.firebase.google.com/project/${firebaseConfig.projectId}/authentication/settings`;
}

export class OwnerAuthError extends Error {
  readonly code: string;
  readonly hostname: string;

  constructor(code: string, message: string, hostname = '') {
    super(message);
    this.code = code;
    this.hostname = hostname;
  }
}

let signInInFlight: Promise<User> | null = null;

function isEmbeddedFrame(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export async function signInOwnerWithGoogle(): Promise<User> {
  if (signInInFlight) return signInInFlight;
  signInInFlight = (async () => {
    try {
      const cred = await signInWithPopup(auth, googleProvider);
      if (!(await isAuthorizedOwnerUser(cred.user))) {
        await signOut(auth);
        throw new OwnerAuthError(
          'auth/owner-mismatch',
          'Access denied: only the authorized project owner Google account can sign in.',
        );
      }
      return cred.user;
    } catch (err) {
      if (err instanceof OwnerAuthError) throw err;
      const code = typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code ?? '')
        : '';
      const hostname = typeof window !== 'undefined' ? window.location.hostname : '';
      if (code === 'auth/unauthorized-domain') {
        throw new OwnerAuthError(
          code,
          `Domain "${hostname || 'this host'}" is not yet authorized in Firebase Authentication. Add "${hostname || 'this host'}" under Authentication -> Settings -> Authorized domains in your Firebase Console, then try signing in again.`,
          hostname,
        );
      }
      if (code === 'auth/popup-blocked') {
        throw new OwnerAuthError(
          code,
          'Sign-in popup was blocked by your browser. Allow popups for this site in Safari/Chrome settings and tap Sign In again.',
          hostname,
        );
      }
      if (code === 'auth/cancelled-popup-request') {
        throw new OwnerAuthError(
          code,
          'Another sign-in popup was already open and got replaced. Close any extra sign-in window, wait a moment, and tap Sign In once.',
          hostname,
        );
      }
      if (code === 'auth/popup-closed-by-user') {
        const hint = isEmbeddedFrame()
          ? 'Google Sign-In popup closed before finishing. Mobile browsers and embedded preview frames often block sign-in popups from communicating back—open the app directly in its own tab and sign in there.'
          : 'Google Sign-In popup closed before finishing. Make sure third-party cookies/popups are allowed for this site, then tap Sign In once and finish selecting your account.';
        throw new OwnerAuthError(code, hint, hostname);
      }
      if (code === 'auth/network-request-failed') {
        throw new OwnerAuthError(code, 'Network error while contacting Google Sign-In. Check your connection and retry.', hostname);
      }
      throw new OwnerAuthError(code || 'auth/unknown', err instanceof Error ? err.message : 'Google Sign-In failed.', hostname);
    } finally {
      signInInFlight = null;
    }
  })();
  return signInInFlight;
}

export async function signOutOwner(): Promise<void> {
  await signOut(auth);
}

export function watchOwnerAuth(callback: (state: { ready: boolean; ownerUser: User | null }) => void): () => void {
  return onAuthStateChanged(auth, user => {
    if (!user) {
      callback({ ready: true, ownerUser: null });
      return;
    }
    void isAuthorizedOwnerUser(user).then(allowed => {
      if (!allowed) {
        void signOut(auth);
        callback({ ready: true, ownerUser: null });
      } else {
        callback({ ready: true, ownerUser: user });
      }
    });
  });
}
