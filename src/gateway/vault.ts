import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { VaultSecretMeta } from './types';

interface EncryptedSecretEntry {
  id: string;
  label: string;
  hint: string;
  createdAt: number;
  requestsServed: number;
  lastRateLimitedAt: number | null;
  iv: string;
  authTag: string;
  ciphertext: string;
}

interface VaultDiskSchema {
  version: 1;
  providers: Record<string, EncryptedSecretEntry[]>;
}

export function maskSecretHint(secret: string): string {
  const clean = secret.trim();
  if (clean.length <= 4) return '••••';
  return `••••${clean.slice(-4)}`;
}

export function encryptValue(plaintext: string, keyBuffer: Buffer): {
  iv: string;
  authTag: string;
  ciphertext: string;
} {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuffer, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

export function decryptValue(
  payload: { iv: string; authTag: string; ciphertext: string },
  keyBuffer: Buffer,
): string {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    keyBuffer,
    Buffer.from(payload.iv, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(payload.authTag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertext, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

/**
 * Server-side AES-256-GCM encrypted credential vault supporting multi-key rotation per provider.
 * Plaintext keys never leave the server process and are never written unencrypted to disk.
 */
const VAULT_KDF_SALT = 'literoute-vault-scrypt-v1';

export class ProviderSecretVault {
  private readonly vaultPath: string;
  private readonly masterKey: Buffer;
  private readonly legacySha256Key: Buffer | null;
  private data: VaultDiskSchema;
  private rotationCursors = new Map<string, number>();
  private cachedPlaintexts = new Map<string, Map<string, string>>();
  private dirtyPersistTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;

  constructor(dataDir: string, envVaultKey?: string) {
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    } else {
      try {
        fs.chmodSync(dataDir, 0o700);
      } catch {
        // Ignore on platforms where chmod is unsupported
      }
    }
    this.vaultPath = path.resolve(dataDir, 'provider-vault.enc.json');
    const resolved = this.resolveMasterKey(dataDir, envVaultKey);
    this.masterKey = resolved.primary;
    this.legacySha256Key = resolved.legacy;
    this.data = this.loadFromDisk();
    this.hydratePlaintextCache();
  }

  private resolveMasterKey(
    dataDir: string,
    envVaultKey?: string,
  ): { primary: Buffer; legacy: Buffer | null } {
    if (envVaultKey && envVaultKey.trim().length > 0) {
      const trimmed = envVaultKey.trim();
      const primary = crypto.scryptSync(trimmed, VAULT_KDF_SALT, 32, { N: 16384, r: 8, p: 1 });
      const legacy = crypto.createHash('sha256').update(trimmed).digest();
      return { primary, legacy };
    }
    const keyFile = path.resolve(dataDir, '.vault.key');
    if (fs.existsSync(keyFile)) {
      const hex = fs.readFileSync(keyFile, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        return { primary: Buffer.from(hex, 'hex'), legacy: null };
      }
    }
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(keyFile, generated.toString('hex'), { mode: 0o600 });
    return { primary: generated, legacy: null };
  }

  private decryptEntry(entry: EncryptedSecretEntry): string | null {
    try {
      return decryptValue(entry, this.masterKey);
    } catch {
      if (this.legacySha256Key) {
        try {
          return decryptValue(entry, this.legacySha256Key);
        } catch {
          return null;
        }
      }
      return null;
    }
  }

  private hydratePlaintextCache(): void {
    this.cachedPlaintexts.clear();
    for (const [providerId, entries] of Object.entries(this.data.providers)) {
      const providerMap = new Map<string, string>();
      for (const entry of entries) {
        const plain = this.decryptEntry(entry);
        if (plain) {
          providerMap.set(entry.id, plain);
        }
      }
      if (providerMap.size > 0) {
        this.cachedPlaintexts.set(providerId, providerMap);
      }
    }
  }

  private loadFromDisk(): VaultDiskSchema {
    if (fs.existsSync(this.vaultPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.vaultPath, 'utf8')) as VaultDiskSchema;
        if (parsed && parsed.providers && typeof parsed.providers === 'object') {
          return parsed;
        }
      } catch {
        // Fallback to clean vault if corrupted
      }
    }
    return { version: 1, providers: {} };
  }

  private persistSync(): void {
    this.dirty = false;
    if (this.dirtyPersistTimer) {
      clearTimeout(this.dirtyPersistTimer);
      this.dirtyPersistTimer = null;
    }
    const tmp = `${this.vaultPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.vaultPath);
  }

  private scheduleAsyncPersist(): void {
    this.dirty = true;
    if (this.dirtyPersistTimer) return;
    this.dirtyPersistTimer = setTimeout(() => {
      this.dirtyPersistTimer = null;
      if (!this.dirty) return;
      this.dirty = false;
      const tmp = `${this.vaultPath}.tmp`;
      const payload = JSON.stringify(this.data, null, 2);
      void fs.promises
        .writeFile(tmp, payload, { mode: 0o600 })
        .then(() => fs.promises.rename(tmp, this.vaultPath))
        .catch(() => {
          // Best-effort counter flush
        });
    }, 500);
    if (typeof this.dirtyPersistTimer.unref === 'function') {
      this.dirtyPersistTimer.unref();
    }
  }

  public flush(): void {
    if (this.dirty) {
      this.persistSync();
    }
  }

  /**
   * Read-only cached plaintext secrets for log/error redaction.
   * Does NOT mutate rotation cursors or re-run AES-256-GCM decryption on hot paths.
   */
  public getCachedPlaintextSecrets(): string[] {
    const out: string[] = [];
    for (const providerMap of this.cachedPlaintexts.values()) {
      for (const secret of providerMap.values()) {
        if (secret && secret.length >= 6) {
          out.push(secret);
        }
      }
    }
    return out;
  }

  public listMeta(providerId: string): VaultSecretMeta[] {
    const entries = this.data.providers[providerId] ?? [];
    return entries.map((e) => ({
      id: e.id,
      label: e.label,
      hint: e.hint,
      createdAt: e.createdAt,
      requestsServed: e.requestsServed,
      lastRateLimitedAt: e.lastRateLimitedAt,
    }));
  }

  public addSecret(providerId: string, label: string, plaintextSecret: string): VaultSecretMeta {
    const trimmedSecret = plaintextSecret.trim();
    if (trimmedSecret.length < 4) {
      throw new Error('Secret value must be at least 4 characters.');
    }
    const cleanLabel = label.trim() || `Account Key ${(this.data.providers[providerId]?.length ?? 0) + 1}`;
    const encrypted = encryptValue(trimmedSecret, this.masterKey);
    const entry: EncryptedSecretEntry = {
      id: `sec_${crypto.randomBytes(4).toString('hex')}`,
      label: cleanLabel.slice(0, 48),
      hint: maskSecretHint(trimmedSecret),
      createdAt: Date.now(),
      requestsServed: 0,
      lastRateLimitedAt: null,
      ...encrypted,
    };

    if (!this.data.providers[providerId]) {
      this.data.providers[providerId] = [];
    }
    this.data.providers[providerId].push(entry);
    if (!this.cachedPlaintexts.has(providerId)) {
      this.cachedPlaintexts.set(providerId, new Map());
    }
    this.cachedPlaintexts.get(providerId)!.set(entry.id, trimmedSecret);
    this.persistSync();

    return {
      id: entry.id,
      label: entry.label,
      hint: entry.hint,
      createdAt: entry.createdAt,
      requestsServed: entry.requestsServed,
      lastRateLimitedAt: entry.lastRateLimitedAt,
    };
  }

  public removeSecret(providerId: string, secretId: string): boolean {
    const list = this.data.providers[providerId];
    if (!list) return false;
    const idx = list.findIndex((e) => e.id === secretId);
    if (idx < 0) return false;
    list.splice(idx, 1);
    this.cachedPlaintexts.get(providerId)?.delete(secretId);
    this.persistSync();
    return true;
  }

  /**
   * Returns ordered candidate secrets for multi-key round-robin rotation.
   * Secrets recently hit by 429 (within 60s) are deprioritized automatically.
   */
  public getRotatedSecrets(
    providerId: string,
    now = Date.now(),
  ): Array<{ id: string; label: string; secret: string }> {
    const list = this.data.providers[providerId];
    if (!list || list.length === 0) return [];

    const cursor = (this.rotationCursors.get(providerId) ?? 0) % list.length;
    this.rotationCursors.set(providerId, cursor + 1);

    const rotated = [...list.slice(cursor), ...list.slice(0, cursor)];
    const cooldownCutoff = now - 60_000;
    rotated.sort((a, b) => {
      const aCooling = a.lastRateLimitedAt !== null && a.lastRateLimitedAt > cooldownCutoff ? 1 : 0;
      const bCooling = b.lastRateLimitedAt !== null && b.lastRateLimitedAt > cooldownCutoff ? 1 : 0;
      return aCooling - bCooling;
    });

    const cachedProvider = this.cachedPlaintexts.get(providerId);
    const out: Array<{ id: string; label: string; secret: string }> = [];
    for (const entry of rotated) {
      const secret = cachedProvider?.get(entry.id) ?? this.decryptEntry(entry);
      if (secret) {
        out.push({
          id: entry.id,
          label: entry.label,
          secret,
        });
      }
    }
    return out;
  }

  public markSecretUsed(providerId: string, secretId: string, rateLimited = false): void {
    const list = this.data.providers[providerId];
    if (!list) return;
    const entry = list.find((e) => e.id === secretId);
    if (!entry) return;
    entry.requestsServed += 1;
    if (rateLimited) {
      entry.lastRateLimitedAt = Date.now();
    }
    this.scheduleAsyncPersist();
  }
}
