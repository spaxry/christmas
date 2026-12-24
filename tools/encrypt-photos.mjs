#!/usr/bin/env node
/**
 * 把 images/ 下的原始照片加密成 images/private.enc。
 *
 * 用法二选一：
 *   TREE_PASSWORD="你的长密码" node tools/encrypt-photos.mjs
 *   node tools/encrypt-photos.mjs "你的长密码"
 *
 * 高级：TREE_IMAGE_DIR / TREE_OUT 可覆盖输入输出路径（主要用于测试）。
 *
 * 注意：密码本身不会写进任何文件。丢了密码就无法恢复照片。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const IMAGE_DIR = process.env.TREE_IMAGE_DIR || path.join(ROOT, 'images');
const OUT_FILE = process.env.TREE_OUT || path.join(IMAGE_DIR, 'private.enc');

const ITERATIONS = 310000; // 与前端 private-photos.js 保持一致
const MAX_PHOTOS = 30;     // 与 CONFIG.photos.maxCount 保持一致

const EXT_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

function fail(message) {
  console.error(`[encrypt] ${message}`);
  process.exit(1);
}

const password = process.env.TREE_PASSWORD || process.argv[2];
if (!password) {
  fail('缺少密码。请设置 TREE_PASSWORD 环境变量，或把密码作为第一个参数传入。\n示例：TREE_PASSWORD="MyLongPassphrase2026!" node tools/encrypt-photos.mjs');
}

if (!fs.existsSync(IMAGE_DIR)) {
  fail(`找不到图片目录：${IMAGE_DIR}`);
}

const candidates = fs
  .readdirSync(IMAGE_DIR)
  .filter((name) => Object.prototype.hasOwnProperty.call(EXT_MIME, path.extname(name).toLowerCase()))
  .sort();

if (!candidates.length) {
  fail(`在 ${IMAGE_DIR} 里没有找到可用照片（支持 jpg/jpeg/png/webp/gif/avif）。`);
}

if (candidates.length > MAX_PHOTOS) {
  console.warn(`[encrypt] 找到 ${candidates.length} 张，超过上限 ${MAX_PHOTOS}，只加密前 ${MAX_PHOTOS} 张。`);
}

const files = candidates.slice(0, MAX_PHOTOS);
const photos = files.map((name) => {
  const buffer = fs.readFileSync(path.join(IMAGE_DIR, name));
  const mime = EXT_MIME[path.extname(name).toLowerCase()];
  return {
    name,
    dataUrl: `data:${mime};base64,${buffer.toString('base64')}`,
  };
});

const rawBytes = photos.reduce((sum, photo) => sum + Buffer.byteLength(photo.dataUrl, 'utf8'), 0);
if (rawBytes > 20 * 1024 * 1024) {
  console.warn('[encrypt] 照片原始体积超过 20MB，页面解锁可能会慢。建议单张压到 500KB 以内。');
}

const salt = crypto.randomBytes(16);
const iv = crypto.randomBytes(12);
const key = crypto.pbkdf2Sync(password, salt, ITERATIONS, 32, 'sha256');

const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
const plaintext = Buffer.from(JSON.stringify({ version: 1, photos }), 'utf8');
const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
const tag = cipher.getAuthTag();

// Web Crypto 的 AES-GCM 约定：认证标签附在密文末尾，解密时不需要单独的 tag 参数。
const sealed = Buffer.concat([ciphertext, tag]);

const envelope = {
  version: 1,
  kdf: {
    name: 'PBKDF2',
    hash: 'SHA-256',
    iterations: ITERATIONS,
    salt: salt.toString('base64'),
  },
  cipher: {
    name: 'AES-GCM',
    iv: iv.toString('base64'),
  },
  data: sealed.toString('base64'),
};

fs.writeFileSync(OUT_FILE, JSON.stringify(envelope), 'utf8');

console.log(`[encrypt] 已加密 ${photos.length} 张照片 → ${OUT_FILE}`);
console.log(`[encrypt] 密文大小：${(fs.statSync(OUT_FILE).size / 1024 / 1024).toFixed(2)} MB`);
console.log('[encrypt] 密码没有写入文件。请单独保存，并只告诉你的朋友。');
console.log('[encrypt] 下一步请确认原始照片不会被提交：git status --short');
