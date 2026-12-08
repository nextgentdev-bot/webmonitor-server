import assert from 'node:assert/strict';
import test from 'node:test';
import { domainInfoInternals, isPublicIp } from './domain-info.js';

const { domainCandidates, eventDate, getDaysRemaining, isIpInRange, lookupDomainRdap, lookupIpRdap, parseDsResponse, registrarName, resolveAddressRecord, validateSpfRecord } = domainInfoInternals;

test('tries hostname then parent domains for RDAP registration data', () => {
  assert.deepEqual(domainCandidates('shop.example.co.uk'), ['shop.example.co.uk', 'example.co.uk']);
  assert.deepEqual(domainCandidates('example.com'), ['example.com']);
  assert.deepEqual(domainCandidates('localhost'), []);
  assert.deepEqual(domainCandidates('127.0.0.1'), []);
});

test('extracts registrar and relevant RDAP lifecycle events', () => {
  const data = {
    events: [
      { eventAction: 'registration', eventDate: '2024-01-02T00:00:00Z' },
      { eventAction: 'expiration', eventDate: '2027-01-02T00:00:00Z' }
    ],
    entities: [{
      roles: ['registrar'],
      vcardArray: ['vcard', [['fn', {}, 'text', 'Example Registrar']]]
    }]
  };
  assert.equal(registrarName(data), 'Example Registrar');
  assert.equal(eventDate(data, 'registration'), '2024-01-02T00:00:00Z');
  assert.equal(eventDate(data, 'expiration'), '2027-01-02T00:00:00Z');
  assert.equal(eventDate(data, 'last changed'), null);
});

test('falls back to the Verisign RDAP endpoint when rdap.org rejects .net lookups', async (t) => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    if (String(url).startsWith('https://rdap.org/')) {
      return { ok: false, status: 403 };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ ldhName: 'FIDELETURF.NET' })
    };
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const result = await lookupDomainRdap('fideleturf.net');

  assert.equal(result.domain, 'fideleturf.net');
  assert.equal(result.data.ldhName, 'FIDELETURF.NET');
  assert.deepEqual(requests, [
    'https://rdap.org/domain/fideleturf.net',
    'https://rdap.verisign.com/net/v1/domain/fideleturf.net'
  ]);
});

test('matches IPv4 and IPv6 RDAP bootstrap ranges', () => {
  assert.equal(isIpInRange('95.217.228.247', '95.216.0.0/15'), true);
  assert.equal(isIpInRange('95.217.228.247', '95.218.0.0/15'), false);
  assert.equal(isIpInRange('2001:4860:4860::8888', '2001:4860::/32'), true);
});

test('uses the IANA-selected address registry when rdap.org rejects an IP lookup', async (t) => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url) => {
    const requestUrl = String(url);
    requests.push(requestUrl);
    if (requestUrl.startsWith('https://rdap.org/')) return { ok: false, status: 403 };
    if (requestUrl === 'https://data.iana.org/rdap/ipv4.json') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ services: [[['95.216.0.0/15'], ['https://rdap.db.ripe.net/']]] })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ name: 'DE-HETZNER-20090224', country: 'FI' })
    };
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const result = await lookupIpRdap('95.217.228.247');

  assert.deepEqual(result, { name: 'DE-HETZNER-20090224', country: 'FI' });
  assert.deepEqual(requests, [
    'https://rdap.org/ip/95.217.228.247',
    'https://data.iana.org/rdap/ipv4.json',
    'https://rdap.db.ripe.net/ip/95.217.228.247'
  ]);
});

test('falls back to the system resolver when direct DNS address queries fail', async () => {
  const resolver = {
    resolve4: async () => {
      throw Object.assign(new Error('DNS server refused query.'), { code: 'ECONNREFUSED' });
    },
    lookup: async () => [
      { address: '95.217.228.247', family: 4 },
      { address: '2001:4860:4860::8888', family: 6 }
    ]
  };
  const warnings = [];

  const addresses = await resolveAddressRecord('resolve4', 'fideleturf.net', 4, warnings, resolver);

  assert.deepEqual(addresses, ['95.217.228.247']);
  assert.deepEqual(warnings, []);
});

test('calculates remaining days and excludes non-public IP ranges', () => {
  assert.equal(getDaysRemaining('2027-01-02T00:00:00Z', Date.parse('2027-01-01T00:00:00Z')), 1);
  assert.equal(getDaysRemaining(null), null);
  assert.equal(isPublicIp('8.8.8.8'), true);
  assert.equal(isPublicIp('192.168.1.1'), false);
  assert.equal(isPublicIp('127.0.0.1'), false);
  assert.equal(isPublicIp('::1'), false);
  assert.equal(isPublicIp('2606:4700:4700::1111'), true);
});

test('parses DNS-over-HTTPS DS answers without treating an unsigned domain as an error', () => {
  assert.deepEqual(parseDsResponse({
    Status: 0,
    AD: true,
    Answer: [
      { type: 43, data: '12345 13 2 ABCDEF', TTL: 300 },
      { type: 1, data: '192.0.2.1', TTL: 60 }
    ]
  }), {
    records: [{ value: '12345 13 2 ABCDEF', ttl: 300 }],
    validated: true
  });
  assert.deepEqual(parseDsResponse({ Status: 3 }), { records: [], validated: false });
  assert.throws(() => parseDsResponse({ Status: 2 }), /response status 2/);
});

test('validates common SPF syntax and rejects malformed IP mechanisms', () => {
  assert.deepEqual(validateSpfRecord('v=spf1 include:_spf.example.test ip4:192.0.2.0/24 -all'), []);
  assert.deepEqual(validateSpfRecord('v=spf1 ip4:300.0.0.1 all'), ['Invalid IP network: ip4:300.0.0.1.']);
  assert.deepEqual(validateSpfRecord('spf1 -all'), ['The record must start with v=spf1.']);
});
