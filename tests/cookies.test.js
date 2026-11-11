import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { modeSkip } from './helpers.js';

const OC_HOME = mkdtempSync(join(tmpdir(), 'oc-cookie-test-'));
process.env.OC_HOME = OC_HOME;
const MODE_SKIP = modeSkip(OC_HOME);

const {
  jarFromCookieHeader,
  parseExpires,
  cookieHeaderFor,
  parseSetCookie,
  storeFromResponse,
  saveCookieJar,
  loadCookieJar,
  clearCookieJar,
  purgeExpiredJars,
  isSessionExpired,
  cookieJarPath,
  normalizeDomain,
  withheldForScheme,
  MAX_COOKIES,
  MAX_COOKIE_BYTES,
  JAR_EXPIRED,
  _resetPurgeGuard,
} = await import('../src/cookies.js');

test('parseExpires accepts common durations', () => {
  assert.equal(parseExpires('1h'), 3_600_000);
  assert.equal(parseExpires('30m'), 1_800_000);
  assert.equal(parseExpires('2d'), 172_800_000);
});

test('jarFromCookieHeader parses a Cookie header for a domain', () => {
  const jar = jarFromCookieHeader('session=abc; auth=xyz', 'Example.COM');
  assert.equal(jar.cookies.length, 2);
  assert.equal(jar.cookies[0].name, 'session');
  assert.equal(jar.cookies[0].value, 'abc');
  assert.equal(jar.cookies[0].domain, 'example.com');
  assert.ok(Date.parse(jar.expiresAt) > Date.now());
});

test('a seeded cookie is https-only by default and travels over http only on request', () => {
  const secure = jarFromCookieHeader('session=abc', 'example.com');
  assert.equal(secure.cookies[0].secure, true);
  // The credential came out of an https browser session, so plain http never
  // sees it unless the user says the site is http-only.
  assert.equal(cookieHeaderFor(secure, 'http://example.com/'), undefined);
  assert.equal(cookieHeaderFor(secure, 'https://example.com/'), 'session=abc');
  assert.ok(withheldForScheme(secure, 'http://example.com/'));
  assert.ok(!withheldForScheme(secure, 'https://example.com/'));

  const opted = jarFromCookieHeader('session=abc', 'example.com', { allowHttp: true });
  assert.equal(opted.cookies[0].secure, undefined);
  assert.equal(cookieHeaderFor(opted, 'http://example.com/'), 'session=abc');
  assert.ok(!withheldForScheme(opted, 'http://example.com/'));
});

test('a cookie learned over https is pinned secure even without the attribute', () => {
  const jar = { expiresAt: new Date(Date.now() + 3_600_000).toISOString(), cookies: [] };
  const next = storeFromResponse(jar, 'https://example.com/', ['sid=x; Path=/']);
  assert.equal(next.cookies[0].secure, true);
  // Which is what keeps it off the wire when a later hop drops to http.
  assert.equal(cookieHeaderFor(next, 'http://example.com/'), undefined);

  // A cookie a site set over http was never secret to begin with; it is left alone.
  const plain = storeFromResponse(jar, 'http://example.com/', ['sid=x; Path=/']);
  assert.equal(plain.cookies[0].secure, undefined);
});

test('normalizeDomain refuses a bare TLD but keeps IPs and localhost', () => {
  assert.equal(normalizeDomain('.Example.COM.'), 'example.com');
  assert.equal(normalizeDomain('1.1.1.1'), '1.1.1.1');
  assert.equal(normalizeDomain('localhost'), 'localhost');
  // A suffix match on a bare TLD would hand the cookie to every host under it.
  for (const bad of ['com', 'co', 'localdomain']) {
    assert.throws(() => normalizeDomain(bad), /bare name/, `expected '${bad}' to be refused`);
  }
  for (const bad of ['', '.', '/', 'example.com:8443', 'http://example.com', 'example.com/x', 'ex ample.com', '-x.com']) {
    assert.throws(() => normalizeDomain(bad), /must be a hostname/, `expected '${bad}' to be refused`);
  }
});

test('a jar seeded with a bare TLD never reaches every host under it', () => {
  assert.throws(() => jarFromCookieHeader('sid=secret', 'com'), /bare name/);
});

