import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from './config.js';
import { DomainExpiryNotification, Website } from './models.js';
import { buildExpiryReminderEmail, getDueReminderStages, sendDueDomainExpiryReminders } from './domain-expiry-email.js';

const timezone = 'Asia/Dhaka';

test('domain expiry reminders follow the configured local schedule', () => {
  const expiry = '2026-07-17T00:00:00.000Z';

  assert.deepEqual(getDueReminderStages('2026-07-10T02:59:00.000Z', expiry, timezone).stages, []);
  assert.deepEqual(getDueReminderStages('2026-07-10T03:00:00.000Z', expiry, timezone).stages, ['7-day']);
  assert.deepEqual(getDueReminderStages('2026-07-14T03:00:00.000Z', expiry, timezone).stages, ['3-day']);
  assert.deepEqual(getDueReminderStages('2026-07-16T18:00:00.000Z', expiry, timezone).stages, []);
  assert.deepEqual(getDueReminderStages('2026-07-17T03:00:00.000Z', expiry, timezone).stages, ['expiry-morning']);
  assert.deepEqual(getDueReminderStages('2026-07-17T11:00:00.000Z', expiry, timezone).stages, ['expiry-morning', 'expiry-evening']);
});

test('expiry reminder email includes lookup details and escapes HTML', () => {
  const website = {
    _id: 'site-123',
    name: '<Example & Co>',
    url: 'https://example.com',
    domainHosting: {
      checkedAt: '2026-07-01T00:00:00.000Z',
      result: {
        domain: 'example.com',
        registrar: 'Example Registrar',
        registeredAt: '2020-01-01T00:00:00.000Z',
        expiresAt: '2026-07-17T00:00:00.000Z',
        registryStatuses: ['client transfer prohibited'],
        registryLink: 'https://rdap.example.com/domain/example.com',
        nameservers: ['ns1.example.com'],
        dns: {
          ipv4: ['203.0.113.1'],
          addressRecords: { ipv4: [{ address: '203.0.113.1', ttl: 300 }], ipv6: [] },
          nameservers: ['ns1.example.com'],
          mailExchangers: [{ exchange: 'mail.example.com', priority: 10, reachable: true, addresses: ['203.0.113.2'] }],
          spf: 'v=spf1 -all',
          spfValid: true,
          dmarc: { record: 'v=DMARC1; p=reject', valid: true, policy: 'reject' },
          dkim: { checkedSelectors: ['default'], discoveredSelectors: ['default'] },
          dnssec: { enabled: true, validated: true, dsRecords: ['record'] },
          caa: ['0 issue letsencrypt.org']
        },
        hosting: { provider: 'Example Network', country: 'US', network: 'AS64500' },
        cdn: { detected: true, provider: 'Example CDN' },
        ssl: { issuer: 'Example CA', authorized: true, hostnameMatches: true, validFrom: '2026-01-01T00:00:00.000Z', validTo: '2027-01-01T00:00:00.000Z', subjectAltNames: 'DNS:example.com', chainLength: 2 },
        http: { statusCode: 301, redirectsToHttps: true },
        https: { statusCode: 200, hsts: 'max-age=31536000' },
        warnings: ['No major issues reported']
      }
    }
  };
  const oldOrigin = config.clientOrigin;
  config.clientOrigin = 'https://monitor.example.com';
  try {
    const email = buildExpiryReminderEmail(website, '7-day', '2026-07-10T03:00:00.000Z', timezone);

    assert.match(email.subject, /example\.com/);
    assert.match(email.text, /Registrar: Example Registrar/);
    assert.match(email.text, /SPF: v=spf1 -all/);
    assert.match(email.text, /SSL issuer: Example CA/);
    assert.match(email.text, /Please renew example\.com/);
    assert.match(email.html, /&lt;Example &amp; Co&gt;/);
    assert.match(email.html, /https:\/\/monitor\.example\.com\/domain-hosting-check#domain-result-site-123/);
  } finally {
    config.clientOrigin = oldOrigin;
  }
});

test('scheduler sends a saved domain reminder once with a stable Resend idempotency key', async () => {
  const oldConfig = {
    resendApiKey: config.resendApiKey,
    domainExpiryEmailTo: config.domainExpiryEmailTo,
    from: config.smtp.from,
    timezone: config.defaultTimezone,
    origin: config.clientOrigin
  };
  const oldFind = Website.find;
  const oldUpdateOne = DomainExpiryNotification.updateOne;
  const oldUpdateMany = DomainExpiryNotification.updateMany;
  const oldFindOneAndUpdate = DomainExpiryNotification.findOneAndUpdate;
  const oldFetch = globalThis.fetch;
  const records = [];
  let requestCount = 0;
  let nextRecordId = 1;
  const website = {
    _id: 'site-456',
    name: 'Example',
    url: 'https://example.com',
    domainHosting: {
      checkedAt: '2026-07-01T00:00:00.000Z',
      history: [{ checkedAt: '2026-06-30T00:00:00.000Z', changes: ['Nameservers changed from old.example to ns1.example'] }],
      result: { domain: 'example.com', expiresAt: '2026-07-17T00:00:00.000Z', dns: {}, ssl: {} }
    }
  };
  const secondWebsite = {
    _id: 'site-789',
    name: 'Second Example',
    url: 'https://second.example',
    domainHosting: {
      checkedAt: '2026-07-02T00:00:00.000Z',
      history: [{ checkedAt: '2026-07-02T00:00:00.000Z', changes: ['SSL certificate renewed'] }],
      result: { domain: 'second.example', expiresAt: '2026-07-17T00:00:00.000Z', dns: {}, ssl: {} }
    }
  };

  try {
    config.resendApiKey = 'test-key';
    config.domainExpiryEmailTo = 'owner@example.net';
    config.smtp.from = 'Web Monitor <alerts@example.com>';
    config.defaultTimezone = timezone;
    config.clientOrigin = 'https://monitor.example.com';
    Website.find = () => ({ select() { return this; }, async lean() { return [website, secondWebsite]; } });
    DomainExpiryNotification.updateOne = async (filter, update, options) => {
      let record = records.find((item) => item._id === filter._id)
        || records.find((item) => item.website === filter.website && item.expiryDate === filter.expiryDate && item.stage === filter.stage);
      if (!record && options?.upsert) {
        record = { ...filter, _id: `notification-${nextRecordId++}`, status: 'queued', attempts: 0 };
        records.push(record);
      }
      if (record && update.$set) Object.assign(record, update.$set);
      return { matchedCount: record ? 1 : 0 };
    };
    DomainExpiryNotification.updateMany = async (filter, update) => {
      const ids = new Set(filter._id.$in);
      for (const record of records) {
        if (ids.has(record._id) && record.status === filter.status) Object.assign(record, update.$set);
      }
      return { matchedCount: ids.size };
    };
    DomainExpiryNotification.findOneAndUpdate = async (filter, update) => {
      const record = records.find((item) =>
        item.website === filter.website && item.expiryDate === filter.expiryDate && item.stage === filter.stage
      );
      if (!record || record.attempts >= filter.attempts.$lt || record.status !== 'queued') return null;
      Object.assign(record, update.$set);
      record.attempts += update.$inc.attempts;
      return { ...record };
    };
    globalThis.fetch = async (url, options) => {
      requestCount += 1;
      assert.equal(url, 'https://api.resend.com/emails');
      assert.match(options.headers['Idempotency-Key'], /^domain-expiry-digest-7-day-/);
      const payload = JSON.parse(options.body);
      assert.equal(payload.to[0], 'owner@example.net');
      assert.match(payload.subject, /2 domains/);
      assert.match(payload.text, /example\.com/);
      assert.match(payload.text, /second\.example/);
      assert.match(payload.text, /Nameservers changed from old\.example to ns1\.example/);
      assert.match(payload.text, /SSL certificate renewed/);
      return { ok: true, status: 200, async text() { return JSON.stringify({ id: 'resend-message-1' }); } };
    };

    const first = await sendDueDomainExpiryReminders('2026-07-10T03:00:00.000Z');
    const second = await sendDueDomainExpiryReminders('2026-07-10T03:01:00.000Z');

    assert.equal(first.sent, 1);
    assert.equal(first.failed, 0);
    assert.equal(second.sent, 0);
    assert.equal(requestCount, 1);
    assert.equal(records.length, 2);
    assert.ok(records.every((record) => record.status === 'sent'));
    assert.ok(records.every((record) => record.providerMessageId === 'resend-message-1'));
  } finally {
    config.resendApiKey = oldConfig.resendApiKey;
    config.domainExpiryEmailTo = oldConfig.domainExpiryEmailTo;
    config.smtp.from = oldConfig.from;
    config.defaultTimezone = oldConfig.timezone;
    config.clientOrigin = oldConfig.origin;
    Website.find = oldFind;
    DomainExpiryNotification.updateOne = oldUpdateOne;
    DomainExpiryNotification.updateMany = oldUpdateMany;
    DomainExpiryNotification.findOneAndUpdate = oldFindOneAndUpdate;
    globalThis.fetch = oldFetch;
  }
});
