/**
 * Web Crypto API + IndexedDB による API キーの安全な保管
 *
 * 特徴:
 * 1. マスター暗号鍵は extractable: false で生成（ブラウザ外や JS からの生鍵抽出不可）
 * 2. マスター暗号鍵および暗号化された API キーを IndexedDB に保持
 * 3. 同期的な存在判定のため、localStorage にはフラグのみ保持（平文キーは一切残さない）
 */

const DB_NAME = 'SakePairingSecurityDB';
const DB_VERSION = 1;
const STORE_NAME = 'security_store';

const MASTER_KEY_ID = 'master_aes_key';
const ENCRYPTED_KEY_ID = 'encrypted_gemini_api_key';
const LOCAL_STORAGE_FLAG = 'has_gemini_key';
const LEGACY_STORAGE_KEY = 'gemini_api_key';

interface EncryptedPayload {
  ciphertext: ArrayBuffer;
  iv: Uint8Array;
}

/**
 * IndexedDB をオープンする
 */
export function openSecurityDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    // Web Worker または Window のどちらでも self.indexedDB が使用可能
    const idbFactory =
      typeof indexedDB !== 'undefined'
        ? indexedDB
        : typeof self !== 'undefined' && self.indexedDB
          ? self.indexedDB
          : null;

    if (!idbFactory) {
      reject(new Error('IndexedDB is not supported in this environment'));
      return;
    }

    const request = idbFactory.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * マスター暗号鍵を取得（存在しなければ extractable: false で初回生成）
 */
export async function getOrCreateMasterKey(db: IDBDatabase): Promise<CryptoKey> {
  const existingKey = await new Promise<CryptoKey | undefined>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.get(MASTER_KEY_ID);
    req.onsuccess = () => resolve(req.result as CryptoKey | undefined);
    req.onerror = () => reject(req.error);
  });

  if (existingKey) {
    return existingKey;
  }

  // 初回生成: AES-GCM 256bit, extractable: false
  const cryptoObj =
    typeof crypto !== 'undefined'
      ? crypto
      : typeof self !== 'undefined' && self.crypto
        ? self.crypto
        : null;

  if (!cryptoObj?.subtle) {
    throw new Error('Web Crypto API (subtle) is not supported in this environment');
  }

  const newKey = await cryptoObj.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false, // 👈 生バイトの抽出を禁止
    ['encrypt', 'decrypt']
  );

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.put(newKey, MASTER_KEY_ID);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });

  return newKey;
}

/**
 * ユーザーが入力した API キーを暗号化して IndexedDB に保存
 */
export async function storeEncryptedApiKey(rawKey: string): Promise<void> {
  const trimmed = rawKey.trim();
  if (!trimmed) {
    await clearEncryptedApiKey();
    return;
  }

  const db = await openSecurityDB();
  const masterKey = await getOrCreateMasterKey(db);

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(trimmed);

  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    masterKey,
    encoded
  );

  const payload: EncryptedPayload = { ciphertext, iv };

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.put(payload, ENCRYPTED_KEY_ID);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });

  // メインスレッドの localStorage にフラグのみ設定し、平文キーは削除
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LOCAL_STORAGE_FLAG, '1');
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    }
  } catch {
    // localStorage 利用不可環境は無視
  }
}

/**
 * 保存された API キーをクリア
 */
export async function clearEncryptedApiKey(): Promise<void> {
  const db = await openSecurityDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.delete(ENCRYPTED_KEY_ID);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });

  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(LOCAL_STORAGE_FLAG);
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}

/**
 * IndexedDB から暗号化データを読み出し、復号した平文キーを取得
 * （※ 主に Web Worker 内で実行されることを想定）
 */
export async function getDecryptedApiKey(): Promise<string> {
  // 環境変数にあればそれを最優先（開発時など）
  if (typeof process !== 'undefined' && process.env?.GEMINI_API_KEY) {
    return process.env.GEMINI_API_KEY;
  }

  const db = await openSecurityDB();

  const payload = await new Promise<EncryptedPayload | undefined>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.get(ENCRYPTED_KEY_ID);
    req.onsuccess = () => resolve(req.result as EncryptedPayload | undefined);
    req.onerror = () => reject(req.error);
  });

  if (!payload) {
    // 移行措置: もし旧形式の平文キーが localStorage に残っていれば移行して返す
    try {
      if (typeof localStorage !== 'undefined') {
        const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
        if (legacy) {
          await storeEncryptedApiKey(legacy);
          return legacy;
        }
      }
    } catch {
      // ignore
    }
    return '';
  }

  const masterKey = await getOrCreateMasterKey(db);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: payload.iv },
    masterKey,
    payload.ciphertext
  );

  return new TextDecoder().decode(decrypted);
}

/**
 * API キーが保存されているかを判定（同期実行）
 */
export function hasUserApiKey(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    return (
      localStorage.getItem(LOCAL_STORAGE_FLAG) === '1' ||
      Boolean(localStorage.getItem(LEGACY_STORAGE_KEY))
    );
  } catch {
    return false;
  }
}

