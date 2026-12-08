import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { ensureAppDataDir } from '../config/paths.js';

let keyCache: Buffer | null = null;

/** 读取（或首次生成）<appDataDir>/.secret.key，32 字节 AES-256 密钥，权限 0o600 */
function getSecretKey(): Buffer {
  if (keyCache) return keyCache;
  const dir = ensureAppDataDir();
  const keyPath = path.join(dir, '.secret.key');
  if (fs.existsSync(keyPath)) {
    const existing = fs.readFileSync(keyPath);
    if (existing.length === 32) {
      keyCache = existing;
      return keyCache;
    }
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, key, { mode: 0o600 });
  try {
    fs.chmodSync(keyPath, 0o600);
  } catch {
    // 某些文件系统不支持 chmod，忽略
  }
  keyCache = key;
  return keyCache;
}

/**
 * AES-256-GCM 加密。密文格式：iv(12B) + tag(16B) + ciphertext 拼接后转 Base64。
 */
export function encryptSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getSecretKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString('base64');
}

export function decryptSecret(encoded: string): string {
  const buf = Buffer.from(encoded, 'base64');
  if (buf.length < 12 + 16) {
    throw new Error('Invalid encrypted payload');
  }
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ciphertext = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', getSecretKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/** 仅供测试在切换 DEEPVIEWER_DATA_DIR 后重置密钥缓存 */
export function resetSecretKeyCacheForTest(): void {
  keyCache = null;
}
