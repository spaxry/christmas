/**
 * 私人照片：用密码解密 images/private.enc，并把照片挂到圣诞树上。
 *
 * 密文由 tools/encrypt-photos.mjs 生成。密码只存在于用户输入和本次函数调用中，
 * 不会写进 localStorage，也不会随页面源代码发给别人。
 */
import * as THREE from 'three';
import { CONFIG } from './config.js';
import { addPhotoToScene, photoCount } from './photos.js';

const ENCRYPTED_PATH = CONFIG.preload?.privateBundle || './images/private.enc';
const MIN_ITERATIONS = 100000;
const MAX_ITERATIONS = 1000000;

let unlocked = false;

export function isPrivateUnlocked() {
  return unlocked;
}

/** 把 base64 还原成字节，供 Web Crypto 使用。 */
function base64ToBytes(base64) {
  if (typeof base64 !== 'string') throw new Error('加密相册文件格式不正确');
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** 用密码和盐派生 AES-GCM 密钥；参数必须与加密脚本一致。 */
async function deriveKey(password, saltBase64, iterations) {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: base64ToBytes(saltBase64),
      iterations,
      hash: 'SHA-256',
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
}

/** 把 data URL 变成 Three.js 纹理。 */
function dataUrlToTexture(dataUrl) {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => {
      const texture = new THREE.Texture(image);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.needsUpdate = true;
      resolve(texture);
    };
    image.onerror = () => resolve(null);
    image.src = dataUrl;
  });
}

/**
 * 解锁私人照片。
 * @param {string} password 用户输入的相册密码
 * @returns {Promise<{total:number, loaded:number, skipped:number, already:boolean}>}
 */
export async function unlockPrivatePhotos(password) {
  if (unlocked) {
    return { total: 0, loaded: 0, skipped: 0, already: true };
  }

  if (typeof password !== 'string' || !password.trim()) {
    throw new Error('请先输入相册密码');
  }

  if (!globalThis.crypto?.subtle) {
    throw new Error('当前环境不支持解密，请用 HTTPS 或 localhost 打开页面');
  }

  const response = await fetch(ENCRYPTED_PATH, { cache: 'no-store' });
  if (!response.ok) {
    throw new Error('没有找到加密相册文件（images/private.enc）');
  }

  let envelope;
  try {
    envelope = await response.json();
  } catch {
    throw new Error('加密相册文件格式不正确');
  }

  if (envelope?.version !== 1 || envelope?.kdf?.name !== 'PBKDF2' || envelope?.cipher?.name !== 'AES-GCM') {
    throw new Error('加密相册版本不受支持');
  }

  const iterations = Number(envelope.kdf.iterations);
  if (!Number.isInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new Error('加密相册的迭代次数不合法');
  }

  const key = await deriveKey(password, envelope.kdf.salt, iterations);

  let plaintext;
  try {
    // Web Crypto 约定：AES-GCM 的认证标签已经附在密文末尾，不需要单独传 tag。
    plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64ToBytes(envelope.cipher.iv) },
      key,
      base64ToBytes(envelope.data)
    );
  } catch {
    // AES-GCM 的认证标签不匹配时就会走到这里：密码错了，或者文件被改动过。
    throw new Error('密码错误，或加密相册文件已损坏');
  }

  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    throw new Error('解密后的数据不是有效相册');
  }

  if (payload?.version !== 1 || !Array.isArray(payload.photos)) {
    throw new Error('解密后的数据不是有效相册');
  }

  const room = CONFIG.photos.maxCount - photoCount();
  if (room <= 0) {
    unlocked = true;
    return { total: payload.photos.length, loaded: 0, skipped: payload.photos.length, already: false };
  }

  let loaded = 0;
  for (const item of payload.photos.slice(0, room)) {
    if (typeof item?.dataUrl !== 'string') continue;

    const texture = await dataUrlToTexture(item.dataUrl);
    if (!texture) continue;

    // addPhotoToScene 在达到上限时会自行 dispose，并返回 false。
    if (addPhotoToScene(texture)) loaded += 1;
  }

  unlocked = true;
  return {
    total: payload.photos.length,
    loaded,
    skipped: payload.photos.length - loaded,
    already: false,
  };
}
