import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GatewaySqliteStore } from './db.ts';

export interface GatewayBackupArtifact {
  schemaVersion: 1;
  createdAt: string;
  sha256: string;
  files: {
    storeJson: string;
    litellmYaml?: string;
    encryptedVaultJson?: string;
  };
}

export interface BackupSummary {
  schemaVersion: 1;
  createdAt: string;
  sha256: string;
  providerCount: number;
  aliasCount: number;
  virtualKeyCount: number;
  hasEncryptedVault: boolean;
}

function computeFilesDigest(files: GatewayBackupArtifact['files']): string {
  const canonical = JSON.stringify({
    storeJson: files.storeJson,
    litellmYaml: files.litellmYaml ?? null,
    encryptedVaultJson: files.encryptedVaultJson ?? null,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * Creates a checksummed, versioned backup of gateway state (hashed keys, routing config,
 * YAML export, and encrypted vault ciphertext if present). Never includes plaintext `.vault.key`
 * or prints any secret values.
 */
export function createGatewayBackup(dataDir: string, outFilePath: string): BackupSummary {
  const resolvedDir = path.resolve(dataDir);
  const dbPath = path.join(resolvedDir, 'gateway.db');
  const storePath = path.join(resolvedDir, 'gateway-store.json');

  let storeJson = '';
  if (fs.existsSync(dbPath)) {
    const db = new GatewaySqliteStore(resolvedDir);
    try {
      const exported = db.exportGatewayStateForBackup();
      if (exported) {
        storeJson = JSON.stringify(exported, null, 2);
      }
    } finally {
      db.close();
    }
  }
  if (!storeJson && fs.existsSync(storePath)) {
    storeJson = fs.readFileSync(storePath, 'utf8');
  }
  if (!storeJson) {
    throw new Error(`Gateway store not found in ${resolvedDir}`);
  }

  const parsedStore = JSON.parse(storeJson) as {
    providers?: unknown[];
    modelGroups?: unknown[];
    virtualKeys?: unknown[];
  };

  const yamlPath = path.join(resolvedDir, 'litellm_config.yaml');
  const vaultPath = path.join(resolvedDir, 'provider-vault.enc.json');

  const files: GatewayBackupArtifact['files'] = {
    storeJson,
    ...(fs.existsSync(yamlPath) ? { litellmYaml: fs.readFileSync(yamlPath, 'utf8') } : {}),
    ...(fs.existsSync(vaultPath)
      ? { encryptedVaultJson: fs.readFileSync(vaultPath, 'utf8') }
      : {}),
  };

  const sha256 = computeFilesDigest(files);
  const createdAt = new Date().toISOString();
  const artifact: GatewayBackupArtifact = {
    schemaVersion: 1,
    createdAt,
    sha256,
    files,
  };

  const outDir = path.dirname(path.resolve(outFilePath));
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  }
  const tmpOut = `${path.resolve(outFilePath)}.tmp`;
  fs.writeFileSync(tmpOut, JSON.stringify(artifact, null, 2), { mode: 0o600 });
  fs.renameSync(tmpOut, path.resolve(outFilePath));

  return {
    schemaVersion: 1,
    createdAt,
    sha256,
    providerCount: Array.isArray(parsedStore.providers) ? parsedStore.providers.length : 0,
    aliasCount: Array.isArray(parsedStore.modelGroups) ? parsedStore.modelGroups.length : 0,
    virtualKeyCount: Array.isArray(parsedStore.virtualKeys) ? parsedStore.virtualKeys.length : 0,
    hasEncryptedVault: Boolean(files.encryptedVaultJson),
  };
}

/**
 * Verifies backup schema version and SHA-256 digest before atomically restoring state
 * into targetDataDir. Rejects corrupted or incompatible backups.
 */
export function restoreGatewayBackup(backupFilePath: string, targetDataDir: string): BackupSummary {
  const resolvedBackup = path.resolve(backupFilePath);
  if (!fs.existsSync(resolvedBackup)) {
    throw new Error(`Backup file not found: ${resolvedBackup}`);
  }

  const parsed = JSON.parse(fs.readFileSync(resolvedBackup, 'utf8')) as Partial<GatewayBackupArtifact>;
  if (parsed.schemaVersion !== 1) {
    throw new Error(`Unsupported backup schemaVersion: ${String(parsed.schemaVersion)}`);
  }
  if (!parsed.files || typeof parsed.files.storeJson !== 'string' || typeof parsed.sha256 !== 'string') {
    throw new Error('Malformed backup artifact: missing files or sha256.');
  }

  const expectedDigest = computeFilesDigest(parsed.files);
  if (expectedDigest !== parsed.sha256) {
    throw new Error('Backup checksum mismatch: artifact is corrupted or tampered.');
  }

  const parsedStore = JSON.parse(parsed.files.storeJson) as {
    providers?: unknown[];
    modelGroups?: unknown[];
    virtualKeys?: unknown[];
  };
  if (!Array.isArray(parsedStore.providers) || !Array.isArray(parsedStore.virtualKeys)) {
    throw new Error('Backup storeJson failed structural validation.');
  }

  const resolvedTarget = path.resolve(targetDataDir);
  if (!fs.existsSync(resolvedTarget)) {
    fs.mkdirSync(resolvedTarget, { recursive: true, mode: 0o700 });
  }

  // Remove any stale SQLite database files so next server boot imports the restored store cleanly
  for (const sqliteFile of ['gateway.db', 'gateway.db-wal', 'gateway.db-shm']) {
    const p = path.join(resolvedTarget, sqliteFile);
    if (fs.existsSync(p)) {
      fs.rmSync(p, { force: true });
    }
  }

  const writeAtomic = (filename: string, content: string) => {
    const dest = path.join(resolvedTarget, filename);
    const tmp = `${dest}.tmp`;
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, dest);
  };

  writeAtomic('gateway-store.json', parsed.files.storeJson);
  if (parsed.files.litellmYaml) {
    writeAtomic('litellm_config.yaml', parsed.files.litellmYaml);
  }
  if (parsed.files.encryptedVaultJson) {
    writeAtomic('provider-vault.enc.json', parsed.files.encryptedVaultJson);
  }

  return {
    schemaVersion: 1,
    createdAt: parsed.createdAt ?? new Date().toISOString(),
    sha256: parsed.sha256,
    providerCount: parsedStore.providers.length,
    aliasCount: Array.isArray(parsedStore.modelGroups) ? parsedStore.modelGroups.length : 0,
    virtualKeyCount: parsedStore.virtualKeys.length,
    hasEncryptedVault: Boolean(parsed.files.encryptedVaultJson),
  };
}
