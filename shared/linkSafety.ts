/**
 * Deceptive-link checks, shared by the desktop reader and the mobile viewer.
 *
 * A phishing link rarely hides what it is from code; it hides it from people.
 * The visible text says one site and the href goes to another, or the host is
 * spelled with Cyrillic letters that render like Latin ones, or the real host
 * sits after an "@" that makes everything before it look like the destination.
 * These checks look for exactly those tricks, so a warning stays rare enough
 * to be read. They are heuristics, not a verdict on any site.
 *
 * Written without the URL class on purpose: React Native's implementation does
 * not expose `hostname`, and this module has to give identical answers in both
 * apps.
 */

export type LinkRisk = 'text-mismatch' | 'lookalike' | 'ip-address' | 'hidden-host';

export interface LinkAssessment {
  /** The host the link really opens, in readable (Unicode) form; '' if none. */
  host: string;
  /** The host as it travels on the wire (punycode), when that differs. */
  asciiHost: string;
  /** The domain the visible text claims, when the text looks like an address. */
  shownHost: string;
  risks: LinkRisk[];
}

// ─── Punycode (RFC 3492), decode only ───────────────────────────────────────

const BASE = 36, T_MIN = 1, T_MAX = 26, SKEW = 38, DAMP = 700, INITIAL_BIAS = 72, INITIAL_N = 128;

function adapt(delta: number, points: number, first: boolean): number {
  delta = first ? Math.floor(delta / DAMP) : delta >> 1;
  delta += Math.floor(delta / points);
  let k = 0;
  while (delta > ((BASE - T_MIN) * T_MAX) >> 1) {
    delta = Math.floor(delta / (BASE - T_MIN));
    k += BASE;
  }
  return k + Math.floor(((BASE - T_MIN + 1) * delta) / (delta + SKEW));
}

function digitOf(code: number): number {
  if (code >= 48 && code <= 57) return code - 22; // 0-9 → 26-35
  if (code >= 65 && code <= 90) return code - 65; // A-Z
  if (code >= 97 && code <= 122) return code - 97; // a-z
  return BASE;
}

/** Decode one punycode label (without its "xn--" prefix). Throws on garbage. */
export function decodePunycode(input: string): string {
  const output: number[] = [];
  const delimiter = input.lastIndexOf('-');
  const basicLength = delimiter < 0 ? 0 : delimiter;
  for (let j = 0; j < basicLength; j++) {
    const code = input.charCodeAt(j);
    if (code >= 0x80) throw new Error('Invalid punycode');
    output.push(code);
  }
  let n = INITIAL_N, bias = INITIAL_BIAS, i = 0;
  for (let index = basicLength > 0 ? basicLength + 1 : 0; index < input.length;) {
    const oldi = i;
    let w = 1;
    for (let k = BASE; ; k += BASE) {
      if (index >= input.length) throw new Error('Invalid punycode');
      const digit = digitOf(input.charCodeAt(index++));
      if (digit >= BASE) throw new Error('Invalid punycode');
      i += digit * w;
      const t = k <= bias ? T_MIN : k >= bias + T_MAX ? T_MAX : k - bias;
      if (digit < t) break;
      w *= BASE - t;
      if (w > 0x7fffffff) throw new Error('Invalid punycode');
    }
    const length = output.length + 1;
    bias = adapt(i - oldi, length, oldi === 0);
    n += Math.floor(i / length);
    i %= length;
    if (n > 0x10ffff) throw new Error('Invalid punycode');
    output.splice(i++, 0, n);
  }
  return String.fromCodePoint(...output);
}

/** A host with any "xn--" labels shown as the characters they stand for. */
export function hostToUnicode(host: string): string {
  return host.split('.').map(label => {
    if (!/^xn--/i.test(label)) return label;
    try { return decodePunycode(label.slice(4).toLowerCase()); } catch { return label; }
  }).join('.');
}

// ─── Domains ────────────────────────────────────────────────────────────────

// Second-level registries where the registrable name is the third label from
// the right. Not the full Public Suffix List — enough that "bank.co.uk" and
// "evil.co.uk" are not mistaken for the same site.
const TWO_LEVEL_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'net.uk', 'ltd.uk', 'plc.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn',
  'com.hk', 'com.tw', 'com.sg', 'com.my', 'co.kr', 'or.kr',
  'co.nz', 'co.in', 'co.za', 'co.il', 'com.br', 'com.mx', 'com.ar', 'com.tr',
]);

