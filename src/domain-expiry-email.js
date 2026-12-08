import { createHash } from 'node:crypto';
import { config } from './config.js';
import { DomainExpiryNotification, Website } from './models.js';

const RESEND_EMAILS_URL = 'https://api.resend.com/emails';
const MAX_ATTEMPTS = 5;
const SENDING_LEASE_MS = 10 * 60 * 1000;

function localDateParts(date, timezone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date).map(({ type, value }) => [type, value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
    minute: Number(parts.minute)
  };
}

function dateNumber(dateString) {
  const [year, month, day] = dateString.split('-').map(Number);
  return Math.floor(Date.UTC(year, month - 1, day) / 86400000);
}

export function getDueReminderStages(now, expiresAt, timezone = config.defaultTimezone) {
  const expiry = new Date(expiresAt);
  if (!Number.isFinite(expiry.getTime())) throw new TypeError('Domain expiry date is invalid.');
  const currentParts = localDateParts(new Date(now), timezone);
  const expiryDate = localDateParts(expiry, timezone).date;
  const daysRemaining = dateNumber(expiryDate) - dateNumber(currentParts.date);
  const minutesToday = currentParts.hour * 60 + currentParts.minute;
  const due = [];

  if (daysRemaining > 3 && daysRemaining <= 7 && minutesToday >= 9 * 60) due.push('7-day');
  if (daysRemaining > 0 && daysRemaining <= 3 && minutesToday >= 9 * 60) due.push('3-day');
  if (daysRemaining === 0 && minutesToday >= 9 * 60) due.push('expiry-morning');
  if (daysRemaining === 0 && minutesToday >= 17 * 60) due.push('expiry-evening');

  return { expiryDate, daysRemaining, stages: due };
}

function asText(value, fallback = 'Not reported') {
  if (value === null || value === undefined || value === '') return fallback;
  if (Array.isArray(value)) return value.length ? value.map((item) => asText(item)).join(', ') : fallback;
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function formatDate(value, timezone) {
  if (!value) return 'Not reported';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return asText(value);
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    dateStyle: 'long'
  }).format(date);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character]);
}

function stageDescription(stage, daysRemaining) {
  if (stage === '7-day') return `7-day reminder · ${daysRemaining} day${daysRemaining === 1 ? '' : 's'} remaining`;
  if (stage === '3-day') return `3-day reminder · ${daysRemaining} day${daysRemaining === 1 ? '' : 's'} remaining`;
  return stage === 'expiry-morning' ? 'Expiry-day morning reminder' : 'Final expiry-day reminder';
}

function dashboardLink(website) {
  const link = new URL('/domain-hosting-check', config.clientOrigin);
  link.hash = `domain-result-${String(website._id)}`;
  return link.toString();
}

