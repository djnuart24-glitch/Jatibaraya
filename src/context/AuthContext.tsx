import React, { createContext, useContext, useState, useEffect, useRef } from 'react';
import {
  AdminUser,
  AdminSession,
  AdminCredentialData,
  AuthorizedAdminEmail,
  AuthorizedAdminsDoc,
} from '../types';
import { db, auth, googleProvider } from '../lib/firebase';
import { doc, onSnapshot, setDoc, getDoc } from 'firebase/firestore';
import { signInWithPopup, signOut as fbSignOut } from 'firebase/auth';
import { recordAuditLog } from '../services/auditService';

// One-way SHA-256 hashes (salted) so core credentials and core email are never stored in plaintext
const PRIMARY_ADMIN_EMAIL_HASH = '4d406dd8f7cdebb9c4e1723bb17f4b9186a53ca19b6880cdb28c4c10a8ec5b4e';
const RENEWED_PASSWORD_HASH_V2 = '54cc00c87b931f91533441b14aa80831f4aaadbe547ca03ba2e904208b6dbb01';
const CURRENT_CREDENTIAL_RESET_VERSION = 2;

interface AuthContextType {
  isAuthenticated: boolean;
  currentUser: AdminUser | null;
  currentSession: AdminSession | null;
  cloudSyncStatus: 'synced' | 'pending' | 'offline';
  authorizedAdmins: AuthorizedAdminEmail[];
  isPrimaryAdmin: boolean;
  login: (passcode: string) => Promise<{ success: boolean; message?: string }>;
  loginWithGoogle: () => Promise<{ success: boolean; message?: string; user?: AdminUser }>;
  logout: () => void;
  updatePassword: (oldPasscode: string, newPasscode: string) => Promise<{ success: boolean; message: string }>;
  addAuthorizedAdmin: (
    email: string,
    name: string,
    role?: 'admin' | 'superadmin',
    notes?: string
  ) => Promise<{ success: boolean; message: string }>;
  removeAuthorizedAdmin: (email: string) => Promise<{ success: boolean; message: string }>;
  sessionRemainingMinutes: number;
}

const SESSION_STORAGE_KEY = 'jatibaraya_admin_session_v2';
const LEGACY_STORAGE_KEY = 'jatibaraya_admin_token_v1';
const LOCAL_CRED_KEY = 'jatibaraya_cloud_cred_hash';
const FIRESTORE_COLLECTION = 'content';
const FIRESTORE_DOC_CREDENTIALS = 'credentials';
const FIRESTORE_DOC_ADMINS = 'authorized_admins';

// Session lifetime: 24 hours
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