/** The registrable part of a host: "mail.google.com" → "google.com". */
export function baseDomain(host: string): string {
  const labels = host.toLowerCase().replace(/\.$/, '').split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const lastTwo = labels.slice(-2).join('.');
  return labels.slice(TWO_LEVEL_SUFFIXES.has(lastTwo) ? -3 : -2).join('.');
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * An href as a browser reads it. The URL standard strips tabs and newlines
 * from anywhere in the string and C0 controls and spaces from either end, and
 * for http(s) it treats "\" as "/" and skips any run of slashes after the
 * scheme — so "https:evil.example", "https:/evil.example", and
 * "https:\\evil.example" all open evil.example. Requiring "https://" here let
 * exactly those forms through with no warning at all.
 */
export function normalizeHref(href: string): string {
  return String(href || '')
    .replace(/[\t\n\r]/g, '')
    .replace(/^[\u0000- ]+|[\u0000- ]+$/g, '')
}

/** Split an http(s) href into its parts, or null if it is not one. */
function parseHttpUrl(href: string): { host: string; userinfo: string } | null {
  const match = /^https?:[\\/]*([^/?#\\]*)/i.exec(normalizeHref(href));
  if (!match) return null;
  let authority = match[1];
  let userinfo = '';
  const at = authority.lastIndexOf('@');
  if (at >= 0) { userinfo = authority.slice(0, at); authority = authority.slice(at + 1); }
  let host = authority;
  if (host.startsWith('[')) host = host.slice(0, host.indexOf(']') + 1);
  else host = host.replace(/:\d*$/, '');
  try { host = decodeURIComponent(host); } catch { /* keep as written */ }
  return { host: host.toLowerCase().replace(/\.$/, ''), userinfo };
}

// Text that reads as an address: "paypal.com", "www.bank.co.uk/login",
// "https://example.org". Ordinary words ("Click here") never match.
const ADDRESS_TEXT = /^(?:https?:\/\/)?(?:www\.)?((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+[\p{L}]{2,63})(?::\d+)?(?:[/?#][^\s]*)?$/iu;

function shownDomain(text: string): string {
  const value = String(text || '').trim().normalize('NFKC');
  if (!value || value.length > 300 || /\s/.test(value)) return '';
  const match = ADDRESS_TEXT.exec(value);
  return match ? match[1].toLowerCase() : '';
}

const LATIN = /\p{Script=Latin}/u;
const CONFUSABLE_SCRIPTS = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}]/u;
const NON_LATIN_LETTER = /(?![\p{Script=Latin}])\p{L}/u;

/**
 * Is this decoded label built to look like something it is not? Mixing Latin
 * with another script ("pаypal" with a Cyrillic а), or spelling a word wholly
 * in Cyrillic/Greek/Armenian letters, which have Latin twins. A label written
 * wholly in Chinese, Japanese, Arabic, etc. is an ordinary international name.
 */
function isLookalikeLabel(label: string): boolean {
  if (LATIN.test(label) && NON_LATIN_LETTER.test(label)) return true;
  return CONFUSABLE_SCRIPTS.test(label) && !/[^\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{N}-]/u.test(label);
}

/** Assess one link. `text` is what the reader sees for it. */
export function assessLink(href: string, text = ''): LinkAssessment {
  const parsed = parseHttpUrl(String(href || ''));
  if (!parsed) return { host: '', asciiHost: '', shownHost: '', risks: [] };

  const asciiHost = parsed.host;
  const host = hostToUnicode(asciiHost);
  const risks: LinkRisk[] = [];

  // "https://paypal.com@evil.example/" opens evil.example.
  if (parsed.userinfo) risks.push('hidden-host');

  if (IPV4.test(asciiHost) || asciiHost.startsWith('[')) risks.push('ip-address');

  const labels = asciiHost.split('.');
  if (labels.some(l => /^xn--/i.test(l)) && host.split('.').some(isLookalikeLabel)) risks.push('lookalike');

  const shown = shownDomain(text);
  if (shown && !risks.includes('ip-address')) {
    const shownUnicode = hostToUnicode(shown);
    if (baseDomain(shownUnicode) !== baseDomain(host)) risks.push('text-mismatch');
  }

  return { host, asciiHost: asciiHost !== host ? asciiHost : '', shownHost: shown, risks };
}

/** English sentences for each risk; both apps translate them through the shared catalog. */
export const LINK_RISK_MESSAGES: Record<LinkRisk, string> = {
  'text-mismatch': 'The link text shows {shown}, but the link opens {host}.',
  'lookalike': 'The address {host} uses letters from another alphabet that look like ordinary ones ({ascii}).',
  'ip-address': 'The link opens a bare network address instead of a named site.',
  'hidden-host': 'The address hides its real destination, {host}, after an @ sign.',
};

/** Fill a risk message's placeholders from an assessment. */
export function describeRisk(risk: LinkRisk, assessment: LinkAssessment, translate: (s: string, vars?: Record<string, string>) => string = (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => v?.[k] ?? '')): string {
  return translate(LINK_RISK_MESSAGES[risk], {
    host: assessment.host,
    shown: assessment.shownHost,
    ascii: assessment.asciiHost || assessment.host,
  });
}