export function buildExpiryReminderEmail(website, stage, now = new Date(), timezone = config.defaultTimezone) {
  const result = website.domainHosting?.result || {};
  const dns = result.dns || {};
  const ssl = result.ssl || {};
  const hosting = result.hosting || {};
  const http = result.http || {};
  const https = result.https || {};
  const due = getDueReminderStages(now, result.expiresAt, timezone);
  const domain = result.domain || result.hostname || new URL(website.url).hostname;
  const subjectStage = stageDescription(stage, due.daysRemaining);
  const registryStatuses = result.registryStatuses || [];
  const ipRecords = [
    ...(dns.addressRecords?.ipv4 || dns.ipv4 || []),
    ...(dns.addressRecords?.ipv6 || dns.ipv6 || [])
  ].map((record) => typeof record === 'string' ? record : `${record.address}${record.ttl == null ? '' : ` / ${record.ttl}s`}`);
  const caaRecords = (dns.caa || []).map((record) => typeof record === 'string'
    ? record
    : [
      record.issue && `issue ${record.issue}`,
      record.issuewild && `issuewild ${record.issuewild}`,
      record.iodef && `iodef ${record.iodef}`
    ].filter(Boolean).join('; '));
  const rows = [
    ['Website', website.name],
    ['Website URL', website.url],
    ['Domain', domain],
    ['Registrar', result.registrar],
    ['Registered', formatDate(result.registeredAt, timezone)],
    ['Expiry date', formatDate(result.expiresAt, timezone)],
    ['Registry status', registryStatuses],
    ['Transfer lock', registryStatuses.some((status) => /(?:client|server) transfer prohibited/i.test(status)) ? 'Registry reports transfer prohibited' : 'Not reported'],
    ['Public RDAP record', result.registryLink],
    ['Visible IP addresses (address / TTL)', ipRecords],
    ['Nameservers', result.nameservers || dns.nameservers],
    ['CNAME records', dns.cname],
    ['Mail exchangers', (dns.mailExchangers || []).map(({ exchange, priority, reachable, addresses }) => `${exchange === '.' ? 'Null MX (email not accepted)' : `${exchange} (priority ${priority}; ${reachable ? 'resolves' : reachable === false ? 'unresolved' : 'not checked'}${addresses?.length ? `: ${addresses.join(', ')}` : ''})`}`)],
    ['SPF', dns.spf],
    ['SPF validation', dns.spf == null ? 'Not found' : `${dns.spfValid === true ? 'Basic syntax passed; single record' : dns.spfValid === false ? `${dns.spfRecordCount || 0} records; review` : 'Not validated'}${dns.spfIssues?.length ? `: ${dns.spfIssues.join('; ')}` : ''}`],
    ['DMARC', dns.dmarc?.record],
    ['DMARC validation / policy', dns.dmarc ? `${dns.dmarc.valid ? 'Valid' : 'Invalid or missing'}; policy: ${dns.dmarc.policy || 'not reported'}` : null],
    ['DKIM common selectors', dns.dkim ? `${dns.dkim.discoveredSelectors?.length ? `Found: ${dns.dkim.discoveredSelectors.join(', ')}` : 'None found'} (${dns.dkim.checkedSelectors?.length || 0} checked)` : null],
    ['DNSSEC', dns.dnssec ? `${dns.dnssec.enabled ? `DS records published (${dns.dnssec.dsRecords?.length || 0})` : 'No DS records found'}; validation ${dns.dnssec.validated ? 'succeeded' : 'not confirmed'}` : null],
    ['DNSSEC DS records', dns.dnssec?.dsRecords || dns.ds],
    ['CAA records', caaRecords],
    ['Visible network / provider', hosting.provider],
    ['Hosting country', hosting.country],
    ['Network ID', hosting.network],
    ['CDN / proxy indication', result.cdn ? `${result.cdn.likely ? 'Possible' : 'No common provider signature found'}${result.cdn.evidence?.length ? `: ${result.cdn.evidence.join(', ')}` : ''}` : null],
    ['SSL issuer', ssl.issuer],
    ['SSL trust', ssl.authorized == null ? null : `${ssl.authorized ? 'Trusted' : 'Untrusted'}${ssl.authorizationError ? `: ${ssl.authorizationError}` : ''}`],
    ['SSL hostname match', ssl.hostnameMatches == null ? null : ssl.hostnameMatches ? 'Yes' : 'No'],
    ['SSL certificate valid from', formatDate(ssl.validFrom, timezone)],
    ['SSL certificate expires', `${formatDate(ssl.validTo, timezone)}${typeof ssl.daysRemaining === 'number' ? ` (${ssl.daysRemaining} days)` : ''}`],
    ['SSL certificate names', ssl.subjectAltNames],
    ['Certificate chain length', ssl.chainLength],
    ['Certificate fingerprint', ssl.fingerprint256],
    ['TLS protocol / cipher', [ssl.protocol, ssl.cipher].filter(Boolean).join(' / ')],
    ['HTTP status / HTTPS redirect', `${asText(http.statusCode)} / ${http.redirectsToHttps ? 'Yes' : 'No'}`],
    ['HTTPS status', https.statusCode],
    ['HSTS', https.hsts],
    ['HSTS options', https.hsts ? `max-age ${https.hstsMaxAge ?? 'unspecified'}${https.hstsIncludesSubdomains ? '; includes subdomains' : ''}${https.hstsPreload ? '; preload' : ''}` : 'Not detected'],
    ['Domain lookup checked at', formatDate(website.domainHosting?.checkedAt || result.checkedAt, timezone)],
    ['Domain lookup error', website.domainHosting?.error],
    ['Lookup warnings', result.warnings],
    ['Recent domain/hosting changes', (website.domainHosting?.history || []).slice(0, 20).map(({ checkedAt, changes }) => `${formatDate(checkedAt, timezone)}: ${asText(changes)}`)]
  ].map(([label, value]) => [label, asText(value)]);
  const link = dashboardLink(website);
  const registrar = result.registrar ? ` (${result.registrar})` : '';
  const reminder = `Please renew ${domain} through its registrar${registrar} before the expiry date. This reminder uses the latest saved Domain & Hosting check.`;
  const detailsText = rows.map(([label, value]) => `${label}: ${value}`).join('\n');
  const detailsHtml = rows.map(([label, value]) => `<tr><th align="left" style="padding:8px;border:1px solid #e5e7eb">${escapeHtml(label)}</th><td style="padding:8px;border:1px solid #e5e7eb;word-break:break-word">${escapeHtml(value)}</td></tr>`).join('');

  return {
    subject: `${subjectStage}: ${domain}`,
    text: `${reminder}\n\n${detailsText}\n\nOpen Domain & Hosting: ${link}`,
    html: `<div style="font-family:Arial,sans-serif;color:#172033;line-height:1.5"><h2>Domain renewal reminder</h2><p><strong>${escapeHtml(subjectStage)}</strong></p><p>${escapeHtml(reminder)}</p><p><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 16px;background:#2563eb;color:#fff;text-decoration:none;border-radius:6px">Open Domain &amp; Hosting</a></p><table style="border-collapse:collapse;width:100%;max-width:800px">${detailsHtml}</table></div>`
  };
}

