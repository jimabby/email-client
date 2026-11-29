/// <reference types="jest" />
import { assessLink, decodePunycode, hostToUnicode, baseDomain, describeRisk } from '../../shared/linkSafety';
import { sanitizeEmailHtml } from '../src/emailHtml';

const nodeUrl = jest.requireActual('url') as { domainToUnicode(d: string): string };

test('punycode decoding matches the platform decoder', () => {
  for (const host of ['xn--pypal-4ve.com', 'xn--80ak6aa92e.com', 'xn--fiqs8s.xn--fiqz9s', 'xn--mnchen-3ya.de', 'example.com', 'xn--bcher-kva.example']) {
    expect(hostToUnicode(host)).toBe(nodeUrl.domainToUnicode(host));
  }
  expect(() => decodePunycode('!!!')).toThrow();
});

test('registrable domains', () => {
  expect(baseDomain('mail.google.com')).toBe('google.com');
  expect(baseDomain('login.bank.co.uk')).toBe('bank.co.uk');
  expect(baseDomain('example.org')).toBe('example.org');
});

test('ordinary links raise nothing', () => {
  expect(assessLink('https://www.paypal.com/signin', 'paypal.com').risks).toEqual([]);
  expect(assessLink('https://news.example.org/a?b=c', 'Read more').risks).toEqual([]);
  expect(assessLink('https://xn--fiqs8s.xn--fiqz9s/', '中国.中國').risks).toEqual([]);
  expect(assessLink('https://xn--mnchen-3ya.de/', 'Visit').risks).toEqual([]);
  expect(assessLink('mailto:a@b.example', 'a@b.example').risks).toEqual([]);
  expect(assessLink('https://example.com:8443/x', 'https://example.com/x').risks).toEqual([]);
});

test('text that names another site is flagged', () => {
  const a = assessLink('https://evil.example/login', 'www.paypal.com');
  expect(a.risks).toEqual(['text-mismatch']);
  expect(describeRisk('text-mismatch', a)).toBe('The link text shows paypal.com, but the link opens evil.example.');
  expect(assessLink('https://bank.co.uk.evil.example/', 'https://bank.co.uk/').risks).toContain('text-mismatch');
});

test('look-alike letters, bare addresses, and hidden hosts are flagged', () => {
  const lookalike = assessLink('https://xn--pypal-4ve.com/', 'Sign in');
  expect(lookalike.risks).toEqual(['lookalike']);
  expect(lookalike.host).toBe('pаypal.com');
  expect(lookalike.asciiHost).toBe('xn--pypal-4ve.com');
  // Wholly Cyrillic letters that spell a Latin-looking word.
  expect(assessLink('https://xn--80ak6aa92e.com/').risks).toEqual(['lookalike']);
  expect(assessLink('http://192.168.4.20/update').risks).toEqual(['ip-address']);
  expect(assessLink('http://[2001:db8::1]/').risks).toEqual(['ip-address']);
  const hidden = assessLink('https://www.paypal.com@evil.example/', 'Sign in');
  expect(hidden.risks).toEqual(['hidden-host']);
  expect(hidden.host).toBe('evil.example');
});

test('hrefs written the way only a browser forgives are read the way a browser reads them', () => {
  // Each of these opens evil.example; every one used to raise nothing.
  for (const href of ['https:evil.example/login', 'https:/evil.example/login', 'https:\\\\evil.example/login', ' HTTPS:evil.example/login', 'https://evil.exa\tmple/login', 'ht\ntps://evil.example/']) {
    const verdict = assessLink(href, 'https://paypal.com');
    expect({ href, risks: verdict.risks, host: verdict.host }).toEqual({ href, risks: ['text-mismatch'], host: 'evil.example' });
  }
  expect(assessLink('https:\\\\www.paypal.com@evil.example/', 'Sign in').risks).toEqual(['hidden-host']);
  expect(assessLink('https:192.168.4.20/', 'Update').risks).toEqual(['ip-address']);
});

test('the mobile sanitizer records each link\'s visible text for the press handler', () => {
  const { html } = sanitizeEmailHtml('<p><a href="https://evil.example/" data-link-text="forged">paypal<b>.com</b></a></p>', false);
  expect(html).toContain('data-link-text="paypal.com"');
  expect(html).not.toContain('forged');
});
