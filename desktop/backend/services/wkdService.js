const crypto = require('crypto');
const dns = require('dns');
const https = require('https');
const net = require('net');

// Web Key Directory (draft-koch-openpgp-webkey-service): a domain publishes
// its users' public keys at a well-known HTTPS path, so a sender can encrypt
// to someone before ever receiving mail from them. Autocrypt only learns a
// key from mail that has already arrived.
//
// The lookup fetches a URL built from a recipient's domain, which makes this
// the one place the backend connects to a host that someone else chose. So:
//   - HTTPS only, no redirects, a short timeout, and a small size cap.
//   - Every resolved address is checked inside the socket's own DNS lookup,
//     so a name that resolves to this machine or the private network is
//     refused at connect time — there is no window between checking and
//     connecting for DNS rebinding to use.
//   - Keys are only ever stored for the exact address that was asked about,
//     and never replace a key already on file.
// Lookups run only when the user asks (the composer's "Find keys"); a lookup
// does tell the recipient's domain that someone is about to write to them.

const TIMEOUT_MS = 8000;
const MAX_BYTES = 64 * 1024;
const NEGATIVE_TTL_MS = 60 * 60 * 1000;
const negativeCache = new Map(); // email -> at

// ─── Hashing (z-base-32 of SHA-1 of the lowercased local part) ──────────────

const ZBASE32 = 'ybndrfg8ejkmcpqxot1uwisza345h769';

function zbase32(buffer) {
  let bits = 0, value = 0, out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ZBASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ZBASE32[(value << (5 - bits)) & 31];
  return out;
}

function hashLocalPart(local) {
  // The draft lowercases ASCII only; other characters are hashed as written.
  const mapped = String(local).replace(/[A-Z]/g, c => c.toLowerCase());
  return zbase32(crypto.createHash('sha1').update(mapped, 'utf8').digest());
}

function splitAddress(email) {
  const value = String(email || '').trim();
  const at = value.lastIndexOf('@');
  if (at <= 0 || at === value.length - 1) return null;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1).toLowerCase().replace(/\.$/, '');
  return { local, domain };
}

// ─── Which hosts may be contacted ───────────────────────────────────────────

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const INTERNAL_SUFFIXES = /\.(?:local|localhost|internal|lan|home|corp|intranet|home\.arpa)$/;

/** A domain we are willing to resolve at all. Not an IP literal, not internal. */
function isPublicDomainName(domain) {
  if (!HOSTNAME.test(domain) || net.isIP(domain)) return false;
  return !INTERNAL_SUFFIXES.test(domain);
}

function ipv4ToInt(address) {
  return address.split('.').reduce((n, part) => (n << 8) + Number(part), 0) >>> 0;
}

const BLOCKED_V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([base, bits]) => [ipv4ToInt(base), bits]);

/** Is this resolved address somewhere a lookup must never reach? */
function isBlockedAddress(address) {
  if (net.isIPv4(address)) {
    const value = ipv4ToInt(address);
    return BLOCKED_V4.some(([base, bits]) => ((value ^ base) >>> (32 - bits)) === 0);
  }
  if (net.isIPv6(address)) {
    const a = address.toLowerCase();
    if (a === '::' || a === '::1') return true;
    const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isBlockedAddress(mapped[1]);
    // fc00::/7 unique local, fe80::/10 link local, ff00::/8 multicast, 2001:db8::/32 documentation.
    return /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^ff/.test(a) || /^2001:0?db8:/.test(a) || /^64:ff9b:/.test(a);
  }
  return true;
}

/** dns.lookup, refusing any answer that points inward. Used by the socket itself. */
function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: options.family || 4 }];
    const bad = list.find(entry => isBlockedAddress(entry.address));
    if (bad || !list.length) {
      return callback(Object.assign(new Error(`Refusing to contact ${hostname}: it resolves to a private or local address`), { code: 'WKD_BLOCKED' }));
    }
    if (options.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

// ─── Fetching ───────────────────────────────────────────────────────────────

/** GET a URL over HTTPS with the guards above. Resolves to a Buffer, or null on 404. */
function fetchKeyBytes(url) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      lookup: guardedLookup,
      timeout: TIMEOUT_MS,
      headers: { Accept: 'application/octet-stream', 'User-Agent': 'Hermes-WKD/1' },
    }, (response) => {
      if (response.statusCode === 404) { response.resume(); return resolve(null); }
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error(`Key directory answered ${response.statusCode}`));
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) { request.destroy(new Error('Key directory response is too large')); return; }
        chunks.push(chunk);
      });
      response.on('end', () => resolve(Buffer.concat(chunks)));
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('Key directory did not answer in time')));
    request.on('error', reject);
  });
}

