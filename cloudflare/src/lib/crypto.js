// Zero-dependency Web Crypto helpers for Cloudflare Workers:
// - SHA-256 hex digest (for session JTI hashing)
// - HMAC-SHA256 JWT sign & verify
// - HMAC-SHA256 rotating kiosk QR tokens with constant-time comparison

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const QR_WINDOW_MS = 120000;

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(input) {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function sha256Hex(input) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(String(input)));
  return bytesToHex(new Uint8Array(digest));
}

async function importHmacKey(secret) {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

export async function hmacSha256Hex(secret, data) {
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(String(data)));
  return bytesToHex(new Uint8Array(sig));
}

export async function signJwt(payload, secret) {
  const header = bytesToBase64Url(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const signingInput = `${header}.${body}`;
  const key = await importHmacKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(signingInput)));
  return `${signingInput}.${bytesToBase64Url(sig)}`;
}

export async function verifyJwt(token, secret) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sigPart] = parts;
  const signingInput = `${header}.${body}`;
  const key = await importHmacKey(secret);
  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      'HMAC',
      key,
      base64UrlToBytes(sigPart),
      encoder.encode(signingInput)
    );
  } catch {
    return null;
  }
  if (!valid) return null;
  try {
    const payload = JSON.parse(decoder.decode(base64UrlToBytes(body)));
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp === 'number' && payload.exp < nowSec) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function qrTokenForWindow(env, windowNumber) {
  const secret = env?.QR_TOKEN_SECRET || env?.JWT_SECRET;
  if (!secret) {
    throw new Error('QR_TOKEN_SECRET or JWT_SECRET must be configured.');
  }
  const hex = await hmacSha256Hex(secret, `SAMRAT_GYM_${windowNumber}`);
  return `SFK_${hex.slice(0, 24)}`;
}

export async function isCurrentQrToken(env, token, nowMs = Date.now()) {
  if (typeof token !== 'string' || !token.startsWith('SFK_')) return false;
  const currentWindow = Math.floor(nowMs / QR_WINDOW_MS);
  const current = await qrTokenForWindow(env, currentWindow);
  const previous = await qrTokenForWindow(env, currentWindow - 1);
  return timingSafeEqualStr(token, current) || timingSafeEqualStr(token, previous);
}

// ---- Member portal magic-link tokens (SFKMP_) ----
// Stateless HMAC tokens: payload is { mid, exp } (member id + expiry epoch
// seconds). Signed with MEMBER_PORTAL_SECRET so links cannot be forged or
// enumerated. Links are valid for a fixed TTL from generation.

export const PORTAL_TOKEN_PREFIX = 'SFKMP_';

export async function portalTokenFor(env, memberId, ttlDays = 30) {
  const secret = env?.MEMBER_PORTAL_SECRET;
  if (!secret) {
    throw new Error('MEMBER_PORTAL_SECRET must be configured.');
  }
  const ttl = Math.round(Number(ttlDays));
  const exp = Math.floor(Date.now() / 1000) + (Number.isFinite(ttl) ? Math.min(365, ttl) : 30) * 86400;
  const payload = bytesToBase64Url(encoder.encode(JSON.stringify({ mid: Number(memberId), exp })));
  const sig = (await hmacSha256Hex(secret, `SFKMP_${payload}`)).slice(0, 40);
  return `SFKMP_${payload}.${sig}`;
}

export async function verifyPortalToken(env, token) {
  const secret = env?.MEMBER_PORTAL_SECRET;
  if (!secret || typeof token !== 'string' || !token.startsWith('SFKMP_')) return null;
  const dot = token.indexOf('.', PORTAL_TOKEN_PREFIX.length);
  if (dot === -1) return null;
  const payload = token.slice(PORTAL_TOKEN_PREFIX.length, dot);
  const sig = token.slice(dot + 1);
  const expected = (await hmacSha256Hex(secret, `SFKMP_${payload}`)).slice(0, 40);
  if (!timingSafeEqualStr(sig, expected)) return null;
  try {
    const data = JSON.parse(decoder.decode(base64UrlToBytes(payload)));
    if (!Number.isInteger(data?.mid) || data.mid <= 0) return null;
    if (typeof data.exp !== 'number' || data.exp < Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch {
    return null;
  }
}
