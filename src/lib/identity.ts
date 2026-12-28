// Browser identity for friends: a WebCrypto keypair generated silently and
// kept only in this browser. No name, email or password. The friend code is
// derived from the public key hash; the server stores only the hashed ID,
// the code and the public key, and verifies a signature on every connect.

export interface Identity {
  userId: string;
  code: string;
  pubKeyB64: string;
  signHello: () => Promise<{ ts: number; sig: string }>;
}

const STORAGE_KEY = 'gapshap:identity';
const B32 = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function b64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function codeFromHash(hash: Uint8Array): string {
  let out = '';
  for (let i = 0; i < 8; i += 1) out += B32[hash[i] % B32.length];
  return `GAP-${out.slice(0, 4)}-${out.slice(4)}`;
}

interface Stored {
  privJwk: JsonWebKey;
  pubRawB64: string;
  userId: string;
  code: string;
}

export async function getIdentity(): Promise<Identity> {
  let stored: Stored | null = null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) stored = JSON.parse(raw) as Stored;
  } catch {
    stored = null;
  }
  if (!stored) {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    );
    const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', pubRaw));
    stored = {
      privJwk: await crypto.subtle.exportKey('jwk', pair.privateKey),
      pubRawB64: b64(pubRaw),
      userId: [...hash].map((b) => b.toString(16).padStart(2, '0')).join(''),
      code: codeFromHash(hash),
    };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
    } catch {
      /* private mode: identity lasts for this session only */
    }
  }
  const priv = await crypto.subtle.importKey(
    'jwk',
    stored.privJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const { userId, code, pubRawB64 } = stored;
  return {
    userId,
    code,
    pubKeyB64: pubRawB64,
    signHello: async () => {
      const ts = Date.now();
      const sig = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        priv,
        new TextEncoder().encode(`${userId}.${ts}`),
      );
      return { ts, sig: b64(new Uint8Array(sig)) };
    },
  };
}