/** The two WKD URLs for an address: advanced (openpgpkey subdomain) first, then direct. */
function wkdUrls(email) {
  const parts = splitAddress(email);
  if (!parts) return [];
  const hash = hashLocalPart(parts.local);
  const l = encodeURIComponent(parts.local);
  return [
    `https://openpgpkey.${parts.domain}/.well-known/openpgpkey/${parts.domain}/hu/${hash}?l=${l}`,
    `https://${parts.domain}/.well-known/openpgpkey/hu/${hash}?l=${l}`,
  ];
}

/**
 * Look up one address. Resolves to the public key's bytes, or null when the
 * domain publishes none. `fetcher` exists for tests.
 */
async function lookupBytes(email, { fetcher = fetchKeyBytes } = {}) {
  const parts = splitAddress(email);
  if (!parts || !isPublicDomainName(parts.domain)) return null;
  let lastError = null;
  for (const url of wkdUrls(email)) {
    try {
      const bytes = await fetcher(url);
      if (bytes && bytes.length) return bytes;
    } catch (err) {
      // The advanced host often does not exist at all; that is not a failure.
      lastError = err;
    }
  }
  if (lastError?.code === 'WKD_BLOCKED') throw lastError;
  return null;
}

function enabled() {
  return !/^(0|off|false|no)$/i.test(String(process.env.HERMES_WKD || ''));
}

/**
 * Find and store public keys for these addresses. Addresses that already
 * have a key are skipped. Returns what was found and what was not.
 */
async function discover(emails, { fetcher } = {}) {
  if (!enabled()) throw new Error('Key directory lookups are turned off on this server (HERMES_WKD)');
  const pgp = require('./pgpService');
  const openpgp = require('openpgp');
  const store = require('../store');
  const wanted = [...new Set((Array.isArray(emails) ? emails : []).map(e => String(e).trim().toLowerCase()).filter(Boolean))].slice(0, 20);
  const found = [];
  const notFound = [];
  const skipped = [];
  for (const email of wanted) {
    if (pgp.publicKeyFor(email)) { skipped.push(email); continue; }
    const recentMiss = negativeCache.get(email);
    if (recentMiss && Date.now() - recentMiss < NEGATIVE_TTL_MS) { notFound.push(email); continue; }
    try {
      const bytes = await lookupBytes(email, { fetcher });
      if (!bytes) { negativeCache.set(email, Date.now()); notFound.push(email); continue; }
      let keys;
      try { keys = await openpgp.readKeys({ binaryKeys: new Uint8Array(bytes) }); }
      catch { keys = await openpgp.readKeys({ armoredKeys: bytes.toString('utf8') }); }
      // Only a key that names this exact address is accepted for it.
      const key = keys.find(k => pgp._internals.emailsOf(k).includes(email));
      if (!key) { negativeCache.set(email, Date.now()); notFound.push(email); continue; }
      const store_ = store.getPgpKeys();
      if (!store_.contacts[email]) {
        store_.contacts[email] = { publicKey: (key.isPrivate() ? key.toPublic() : key).armor(), addedAt: new Date().toISOString(), source: 'wkd' };
        store.savePgpKeys(store_);
      }
      found.push({ email, fingerprint: key.getFingerprint().toUpperCase() });
    } catch (err) {
      notFound.push(email);
      console.warn(`[wkd] Lookup for ${email.split('@')[1]} failed:`, err.message);
    }
  }
  return { found, notFound, skipped };
}

module.exports = {
  discover,
  _internals: { zbase32, hashLocalPart, wkdUrls, isBlockedAddress, isPublicDomainName, guardedLookup, lookupBytes, negativeCache },
};