// Web Crypto SHA-256 with Jatibaraya salt
async function sha256(message: string): Promise<string> {
  const msgBuffer = new TextEncoder().encode(message + '_jatibaraya_salt_2026');
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

function generateSessionToken(): string {
  try {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      return `jb_sess_${crypto.randomUUID().replace(/-/g, '')}`;
    }
  } catch {
    // Fallback below
  }
  return `jb_sess_${Date.now()}_${Math.random().toString(36).substring(2, 12)}_${Math.random().toString(36).substring(2, 12)}`;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [currentUser, setCurrentUser] = useState<AdminUser | null>(null);
  const [currentSession, setCurrentSession] = useState<AdminSession | null>(null);
  const [cloudSyncStatus, setCloudSyncStatus] = useState<'synced' | 'pending' | 'offline'>('pending');
  const [cloudCredential, setCloudCredential] = useState<AdminCredentialData | null>(null);
  const [authorizedAdmins, setAuthorizedAdmins] = useState<AuthorizedAdminEmail[]>([]);
  const [isPrimaryAdmin, setIsPrimaryAdmin] = useState<boolean>(false);
  const [sessionRemainingMinutes, setSessionRemainingMinutes] = useState<number>(1440);

  const isInitialCredentialLoadRef = useRef(true);

  // Derive isPrimaryAdmin securely whenever currentUser changes
  useEffect(() => {
    let active = true;
    const resolvePrimaryStatus = async () => {
      if (!currentUser) {
        if (active) setIsPrimaryAdmin(false);
        return;
      }
      if (currentUser.loginMethod === 'password') {
        if (active) setIsPrimaryAdmin(true);
        return;
      }
      if (currentUser.email) {
        const emailHash = await sha256(currentUser.email.toLowerCase().trim());
        if (active) setIsPrimaryAdmin(emailHash === PRIMARY_ADMIN_EMAIL_HASH);
        return;
      }
      if (active) setIsPrimaryAdmin(false);
    };
    resolvePrimaryStatus();
    return () => {
      active = false;
    };
  }, [currentUser]);

  // 1. Listen to real-time credential updates from Firestore
  useEffect(() => {
    let unsubscribeCred: (() => void) | null = null;

    try {
      const credDocRef = doc(db, FIRESTORE_COLLECTION, FIRESTORE_DOC_CREDENTIALS);
      unsubscribeCred = onSnapshot(
        credDocRef,
        (snapshot) => {
          if (snapshot.exists()) {
            const data = snapshot.data() as AdminCredentialData;
            setCloudCredential(data);
            try {
              localStorage.setItem(LOCAL_CRED_KEY, JSON.stringify(data));
            } catch {
              // Ignore
            }
            setCloudSyncStatus('synced');
          } else {
            const initCred: AdminCredentialData = {
              passwordHash: RENEWED_PASSWORD_HASH_V2,
              updatedAt: new Date().toISOString(),
              updatedBy: 'Sistem Inisialisasi Jatibaraya',
              version: Date.now(),
              resetVersion: CURRENT_CREDENTIAL_RESET_VERSION,
            };
            setDoc(credDocRef, initCred, { merge: true }).catch(() => {});
            setCloudCredential(initCred);
            try {
              localStorage.setItem(LOCAL_CRED_KEY, JSON.stringify(initCred));
            } catch {
              // Ignore
            }
            setCloudSyncStatus('synced');
          }
          isInitialCredentialLoadRef.current = false;
        },
        (error) => {
          console.warn('Firestore credentials snapshot error (offline fallback):', error);
          setCloudSyncStatus('offline');
          try {
            const cached = localStorage.getItem(LOCAL_CRED_KEY);
            if (cached) {
              setCloudCredential(JSON.parse(cached));
            }
          } catch {
            // Ignore
          }
          isInitialCredentialLoadRef.current = false;
        }
      );
    } catch (err) {
      console.warn('Gagal koneksi Firestore untuk kredensial:', err);
      setCloudSyncStatus('offline');
      isInitialCredentialLoadRef.current = false;
    }

    return () => {
      if (unsubscribeCred) unsubscribeCred();
    };
  }, []);

  // 1b. Listen to authorized admin list ONLY when authenticated as admin
  useEffect(() => {
    if (!isAuthenticated) {
      setAuthorizedAdmins([]);
      return;
    }

    let unsubscribeAdmins: (() => void) | null = null;
    try {
      const adminsDocRef = doc(db, FIRESTORE_COLLECTION, FIRESTORE_DOC_ADMINS);
      unsubscribeAdmins = onSnapshot(
        adminsDocRef,
        (snapshot) => {
          if (snapshot.exists()) {
            const data = snapshot.data() as AuthorizedAdminsDoc;
            setAuthorizedAdmins(data.admins || []);
          } else {
            const initAdminsDoc: AuthorizedAdminsDoc = {
              primaryAdmin: 'Admin Utama',
              admins: [],
              updatedAt: new Date().toISOString(),
            };
            setDoc(adminsDocRef, initAdminsDoc, { merge: true }).catch(() => {});
            setAuthorizedAdmins([]);
          }
        },
        (error) => {
          console.warn('Firestore authorized_admins snapshot error:', error);
        }
      );
    } catch (err) {
      console.warn('Gagal koneksi Firestore untuk daftar admin:', err);
    }

    return () => {
      if (unsubscribeAdmins) unsubscribeAdmins();
    };
  }, [isAuthenticated]);

  // 2. Validate Session Token on boot & periodically
  useEffect(() => {
    const validateExistingSession = () => {
      let sessionStr = localStorage.getItem(SESSION_STORAGE_KEY);

      if (!sessionStr) {
        const legacyToken = sessionStorage.getItem(LEGACY_STORAGE_KEY);
        if (legacyToken) {
          try {
            const legacyUser = JSON.parse(legacyToken);
            if (legacyUser && legacyUser.id) {
              const upgradedSession: AdminSession = {
                token: generateSessionToken(),
                user: legacyUser,
                createdAt: Date.now(),
                expiresAt: Date.now() + SESSION_TTL_MS,
                lastActive: Date.now(),
              };
              sessionStr = JSON.stringify(upgradedSession);
              localStorage.setItem(SESSION_STORAGE_KEY, sessionStr);
              sessionStorage.removeItem(LEGACY_STORAGE_KEY);
            }
          } catch {
            sessionStorage.removeItem(LEGACY_STORAGE_KEY);
          }
        }
      }

      if (sessionStr) {
        try {
          const session: AdminSession = JSON.parse(sessionStr);
          const now = Date.now();

          if (!session.expiresAt || now > session.expiresAt) {
            console.info('Sesi login admin telah kedaluwarsa.');
            localStorage.removeItem(SESSION_STORAGE_KEY);
            sessionStorage.removeItem(LEGACY_STORAGE_KEY);
            setIsAuthenticated(false);
            setCurrentUser(null);
            setCurrentSession(null);
            setSessionRemainingMinutes(0);
            return;
          }

          const remainingMinutes = Math.max(1, Math.round((session.expiresAt - now) / (60 * 1000)));
          setSessionRemainingMinutes(remainingMinutes);

          if (now - session.lastActive > 5 * 60 * 1000) {
            session.lastActive = now;
            session.expiresAt = now + SESSION_TTL_MS;
            localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
          }

          setIsAuthenticated(true);
          setCurrentUser(session.user);
          setCurrentSession(session);
        } catch {
          localStorage.removeItem(SESSION_STORAGE_KEY);
          setIsAuthenticated(false);
          setCurrentUser(null);
          setCurrentSession(null);
        }
      }
    };

    validateExistingSession();
    const interval = setInterval(validateExistingSession, 60 * 1000);
    return () => clearInterval(interval);
  }, []);

  // Helper to resolve latest cached credential object
  const resolveStoredCredential = (activeCred?: AdminCredentialData | null): AdminCredentialData | null => {
    if (activeCred && activeCred.passwordHash) return activeCred;
    if (cloudCredential && cloudCredential.passwordHash) return cloudCredential;
    try {
      const cached = localStorage.getItem(LOCAL_CRED_KEY);
      if (cached) {
        const parsed = JSON.parse(cached) as AdminCredentialData;
        if (parsed.passwordHash) return parsed;
      }
    } catch {
      // Ignore
    }
    return null;
  };

  // Helper to verify a passcode against stored cloud hash (with one-time v2 migration)
  const verifyPasscode = async (passcode: string, activeCred?: AdminCredentialData | null): Promise<boolean> => {
    const cleanPass = passcode.trim();
    if (!cleanPass) return false;

    const inputHash = await sha256(cleanPass);
    const storedCred = resolveStoredCredential(activeCred);

    // If credential has already been initialized/updated under v2, ONLY the stored Firestore hash is valid
    if (storedCred && storedCred.resetVersion && storedCred.resetVersion >= CURRENT_CREDENTIAL_RESET_VERSION) {
      return inputHash === storedCred.passwordHash;
    }

    // Initial setup or migrating from pre-v2 forgotten password: accept renewed hash
    return inputHash === RENEWED_PASSWORD_HASH_V2;
  };

  // Login using Passcode
  const login = async (passcode: string): Promise<{ success: boolean; message?: string }> => {
    if (!passcode || passcode.trim().length === 0) {
      return { success: false, message: 'Kata sandi tidak boleh kosong.' };
    }

    let activeCred: AdminCredentialData | null = null;
    try {
      const docRef = doc(db, FIRESTORE_COLLECTION, FIRESTORE_DOC_CREDENTIALS);
      const snap = await getDoc(docRef);
      if (snap.exists()) {
        activeCred = snap.data() as AdminCredentialData;
        setCloudCredential(activeCred);
        try {
          localStorage.setItem(LOCAL_CRED_KEY, JSON.stringify(activeCred));
        } catch {
          // Ignore
        }
      }
    } catch (e) {
      console.warn('Gagal membaca kredensial cloud secara langsung:', e);
    }

    activeCred = resolveStoredCredential(activeCred);
    const isValid = await verifyPasscode(passcode, activeCred);

    if (isValid) {
      const now = Date.now();
      const user: AdminUser = {
        id: 'admin-jatibaraya',
        username: 'admin',
        name: 'Pengurus Jatibaraya',
        role: 'superadmin',
        lastLogin: new Date().toISOString(),
        loginMethod: 'password',
      };

      const sessionToken = generateSessionToken();
      const session: AdminSession = {
        token: sessionToken,
        user,
        createdAt: now,
        expiresAt: now + SESSION_TTL_MS,
        lastActive: now,
        credentialVersion: activeCred?.version || cloudCredential?.version || now,
      };

      localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
      sessionStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(user));

      setIsAuthenticated(true);
      setCurrentUser(user);
      setCurrentSession(session);
      setSessionRemainingMinutes(1440);

      // Migrate credential doc to v2 if not yet migrated
      if (!activeCred || !activeCred.resetVersion || activeCred.resetVersion < CURRENT_CREDENTIAL_RESET_VERSION) {
        try {
          const inputHash = await sha256(passcode.trim());
          const newCred: AdminCredentialData = {
            passwordHash: inputHash,
            updatedAt: new Date().toISOString(),
            updatedBy: user.name,
            version: now,
            resetVersion: CURRENT_CREDENTIAL_RESET_VERSION,
          };
          const docRef = doc(db, FIRESTORE_COLLECTION, FIRESTORE_DOC_CREDENTIALS);
          await setDoc(docRef, newCred, { merge: true });
          setCloudCredential(newCred);
          localStorage.setItem(LOCAL_CRED_KEY, JSON.stringify(newCred));
        } catch (err) {
          console.warn('Gagal sinkronisasi kredensial ke Firestore:', err);
        }
      }

      recordAuditLog(
        'LOGIN',
        'auth',
        'Admin berhasil masuk ke Portal Admin menggunakan kata sandi',
        `Sesi dibuat dengan token ID: ${sessionToken.substring(0, 16)}...`,
        user
      ).catch(() => {});

      return { success: true };
    }

    return {
      success: false,
      message: 'Kata sandi tidak sesuai. Silakan periksa kembali kata sandi Anda.',
    };
  };

  // Login using Google (Gmail) - Strictly validates primary admin hash and whitelisted admins
  const loginWithGoogle = async (): Promise<{ success: boolean; message?: string; user?: AdminUser }> => {
    try {
      const result = await signInWithPopup(auth, googleProvider);
      const gUser = result.user;
      const email = (gUser.email || '').toLowerCase().trim();

      if (!email) {
        await fbSignOut(auth).catch(() => {});
        return { success: false, message: 'Gagal memperoleh alamat email dari akun Google Anda.' };
      }

      // 1. Check if email hash matches the designated primary admin
      const emailHash = await sha256(email);
      const isPrimary = emailHash === PRIMARY_ADMIN_EMAIL_HASH;

      // 2. Fetch latest whitelist from Firestore
      let currentApprovedList = authorizedAdmins;
      try {
        const docRef = doc(db, FIRESTORE_COLLECTION, FIRESTORE_DOC_ADMINS);
        const snap = await getDoc(docRef);
        if (snap.exists()) {
          const data = snap.data() as AuthorizedAdminsDoc;
          if (data && Array.isArray(data.admins)) {
            currentApprovedList = data.admins;
            setAuthorizedAdmins(data.admins);
          }
        }
      } catch (e) {
        console.warn('Gagal membaca dokumen authorized_admins:', e);
      }

      // 3. Check if email is in the approved list
      const approvedEntry = currentApprovedList.find(
        (item) => item.email.toLowerCase().trim() === email && item.status === 'active'
      );

      // If NOT primary admin and NOT in approved whitelist -> STRICT ACCESS DENIAL (no core email leaked)
      if (!isPrimary && !approvedEntry) {
        await fbSignOut(auth).catch(() => {});
        return {
          success: false,
          message: `Akses ditolak. Akun Google (${email}) belum terdaftar sebagai pengelola resmi. Silakan hubungi pengurus inti untuk pengajuan akses.`,
        };
      }

      // Approved! Construct AdminUser
      const now = Date.now();
      const adminRole: 'superadmin' | 'admin' = isPrimary || approvedEntry?.role === 'superadmin' ? 'superadmin' : 'admin';
      const adminName =
        gUser.displayName ||
        approvedEntry?.name ||
        (isPrimary ? 'Admin Utama Jatibaraya' : 'Pengurus Jatibaraya');

      const adminUser: AdminUser = {
        id: `g_${gUser.uid}`,
        username: email.split('@')[0],
        name: adminName,
        email: email,
        photoURL: gUser.photoURL || undefined,
        role: adminRole,
        lastLogin: new Date().toISOString(),
        loginMethod: 'google',
      };

      const sessionToken = generateSessionToken();
      const session: AdminSession = {
        token: sessionToken,
        user: adminUser,
        createdAt: now,
        expiresAt: now + SESSION_TTL_MS,
        lastActive: now,
      };

      localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
      sessionStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(adminUser));

      setIsAuthenticated(true);
      setCurrentUser(adminUser);
      setCurrentSession(session);
      setSessionRemainingMinutes(1440);

      recordAuditLog(
        'LOGIN_GOOGLE',
        'auth',
        `Admin masuk dengan Akun Google (${adminRole})`,
        `Verifikasi akun terotorisasi sukses.`,
        adminUser
      ).catch(() => {});

      return { success: true, user: adminUser };
    } catch (err: any) {
      if (err?.code === 'auth/popup-closed-by-user') {
        return { success: false, message: 'Jendela login Google ditutup sebelum proses selesai.' };
      }
      return {
        success: false,
        message: 'Gagal masuk dengan Google: ' + (err?.message || 'Koneksi terganggu. Silakan coba lagi.'),
      };
    }
  };

  const logout = () => {
    if (currentUser) {
      recordAuditLog(
        'LOGOUT',
        'auth',
        `Admin keluar dari sesi: ${currentUser.name}`,
        'Sesi token berhasil dinonaktifkan',
        currentUser
      ).catch(() => {});
    }

    fbSignOut(auth).catch(() => {});
    localStorage.removeItem(SESSION_STORAGE_KEY);
    sessionStorage.removeItem(LEGACY_STORAGE_KEY);
    setIsAuthenticated(false);
    setCurrentUser(null);
    setCurrentSession(null);
    setSessionRemainingMinutes(0);
  };

  const updatePassword = async (
    oldPasscode: string,
    newPasscode: string
  ): Promise<{ success: boolean; message: string }> => {
    let currentCred: AdminCredentialData | null = null;
    try {
      const docRef = doc(db, FIRESTORE_COLLECTION, FIRESTORE_DOC_CREDENTIALS);
      const snap = await getDoc(docRef);
      if (snap.exists()) {
        currentCred = snap.data() as AdminCredentialData;
        setCloudCredential(currentCred);
      }
    } catch (e) {
      console.warn('Gagal membaca kredensial saat update password:', e);
    }
    currentCred = resolveStoredCredential(currentCred);

    const isOldValid = await verifyPasscode(oldPasscode, currentCred);
    if (!isOldValid) {
      return { success: false, message: 'Kata sandi saat ini tidak sesuai.' };
    }

    if (newPasscode.trim().length < 6) {
      return { success: false, message: 'Kata sandi baru minimal 6 karakter.' };
    }

    try {
      const newHash = await sha256(newPasscode.trim());
      const newVersion = Date.now();
      const updatedCred: AdminCredentialData = {
        passwordHash: newHash,
        updatedAt: new Date().toISOString(),
        updatedBy: currentUser?.name || 'Pengurus Jatibaraya',
        version: newVersion,
        resetVersion: CURRENT_CREDENTIAL_RESET_VERSION,
      };

      const docRef = doc(db, FIRESTORE_COLLECTION, FIRESTORE_DOC_CREDENTIALS);
      await setDoc(docRef, updatedCred, { merge: true });

      setCloudCredential(updatedCred);
      try {
        localStorage.setItem(LOCAL_CRED_KEY, JSON.stringify(updatedCred));
      } catch {
        // Ignore
      }

      if (currentSession) {
        const updatedSession = { ...currentSession, credentialVersion: newVersion };
        setCurrentSession(updatedSession);
        try {
          localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(updatedSession));
        } catch {
          // Ignore
        }
      }

      recordAuditLog(
        'UPDATE_PASSWORD',
        'auth',
        'Kata sandi portal pengurus berhasil diperbarui',
        'Kredensial baru telah disinkronkan secara real-time ke cloud database.',
        currentUser || undefined
      ).catch(() => {});

      return {
        success: true,
        message: 'Kata sandi berhasil diperbarui dan disinkronkan ke seluruh perangkat!',
      };
    } catch (err: any) {
      console.error('Gagal memperbarui kata sandi ke cloud:', err);
      return {
        success: false,
        message: 'Gagal memperbarui kata sandi: ' + (err?.message || 'Koneksi terganggu'),
      };
    }
  };

  // Add Authorized Admin Gmail (Strictly restricted to Primary Admin)
  const addAuthorizedAdmin = async (
    email: string,
    name: string,
    role: 'admin' | 'superadmin' = 'admin',
    notes: string = ''
  ): Promise<{ success: boolean; message: string }> => {
    if (!isPrimaryAdmin) {
      return { success: false, message: 'Hanya Admin Utama yang berwenang mengajukan akun admin baru.' };
    }

    const cleanEmail = email.toLowerCase().trim();

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(cleanEmail)) {
      return { success: false, message: 'Format alamat email tidak valid.' };
    }

    const emailHash = await sha256(cleanEmail);
    if (emailHash === PRIMARY_ADMIN_EMAIL_HASH) {
      return { success: false, message: 'Akun Admin Utama sudah memiliki akses permanen.' };
    }

    if (authorizedAdmins.some((a) => a.email.toLowerCase().trim() === cleanEmail)) {
      return { success: false, message: `Email ${cleanEmail} sudah ada dalam daftar admin terdaftar.` };
    }

    const newAdminItem: AuthorizedAdminEmail = {
      id: `adm_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      email: cleanEmail,
      name: name.trim() || 'Pengurus Jatibaraya',
      role,
      addedBy: 'Admin Utama',
      addedAt: new Date().toISOString(),
      status: 'active',
      notes: notes.trim() || undefined,
    };

    const updatedList = [newAdminItem, ...authorizedAdmins];

    try {
      const docRef = doc(db, FIRESTORE_COLLECTION, FIRESTORE_DOC_ADMINS);
      await setDoc(
        docRef,
        {
          primaryAdmin: 'Admin Utama',
          admins: updatedList,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );

      setAuthorizedAdmins(updatedList);

      recordAuditLog(
        'ADD_ADMIN',
        'auth',
        `Admin baru diajukan dan didaftarkan: ${cleanEmail}`,
        `Nama: ${newAdminItem.name}, Peran: ${role}`,
        currentUser || undefined
      ).catch(() => {});

      return {
        success: true,
        message: `Akun Google (${cleanEmail}) berhasil didaftarkan sebagai admin resmi!`,
      };
    } catch (err: any) {
      console.error('Gagal menambahkan admin ke Firestore:', err);
      return {
        success: false,
        message: 'Gagal menyimpan ke cloud database: ' + (err?.message || 'Koneksi terganggu'),
      };
    }
  };

  // Remove / Revoke Admin Gmail (Strictly restricted to Primary Admin)
  const removeAuthorizedAdmin = async (email: string): Promise<{ success: boolean; message: string }> => {
    if (!isPrimaryAdmin) {
      return { success: false, message: 'Hanya Admin Utama yang berwenang mencabut izin admin.' };
    }

    const cleanEmail = email.toLowerCase().trim();
    const emailHash = await sha256(cleanEmail);
    if (emailHash === PRIMARY_ADMIN_EMAIL_HASH) {
      return { success: false, message: 'Admin Utama tidak dapat dihapus.' };
    }

    const updatedList = authorizedAdmins.filter((a) => a.email.toLowerCase().trim() !== cleanEmail);

    try {
      const docRef = doc(db, FIRESTORE_COLLECTION, FIRESTORE_DOC_ADMINS);
      await setDoc(
        docRef,
        {
          primaryAdmin: 'Admin Utama',
          admins: updatedList,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );

      setAuthorizedAdmins(updatedList);

      recordAuditLog(
        'REMOVE_ADMIN',
        'auth',
        `Izin akses admin dicabut untuk: ${cleanEmail}`,
        'Dicabut oleh Admin Utama',
        currentUser || undefined
      ).catch(() => {});

      return {
        success: true,
        message: `Izin akses admin untuk ${cleanEmail} berhasil dicabut.`,
      };
    } catch (err: any) {
      console.error('Gagal menghapus admin dari Firestore:', err);
      return {
        success: false,
        message: 'Gagal mencabut izin admin: ' + (err?.message || 'Koneksi terganggu'),
      };
    }
  };

  return (
    <AuthContext.Provider
      value={{
        isAuthenticated,
        currentUser,
        currentSession,
        cloudSyncStatus,
        authorizedAdmins,
        isPrimaryAdmin,
        login,
        loginWithGoogle,
        logout,
        updatePassword,
        addAuthorizedAdmin,
        removeAuthorizedAdmin,
        sessionRemainingMinutes,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within AuthProvider');
  }
  return context;
};