function stageDigestTitle(stage) {
  if (stage === '7-day') return '7-day domain expiry reminders';
  if (stage === '3-day') return '3-day domain expiry reminders';
  if (stage === 'expiry-morning') return 'Domain expiry reminders for this morning';
  return 'Final domain expiry reminders';
}

export function buildExpiryReminderDigestEmail(reminders, stage, now = new Date(), timezone = config.defaultTimezone) {
  const entries = reminders.map(({ website }) => buildExpiryReminderEmail(website, stage, now, timezone));
  const title = stageDigestTitle(stage);
  const count = entries.length;
  const sectionSeparator = '\n\n' + '-'.repeat(72) + '\n\n';

  return {
    subject: `${title}: ${count} domain${count === 1 ? '' : 's'}`,
    text: `${title} (${count})\n\n${entries.map((entry) => entry.text).join(sectionSeparator)}`,
    html: `<div style="font-family:Arial,sans-serif;color:#172033;line-height:1.5"><h1>${escapeHtml(title)}</h1><p>${count} domain${count === 1 ? '' : 's'} need attention.</p>${entries.map((entry) => entry.html).join('<hr style="margin:32px 0;border:0;border-top:1px solid #d1d5db">')}</div>`
  };
}

export function missingDomainExpiryEmailConfig() {
  const missing = [];
  if (!config.resendApiKey) missing.push('RESEND_API_KEY');
  if (!config.smtp.from.trim()) missing.push('EMAIL_FROM');
  if (!config.domainExpiryEmailTo.split(',').some((address) => address.trim())) missing.push('DOMAIN_EXPIRY_EMAIL_TO (or EMAIL_TO)');
  return missing;
}

async function sendWithResend(email, idempotencyKey) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('Resend request timed out.')), 15000);
  try {
    const response = await fetch(RESEND_EMAILS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.resendApiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey
      },
      body: JSON.stringify({
        from: config.smtp.from,
        to: config.domainExpiryEmailTo.split(',').map((address) => address.trim()).filter(Boolean),
        subject: email.subject,
        text: email.text,
        html: email.html
      }),
      signal: controller.signal
    });
    const responseText = await response.text();
    let payload;
    try {
      payload = responseText ? JSON.parse(responseText) : {};
    } catch (error) {
      throw new Error(`Resend returned an invalid response (HTTP ${response.status}).`);
    }
    if (!response.ok) {
      throw new Error(`Resend returned HTTP ${response.status}: ${payload.message || payload.name || responseText || 'Unknown provider error'}`);
    }
    if (!payload.id) throw new Error('Resend accepted no message ID in its response.');
    return payload.id;
  } finally {
    clearTimeout(timeout);
  }
}

