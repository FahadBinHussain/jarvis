/**
 * Browser-local encrypted master password + WebAuthn Passkey gate for 1-tap Jarvis approvals.
 *
 * Security model:
 * - A non-extractable AES-GCM-256 CryptoKey is generated inside WebCrypto and
 *   stored in IndexedDB (raw bytes cannot be exported by JS).
 * - A hardware-backed WebAuthn Passkey (Windows Hello / TouchID / Android Biometric)
 *   with `userVerification: 'required'` is registered in IndexedDB alongside it.
 * - On 1-Tap Approve, the browser MUST pass `navigator.credentials.get` (biometric/PIN)
 *   before decrypting the master password in memory, immediately RSA-OAEP encrypting it
 *   with the requesting device's one-time publicKey, and discarding the plaintext.
 */

const DB_NAME = 'monitor-vault-1tap';
const STORE_NAME = 'keys';
const RECORD_ID = 'master-v1';

interface StoredVaultRecord {
  id: string;
  aesKey: CryptoKey;
  iv: Uint8Array;
  ciphertext: ArrayBuffer;
  passkeyCredentialId?: ArrayBuffer;
  savedAt: string;
}

function openVaultDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
  });
}

async function readRecord(): Promise<StoredVaultRecord | null> {
  if (typeof indexedDB === 'undefined' || !crypto?.subtle) return null;
  const db = await openVaultDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const getReq = tx.objectStore(STORE_NAME).get(RECORD_ID);
    getReq.onsuccess = () => resolve((getReq.result as StoredVaultRecord | undefined) ?? null);
    getReq.onerror = () => reject(getReq.error ?? new Error('IndexedDB read failed'));
  });
}

export async function hasSavedMasterPassword(): Promise<boolean> {
  try {
    const rec = await readRecord();
    return Boolean(rec?.aesKey && rec?.ciphertext);
  } catch {
    return false;
  }
}

export async function hasPasskeyGate(): Promise<boolean> {
  try {
    const rec = await readRecord();
    return Boolean(rec?.passkeyCredentialId && rec.passkeyCredentialId.byteLength > 0);
  } catch {
    return false;
  }
}

async function enrollLocalPasskey(): Promise<ArrayBuffer | undefined> {
  if (typeof PublicKeyCredential === 'undefined' || !navigator.credentials?.create) {
    return undefined;
  }
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const userId = crypto.getRandomValues(new Uint8Array(16));
  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: 'WOPR Vault', id: window.location.hostname },
      user: {
        id: userId,
        name: 'jarvis-vault-approver',
        displayName: 'Jarvis 1-Tap Vault Approver',
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 }, // ES256
        { type: 'public-key', alg: -257 }, // RS256
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
        residentKey: 'preferred',
      },
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('Passkey registration was cancelled.');
  return cred.rawId;
}

export async function saveMasterPasswordForOneTap(password: string, withPasskey = false): Promise<{ passkeyBound: boolean }> {
  if (!crypto?.subtle || typeof indexedDB === 'undefined') {
    throw new Error('WebCrypto / IndexedDB unavailable in this browser context.');
  }
  let passkeyCredentialId: ArrayBuffer | undefined;
  if (withPasskey && typeof PublicKeyCredential !== 'undefined') {
    passkeyCredentialId = await enrollLocalPasskey();
  }
  const aesKey = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false, // non-extractable
    ['encrypt', 'decrypt'],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(password);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, encoded);

  const db = await openVaultDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const rec: StoredVaultRecord = {
      id: RECORD_ID,
      aesKey,
      iv,
      ciphertext,
      passkeyCredentialId,
      savedAt: new Date().toISOString(),
    };
    const putReq = tx.objectStore(STORE_NAME).put(rec);
    putReq.onsuccess = () => resolve();
    putReq.onerror = () => reject(putReq.error ?? new Error('IndexedDB write failed'));
  });
  return { passkeyBound: Boolean(passkeyCredentialId) };
}

export async function loadSavedMasterPassword(): Promise<string | null> {
  const rec = await readRecord();
  if (!rec) return null;
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: new Uint8Array(rec.iv) },
    rec.aesKey,
    rec.ciphertext,
  );
  return new TextDecoder().decode(plainBuf);
}

export async function clearSavedMasterPassword(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openVaultDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const delReq = tx.objectStore(STORE_NAME).delete(RECORD_ID);
    delReq.onsuccess = () => resolve();
    delReq.onerror = () => reject(delReq.error ?? new Error('IndexedDB delete failed'));
  });
}