test('jarFromCookieHeader rejects control characters in a name or value', () => {
  assert.throws(() => jarFromCookieHeader('sid=a\r\nX-Injected: 1', 'example.com'), /invalid value for cookie 'sid'/);
  assert.throws(() => jarFromCookieHeader('sid=a\u0000b', 'example.com'), /invalid value for cookie/);
  assert.throws(() => jarFromCookieHeader('sid=caf\u00e9', 'example.com'), /invalid value for cookie/);
  assert.throws(() => jarFromCookieHeader('bad name=x', 'example.com'), /invalid cookie name/);
  assert.throws(() => jarFromCookieHeader('sid=x'.padEnd(MAX_COOKIE_BYTES + 8, 'y'), 'example.com'), /over the .* limit/);
  // A CR in the error message would let the rejected value rewrite the line.
  assert.throws(() => jarFromCookieHeader('sid=a\rb', 'example.com'), (err) => !/[\r\n]/.test(err.message));
  // Values a browser really hands over - base64 padding, commas, quotes - still pass.
  const ok = jarFromCookieHeader('sid="a,b+c/d=="; _ga=GA1.2.3', 'example.com');
  assert.equal(ok.cookies.length, 2);
});

test('a hostile response cannot grow the jar past its cap', () => {
  const jar = jarFromCookieHeader('sid=secret', 'example.com');
  const headers = Array.from({ length: MAX_COOKIES * 3 }, (_, i) => `junk${i}=x; Path=/`);
  const next = storeFromResponse(jar, 'https://example.com/', headers);
  assert.equal(next.cookies.length, MAX_COOKIES);
  // The seeded login is what survives; the overflow is what is refused.
  assert.ok(next.cookies.some((c) => c.name === 'sid' && c.value === 'secret'));
  // A full jar still takes an update to a cookie it already holds.
  const rotated = storeFromResponse(next, 'https://example.com/', ['junk0=rotated; Path=/']);
  assert.equal(rotated.cookies.length, MAX_COOKIES);
  assert.equal(rotated.cookies.find((c) => c.name === 'junk0').value, 'rotated');
});

test('a response cannot smuggle a control character into the next request', () => {
  const jar = { expiresAt: new Date(Date.now() + 3_600_000).toISOString(), cookies: [] };
  const next = storeFromResponse(jar, 'https://example.com/', ['sid=a\r\nX-Injected: 1; Path=/']);
  assert.equal(next.cookies.length, 0);
  assert.equal(parseSetCookie('sid=a\r\nb', 'https://example.com/'), null);
});

test('cookieHeaderFor matches domain and path', () => {
  const jar = {
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    cookies: [
      { name: 'a', value: '1', domain: 'example.com', path: '/' },
      { name: 'b', value: '2', domain: 'other.com', path: '/' },
      { name: 'c', value: '3', domain: 'example.com', path: '/app', secure: true },
    ],
  };
  // Path=/app before Path=/, the order RFC 6265 asks for.
  assert.equal(cookieHeaderFor(jar, 'https://example.com/app/home'), 'c=3; a=1');
  assert.equal(cookieHeaderFor(jar, 'http://example.com/app/home'), 'a=1');
  assert.equal(cookieHeaderFor(jar, 'https://other.com/'), 'b=2');
  assert.equal(cookieHeaderFor(jar, 'https://example.com/other'), 'a=1');
});