async function claimNotification(websiteId, expiryDate, stage, now) {
  const identity = { website: websiteId, expiryDate, stage };
  try {
    await DomainExpiryNotification.updateOne(identity, {
      $setOnInsert: { ...identity, status: 'queued', attempts: 0 }
    }, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
  }

  return DomainExpiryNotification.findOneAndUpdate({
    ...identity,
    attempts: { $lt: MAX_ATTEMPTS },
    $or: [
      { status: 'queued' },
      { status: 'failed', retryAt: { $lte: now } },
      { status: 'sending', leaseUntil: { $lte: now } }
    ]
  }, {
    $set: { status: 'sending', leaseUntil: new Date(now.getTime() + SENDING_LEASE_MS), retryAt: null },
    $inc: { attempts: 1 }
  }, { new: true });
}

function digestIdempotencyKey(stage, reminders) {
  const identities = reminders
    .map(({ website, expiryDate }) => `${website._id}:${expiryDate}:${stage}`)
    .sort();
  const digest = createHash('sha256').update(identities.join('|')).digest('hex');
  return `domain-expiry-digest-${stage}-${digest}`;
}

export async function sendDueDomainExpiryReminders(now = new Date()) {
  const missing = missingDomainExpiryEmailConfig();
  if (missing.length) throw new Error(`Domain expiry email is not configured; missing: ${missing.join(', ')}.`);

  const websites = await Website.find({
    'domainHosting.result.expiresAt': { $exists: true, $nin: ['', null] }
  }).select('_id name url domainHosting').lean();
  const summary = { checked: websites.length, sent: 0, failed: 0, errors: [] };
  const remindersByStage = new Map();

  for (const website of websites) {
    let due;
    try {
      due = getDueReminderStages(now, website.domainHosting.result.expiresAt, config.defaultTimezone);
    } catch (error) {
      summary.failed += 1;
      summary.errors.push({ domain: website.domainHosting.result.domain || website.url, error: error.message });
      continue;
    }
    for (const stage of due.stages) {
      const notification = await claimNotification(website._id, due.expiryDate, stage, new Date(now));
      if (!notification) continue;
      if (!remindersByStage.has(stage)) remindersByStage.set(stage, []);
      remindersByStage.get(stage).push({ website, expiryDate: due.expiryDate, notification });
    }
  }

  for (const [stage, reminders] of remindersByStage) {
    reminders.sort((first, second) => {
      const firstDomain = first.website.domainHosting.result.domain || first.website.domainHosting.result.hostname || first.website.url;
      const secondDomain = second.website.domainHosting.result.domain || second.website.domainHosting.result.hostname || second.website.url;
      return firstDomain.localeCompare(secondDomain);
    });
    try {
      const email = buildExpiryReminderDigestEmail(reminders, stage, now, config.defaultTimezone);
      const providerMessageId = await sendWithResend(email, digestIdempotencyKey(stage, reminders));
      await DomainExpiryNotification.updateMany(
        { _id: { $in: reminders.map(({ notification }) => notification._id) }, status: 'sending' },
        { $set: { status: 'sent', sentAt: new Date(now), providerMessageId, lastError: '', leaseUntil: null } }
      );
      summary.sent += 1;
    } catch (error) {
      const lastError = String(error.message || error).slice(0, 2000);
      for (const { website, notification } of reminders) {
        const retryMinutes = Math.min(60, 5 * (2 ** (notification.attempts - 1)));
        await DomainExpiryNotification.updateOne(
          { _id: notification._id, status: 'sending' },
          {
            $set: {
              status: 'failed',
              lastError,
              retryAt: notification.attempts < MAX_ATTEMPTS ? new Date(new Date(now).getTime() + retryMinutes * 60000) : null,
              leaseUntil: null
            }
          }
        );
        summary.failed += 1;
        summary.errors.push({
          domain: website.domainHosting.result.domain || website.domainHosting.result.hostname || website.url,
          stage,
          error: lastError
        });
      }
    }
  }
  return summary;
}
