const enc = new TextEncoder();
export const utf8 = (s: string) => enc.encode(s);

export function toB64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
/** Returns null for anything that is not clean base64url. */
export function fromB64url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  try {
    const s = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  } catch {
    return null; // Wrong length for base64: the caller treats it as a bad signature.
  }
}
export async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(text)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const key = (secret: string) =>
  crypto.subtle.importKey('raw', utf8(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

export async function hmac(secret: string, text: string): Promise<string> {
  if (secret.length < 32) throw new Error('Signing secret is missing or too short.');
  return toB64url(new Uint8Array(await crypto.subtle.sign('HMAC', await key(secret), utf8(text))));
}
/** Constant-time check, done by the platform's own verify. */
export async function hmacOk(secret: string, text: string, signature: string): Promise<boolean> {
  if (secret.length < 32) throw new Error('Signing secret is missing or too short.');
  const sig = fromB64url(signature);
  return sig !== null && crypto.subtle.verify('HMAC', await key(secret), sig, utf8(text));
}