test('a quoted Path is unquoted, a quoted value is kept verbatim', () => {
  // ASP.NET and several Java containers quote Path="/admin". Leaving the
  // quotes in the stored path meant the cookie was never sent to /admin, so
  // the login looked gone. The value keeps its quotes: that is what a browser
  // echoes back, and what a server that signs the value expects to read.
  const c = parseSetCookie('sid="abc123"; Path="/admin"', 'https://example.com/app');
  assert.equal(c.path, '/admin');
  assert.equal(c.value, '"abc123"');
  const jar = {
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    cookies: [c],
  };
  assert.equal(cookieHeaderFor(jar, 'https://example.com/admin'), 'sid="abc123"');
  assert.equal(cookieHeaderFor(jar, 'https://example.com/admin/home'), 'sid="abc123"');
  assert.equal(cookieHeaderFor(jar, 'https://example.com/'), undefined);

  const next = storeFromResponse(
    { expiresAt: jar.expiresAt, cookies: [] },
    'https://example.com/app',
    ['sid="abc123"; Path="/admin"'],
  );
  assert.equal(cookieHeaderFor(next, 'https://example.com/admin/x'), 'sid="abc123"');

  // Quoting is how a server protects a value holding a space or a comma.
  // Unquoting here would hand the next request a header plenty of servers
  // split or reject.
  const spaced = parseSetCookie('sid="a b,c"; Path="/admin"', 'https://example.com/app');
  assert.equal(spaced.value, '"a b,c"');

  // An unquoted Path is untouched, and Path="" falls back to the default.
  assert.equal(parseSetCookie('sid=1; Path=/admin', 'https://example.com/app').path, '/admin');
  assert.equal(parseSetCookie('sid=1; Path=""', 'https://example.com/app').path, '/');
});

test('parseSetCookie reads attributes and pins the cookie host-only', () => {
  const c = parseSetCookie('sid=val; Path=/app; Domain=.example.com; Secure; HttpOnly; Max-Age=3600',
    'https://www.example.com/login');
  assert.equal(c.name, 'sid');
  assert.equal(c.value, 'val');
  // Domain is ignored: the cookie is scoped to the host that set it, not the
  // wider domain the response asked for.
  assert.equal(c.domain, 'www.example.com');
  assert.equal(c.path, '/app');
  assert.ok(c.secure);
  assert.ok(c.httpOnly);
  assert.ok(c.expires);
});

test('a response cannot widen a cookie to a public suffix and reach other sites', () => {
  const jar = { expiresAt: new Date(Date.now() + 3_600_000).toISOString(), cookies: [] };
  // A page fetched under the jar tries to plant a '.com'-scoped cookie.
  const next = storeFromResponse(jar, 'https://evil.example/', ['sid=x; Domain=.com; Path=/']);
  assert.equal(next.cookies[0].domain, 'evil.example');
  // It is never sent to an unrelated site that merely shares the suffix.
  assert.equal(cookieHeaderFor(next, 'https://bank.com/'), undefined);
  assert.equal(cookieHeaderFor(next, 'https://evil.example/'), 'sid=x');
});

test('a cookie a response sets goes back to that host only, never a subdomain', () => {
  // A cookie with no Domain is host-only in every browser (RFC 6265 5.4).
  // Suffix matching it would hand example.com's session to any host under it,
  // including a user-content or attacker-controlled subdomain.
  const jar = { expiresAt: new Date(Date.now() + 3_600_000).toISOString(), cookies: [] };
  const next = storeFromResponse(jar, 'https://example.com/login', ['sid=secret; Path=/']);
  assert.equal(cookieHeaderFor(next, 'https://example.com/'), 'sid=secret');
  assert.equal(cookieHeaderFor(next, 'https://evil.example.com/'), undefined);
  assert.equal(withheldForScheme(next, 'http://evil.example.com/'), false);
});

test('a response refreshing a seeded cookie keeps its --domain reach', () => {
  const jar = jarFromCookieHeader('sid=old', 'example.com');
  const next = storeFromResponse(jar, 'https://example.com/', ['sid=new; Path=/']);
  assert.equal(next.cookies.length, 1);
  assert.equal(cookieHeaderFor(next, 'https://api.example.com/'), 'sid=new');
});

test('storeFromResponse replaces cookies with the same name and domain', () => {
  const jar = {
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    cookies: [{ name: 'sid', value: 'old', domain: 'example.com', path: '/' }],
  };
  const next = storeFromResponse(jar, 'https://example.com/', ['sid=new; Path=/; Domain=example.com']);
  assert.equal(next.cookies.length, 1);
  assert.equal(next.cookies[0].value, 'new');
});

test('a subdomain Set-Cookie does not swallow the login scoped to the parent domain', () => {
  // `oc login --domain example.com` then `oc open https://www.example.com/`.
  // The www host often refreshes sid; that is a different cookie from the one
  // that still has to reach example.com and api.example.com.
  const jar = jarFromCookieHeader('sid=secret', 'example.com');
  const next = storeFromResponse(jar, 'https://www.example.com/', ['sid=www; Path=/']);
  assert.equal(cookieHeaderFor(next, 'https://example.com/'), 'sid=secret');
  assert.equal(cookieHeaderFor(next, 'https://api.example.com/'), 'sid=secret');
  const www = cookieHeaderFor(next, 'https://www.example.com/');
  assert.match(www, /sid=secret/);
  assert.match(www, /sid=www/);
});

test('Set-Cookie identity is name, domain, and path, not name alone', () => {
  const jar = {
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    cookies: [
      { name: 'sid', value: 'apex', domain: 'example.com', path: '/' },
      { name: 'sid', value: 'root', domain: 'www.example.com', path: '/' },
    ],
  };
  const next = storeFromResponse(jar, 'https://www.example.com/app', ['sid=app; Path=/app']);
  assert.equal(next.cookies.length, 3);
  assert.equal(next.cookies.find((c) => c.domain === 'example.com' && c.path === '/').value, 'apex');
  assert.equal(next.cookies.find((c) => c.domain === 'www.example.com' && c.path === '/').value, 'root');
  assert.equal(next.cookies.find((c) => c.path === '/app').value, 'app');

  // Max-Age=0 from www deletes only the www Path=/ cookie.
  const gone = storeFromResponse(next, 'https://www.example.com/', ['sid=; Max-Age=0; Path=/']);
  assert.equal(gone.cookies.length, 2);
  assert.ok(gone.cookies.some((c) => c.domain === 'example.com' && c.value === 'apex'));
  assert.ok(gone.cookies.some((c) => c.path === '/app' && c.value === 'app'));
  assert.ok(!gone.cookies.some((c) => c.domain === 'www.example.com' && c.path === '/'));
});

test('the most specific cookie is sent first, as RFC 6265 orders them', () => {
  // A server reading one value for a name takes the first it is handed, so
  // the cookie scoped to the deepest path has to lead. Two cookies of one
  // name reach the same request now that identity is name, domain, and path.
  const jar = {
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    cookies: [
      { name: 'sid', value: 'root', domain: 'example.com', path: '/' },
      { name: 'sid', value: 'app', domain: 'example.com', path: '/app' },
      { name: 'sid', value: 'deep', domain: 'example.com', path: '/app/admin' },
    ],
  };
  assert.equal(cookieHeaderFor(jar, 'https://example.com/app/admin/x'), 'sid=deep; sid=app; sid=root');
  assert.equal(cookieHeaderFor(jar, 'https://example.com/app'), 'sid=app; sid=root');
  assert.equal(cookieHeaderFor(jar, 'https://example.com/'), 'sid=root');
});

test('a refresh keeps the place the cookie already had among equal paths', () => {
  // RFC 6265 carries the original creation time onto a replaced cookie, so a
  // seeded login stays ahead of a later one that shares its path length. Jar
  // order stands in for that time, and an update must not jump the queue.
  const jar = jarFromCookieHeader('sid=secret', 'example.com');
  const withWww = storeFromResponse(jar, 'https://www.example.com/', ['sid=www; Path=/']);
  assert.equal(cookieHeaderFor(withWww, 'https://www.example.com/'), 'sid=secret; sid=www');
  const refreshed = storeFromResponse(withWww, 'https://example.com/', ['sid=secret2; Domain=example.com; Path=/']);
  assert.equal(cookieHeaderFor(refreshed, 'https://www.example.com/'), 'sid=secret2; sid=www');
  assert.equal(refreshed.cookies.length, 2);
});

test('session ceiling caps per-cookie expiry from Set-Cookie', () => {
  const ceiling = new Date(Date.now() + 3_600_000).toISOString();
  const jar = { expiresAt: ceiling, cookies: [] };
  const next = storeFromResponse(jar, 'https://example.com/', [
    'sid=x; Max-Age=86400; Domain=example.com; Path=/',
  ]);
  assert.equal(next.cookies[0].expires, ceiling);
});

test('Max-Age wins over Expires, including when Expires is written last', () => {
  // Express writes Max-Age then Expires. Expires is the server's clock; Max-Age
  // is relative to the client. A server whose clock is behind sends an Expires
  // already in the past while Max-Age still has an hour left. RFC 6265 5.3
  // says Max-Age wins, so the cookie must stay. Reading Expires last deleted
  // the login the response was trying to refresh.
  const past = new Date(Date.now() - 86_400_000).toUTCString();
  const future = new Date(Date.now() + 86_400_000).toUTCString();
  const jar = {
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    cookies: [{ name: 'sid', value: 'old', domain: 'example.com', path: '/', secure: true }],
  };
  const kept = storeFromResponse(jar, 'https://example.com/', [`sid=new; Max-Age=3600; Expires=${past}`]);
  assert.equal(kept.cookies.length, 1);
  assert.equal(kept.cookies[0].value, 'new');
  assert.ok(Date.parse(kept.cookies[0].expires) > Date.now());

  const gone = storeFromResponse(jar, 'https://example.com/', [`sid=new; Expires=${future}; Max-Age=0`]);
  assert.equal(gone.cookies.length, 0);

  const onlyExp = parseSetCookie(`sid=x; Expires=${future}`, 'https://example.com/');
  assert.ok(Date.parse(onlyExp.expires) > Date.now());
});

test('a Max-Age too large for Date does not throw, and the cookie is kept', () => {
  // Some CDNs send Max-Age=9999999999999. new Date(that * 1000).toISOString()
  // is a RangeError, and an uncaught throw from parseSetCookie aborted the
  // render of a page that was otherwise fine.
  const jar = { expiresAt: new Date(Date.now() + 3_600_000).toISOString(), cookies: [] };
  assert.doesNotThrow(() => parseSetCookie('sid=x; Max-Age=9999999999999', 'https://example.com/'));
  const next = storeFromResponse(jar, 'https://example.com/', ['sid=x; Max-Age=9999999999999; Path=/']);
  assert.equal(next.cookies.length, 1);
  assert.equal(next.cookies[0].value, 'x');
  assert.equal(cookieHeaderFor(next, 'https://example.com/'), 'sid=x');
});

test('saveCookieJar writes an owner-only jar and loadCookieJar reads it back', async (t) => {
  clearCookieJar('work');
  const jar = jarFromCookieHeader('token=secret', 'example.com', { expiresMs: 3_600_000 });
  saveCookieJar('work', jar);
  // Named as its own subtest so a filesystem without permission bits reports a
  // skip with the reason, rather than passing a weaker check under this name.
  await t.test('mode is 0600', { skip: MODE_SKIP }, () => {
    assert.equal(statSync(cookieJarPath('work')).mode & 0o777, 0o600);
  });
  const loaded = loadCookieJar('work');
  assert.equal(loaded.cookies[0].value, 'secret');
});

test('loadCookieJar returns JAR_EXPIRED and clears an expired jar', () => {
  clearCookieJar('expired');
  saveCookieJar('expired', {
    expiresAt: new Date(Date.now() - 1000).toISOString(),
    cookies: [{ name: 'a', value: 'b', domain: 'example.com', path: '/' }],
  });
  _resetPurgeGuard();
  assert.equal(loadCookieJar('expired'), JAR_EXPIRED);
  assert.throws(() => readFileSync(cookieJarPath('expired')), /ENOENT/);
});

test('purgeExpiredJars removes stale sidecar files', () => {
  clearCookieJar('old');
  clearCookieJar('fresh');
  writeFileSync(cookieJarPath('old'), JSON.stringify({
    expiresAt: new Date(Date.now() - 1000).toISOString(),
    cookies: [{ name: 'a', value: 'b', domain: 'example.com', path: '/' }],
  }));
  saveCookieJar('fresh', jarFromCookieHeader('x=1', 'example.com'));
  _resetPurgeGuard();
  purgeExpiredJars();
  assert.throws(() => readFileSync(cookieJarPath('old')), /ENOENT/);
  assert.ok(loadCookieJar('fresh'));
});

test('isSessionExpired respects the session ceiling', () => {
  const jar = { expiresAt: new Date(Date.now() + 1000).toISOString(), cookies: [] };
  assert.ok(!isSessionExpired(jar));
  jar.expiresAt = new Date(Date.now() - 1000).toISOString();
  assert.ok(isSessionExpired(jar));
});
