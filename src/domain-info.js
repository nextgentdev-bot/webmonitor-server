import http from 'node:http';
import dns from 'node:dns/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import tls from 'node:tls';

const rdapTimeoutMs = 8000;
const dnsTimeoutMs = 5000;
const tlsTimeoutMs = 6000;
const ipRdapBootstrapCache = new Map();

const noRecordErrors = new Set(['ENODATA', 'ENOTFOUND', 'ESERVFAIL', 'ECONNREFUSED']);
const commonCountryCodeSecondLevels = new Set([
  'ac', 'asn', 'biz', 'co', 'com', 'edu', 'firm', 'gen', 'go', 'gov',
  'id', 'mil', 'ne', 'net', 'or', 'org', 'plc', 're'
]);

function isPublicIpv4(address) {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [first, second, third] = parts;
  return !(
    first === 0 || first === 10 || first === 127 || first >= 224
    || (first === 100 && second >= 64 && second <= 127)
    || (first === 169 && second === 254)
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168)
    || (first === 192 && second === 0 && third === 0)
    || (first === 192 && second === 0 && third === 2)
    || (first === 192 && second === 88 && third === 99)
    || (first === 198 && (second === 18 || second === 19))
    || (first === 198 && second === 51 && third === 100)
    || (first === 203 && second === 0 && third === 113)
  );
}

export function isPublicIp(address) {
  const version = isIP(address);
  if (version === 4) return isPublicIpv4(address);
  if (version !== 6) return false;
  const value = address.toLowerCase();
  if (value.startsWith('::ffff:')) return isPublicIpv4(value.slice(7));
  return !(
    value === '::' || value === '::1'
    || value.startsWith('fc') || value.startsWith('fd')
    || /^fe[89ab]/.test(value) || value.startsWith('ff')
    || value.startsWith('2001:db8:')
  );
}

function domainCandidates(hostname) {
  if (isIP(hostname) || !hostname.includes('.')) return [];
  const labels = hostname.split('.').filter(Boolean);
  const candidates = [];
  const countryCodeSuffix = labels.at(-1)?.length === 2 && commonCountryCodeSecondLevels.has(labels.at(-2));
  const minimumLabels = countryCodeSuffix ? 3 : 2;
  while (labels.length >= minimumLabels) {
    candidates.push(labels.join('.'));
    labels.shift();
  }
  return candidates;
}

async function fetchRdap(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), rdapTimeoutMs);
  try {
    const response = await fetch(url, {
      headers: { accept: 'application/rdap+json, application/json' },
      redirect: 'follow',
      signal: controller.signal
    });
    if (response.status === 404 || response.status === 400) return null;
    if (!response.ok) throw new Error(`RDAP lookup returned HTTP ${response.status}.`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function lookupDomainRdap(hostname) {
  for (const candidate of domainCandidates(hostname)) {
    let data;
    try {
      data = await fetchRdap(`https://rdap.org/domain/${encodeURIComponent(candidate)}`);
    } catch (error) {
      const tld = candidate.split('.').at(-1).toLowerCase();
      if (!['com', 'net'].includes(tld)) throw error;
      try {
        data = await fetchRdap(`https://rdap.verisign.com/${tld}/v1/domain/${encodeURIComponent(candidate)}`);
      } catch (fallbackError) {
        throw new Error(`${error.message} Verisign RDAP fallback failed: ${fallbackError.message}`);
      }
    }
    if (data) return { domain: candidate, data };
  }
  return null;
}

function eventDate(data, action) {
  const event = data?.events?.find((item) => String(item.eventAction || '').toLowerCase() === action);
  return event?.eventDate && Number.isFinite(Date.parse(event.eventDate)) ? event.eventDate : null;
}

function entityName(entity) {
  const properties = entity?.vcardArray?.[1];
  if (!Array.isArray(properties)) return entity?.handle || null;
  const property = properties.find(([name]) => name === 'fn' || name === 'org');
  const value = property?.[3];
  return (Array.isArray(value) ? value.join(' ') : value) || entity?.handle || null;
}

function registrarName(data) {
  const registrar = data?.entities?.find((entity) => entity.roles?.includes('registrar'));
  return registrar ? entityName(registrar) : null;
}

function getDaysRemaining(date, now = Date.now()) {
  return date ? Math.ceil((Date.parse(date) - now) / 86400000) : null;
}

function resolveDns(method, hostname, ...args) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('DNS lookup timed out.')), dnsTimeoutMs);
    method(hostname, ...args).then(resolve, reject).finally(() => clearTimeout(timeout));
  });
}

function validateSpfRecord(record) {
  const issues = [];
  const tokens = record.trim().split(/\s+/);
  if (!/^v=spf1$/i.test(tokens[0] || '')) return ['The record must start with v=spf1.'];
  let allCount = 0;
  for (const token of tokens.slice(1)) {
    const term = token.replace(/^[+?~-]/, '');
    if (/^all$/i.test(term)) allCount += 1;
    else if (/^(?:include|exists|redirect|exp):\S+$/i.test(term)) continue;
    else if (/^(?:a|mx|ptr)(?::[^/\s]+)?(?:\/\d{1,3})?(?:\/\/\d{1,3})?$/i.test(term)) continue;
    else if (/^ip4:/i.test(term) || /^ip6:/i.test(term)) {
      const [address, prefix, ...extra] = term.slice(4).split('/');
      const family = /^ip4:/i.test(term) ? 4 : 6;
      const maxPrefix = family === 4 ? 32 : 128;
      if (extra.length || isIP(address) !== family || (prefix !== undefined && (!/^\d+$/.test(prefix) || Number(prefix) > maxPrefix))) {
        issues.push(`Invalid IP network: ${term}.`);
      }
    } else issues.push(`Unrecognized SPF mechanism: ${token}.`);
  }
  if (allCount > 1) issues.push('The all mechanism appears more than once.');
  return issues;
}

async function resolveAddressRecord(method, hostname, family, warnings, resolver = dns) {
  try {
    return await resolveDns(resolver[method].bind(resolver), hostname);
  } catch {
    try {
      const addresses = await resolveDns(resolver.lookup.bind(resolver), hostname, { all: true, verbatim: true });
      return addresses.filter((address) => address.family === family).map((address) => address.address);
    } catch (error) {
      warnings.push(`${method.replace('resolve', '').toUpperCase()} lookup: ${error.message}`);
      return [];
    }
  }
}

async function resolveAddressRecords(method, hostname, family, warnings) {
  try {
    const records = await resolveDns(dns[method].bind(dns), hostname, { ttl: true });
    return records.map((record) => typeof record === 'string'
      ? { address: record, ttl: null }
      : { address: record.address, ttl: Number.isFinite(record.ttl) ? record.ttl : null });
  } catch {
    const addresses = await resolveAddressRecord(method, hostname, family, warnings);
    return addresses.map((address) => ({ address, ttl: null }));
  }
}

async function resolveRecord(method, hostname, warnings) {
  try {
    return await resolveDns(dns[method].bind(dns), hostname);
  } catch (error) {
    if (!noRecordErrors.has(error.code)) warnings.push(`${method.replace('resolve', '').toUpperCase()} lookup: ${error.message}`);
    return [];
  }
}

function parseDsResponse(data) {
  if (![0, 3].includes(data.Status)) throw new Error(`DNS-over-HTTPS returned response status ${data.Status}.`);
  const records = (data.Answer || [])
    .filter((answer) => answer.type === 43 && typeof answer.data === 'string')
    .map((answer) => ({ value: answer.data, ttl: Number.isFinite(answer.TTL) ? answer.TTL : null }));
  return { records, validated: Boolean(data.AD) };
}

async function lookupDsRecords(hostname, warnings) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), dnsTimeoutMs);
  const endpoint = new URL('https://cloudflare-dns.com/dns-query');
  endpoint.searchParams.set('name', hostname);
  endpoint.searchParams.set('type', 'DS');
  try {
    const response = await fetch(endpoint, {
      headers: { accept: 'application/dns-json' },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`DNS-over-HTTPS returned HTTP ${response.status}.`);
    return parseDsResponse(await response.json());
  } catch (error) {
    warnings.push(`DNSSEC lookup: ${error.message}`);
    return { records: [], validated: false };
  } finally {
    clearTimeout(timeout);
  }
}

async function resolveRecords(hostname, warnings) {
  const dkimSelectors = ['google', 'selector1', 'selector2', 'default', 's1', 's2', 'k1', 'mail', 'dkim', 'smtp'];
  const [a, aaaa, ns, mx, txt, cname, caa, ds, dmarcTxt, dkimRecords] = await Promise.all([
    resolveAddressRecords('resolve4', hostname, 4, warnings),
    resolveAddressRecords('resolve6', hostname, 6, warnings),
    resolveRecord('resolveNs', hostname, warnings),
    resolveRecord('resolveMx', hostname, warnings),
    resolveRecord('resolveTxt', hostname, warnings),
    resolveRecord('resolveCname', hostname, warnings),
    resolveRecord('resolveCaa', hostname, warnings),
    lookupDsRecords(hostname, warnings),
    resolveRecord('resolveTxt', `_dmarc.${hostname}`, warnings),
    Promise.all(dkimSelectors.map(async (selector) => ({
      selector,
      records: await resolveRecord('resolveTxt', `${selector}._domainkey.${hostname}`, warnings)
    })))
  ]);
  const txtRecords = txt.map((record) => record.join('')).filter(Boolean);
  const spfRecords = txtRecords.filter((record) => /^v=spf1(?:\s|$)/i.test(record));
  const spfIssues = spfRecords.length === 1
    ? validateSpfRecord(spfRecords[0])
    : spfRecords.length === 0 ? [] : ['Exactly one SPF record should be published.'];
  const dmarcRecords = dmarcTxt.map((record) => record.join('')).filter(Boolean);
  const dmarcRecord = dmarcRecords.find((record) => /^v=DMARC1(?:\s*;|$)/i.test(record)) || null;
  const dmarcPolicyValue = dmarcRecord?.match(/(?:^|;)\s*p\s*=\s*([^;]+)/i)?.[1]?.trim().toLowerCase() || null;
  const dmarcPolicy = ['none', 'quarantine', 'reject'].includes(dmarcPolicyValue) ? dmarcPolicyValue : null;
  const discoveredDkim = dkimRecords.filter(({ records }) => records.length > 0).map(({ selector }) => selector);
  const mailExchangers = await Promise.all(mx.map(async ({ exchange, priority }) => {
    if (exchange === '.') return { exchange, priority, reachable: false, addresses: [] };
    const [mailIpv4, mailIpv6] = await Promise.all([
      resolveAddressRecords('resolve4', exchange, 4, warnings),
      resolveAddressRecords('resolve6', exchange, 6, warnings)
    ]);
    const addresses = [...mailIpv4, ...mailIpv6].map(({ address }) => address);
    return { exchange, priority, reachable: addresses.length > 0, addresses };
  }));
  return {
    ipv4: a.map(({ address }) => address),
    ipv6: aaaa.map(({ address }) => address),
    addressRecords: { ipv4: a, ipv6: aaaa },
    nameservers: ns,
    mailExchangers: mailExchangers.sort((first, second) => first.priority - second.priority),
    cname,
    caa,
    ds: ds.records,
    dnssec: { enabled: ds.records.length > 0, validated: ds.validated, dsRecords: ds.records },
    spf: spfRecords[0] || null,
    spfValid: spfRecords.length === 1 && spfIssues.length === 0,
    spfRecordCount: spfRecords.length,
    spfIssues,
    dmarc: {
      record: dmarcRecord,
      valid: Boolean(dmarcRecord && dmarcPolicy && dmarcRecords.length === 1),
      policy: dmarcPolicy,
      recordCount: dmarcRecords.length
    },
    dkim: { checkedSelectors: dkimSelectors, discoveredSelectors: discoveredDkim }
  };
}

function ipValue(address) {
  if (isIP(address) === 4) {
    return address.split('.').reduce((value, part) => (value << 8n) | BigInt(part), 0n);
  }
  const [left = '', right = ''] = address.toLowerCase().split('::');
  const leftGroups = left ? left.split(':') : [];
  const rightGroups = right ? right.split(':') : [];
  const missingGroups = 8 - leftGroups.length - rightGroups.length;
  const groups = address.includes('::')
    ? [...leftGroups, ...Array(missingGroups).fill('0'), ...rightGroups]
    : leftGroups;
  return groups.reduce((value, group) => (value << 16n) | BigInt(parseInt(group, 16)), 0n);
}

function isIpInRange(address, range) {
  const [network, prefixText] = range.split('/');
  const version = isIP(address);
  if (!version || isIP(network) !== version) return false;
  const bits = version === 4 ? 32 : 128;
  const prefix = Number(prefixText);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) return false;
  const shift = BigInt(bits - prefix);
  return (ipValue(address) >> shift) === (ipValue(network) >> shift);
}

async function loadIpRdapServices(version) {
  if (!ipRdapBootstrapCache.has(version)) {
    ipRdapBootstrapCache.set(
      version,
      fetchRdap(`https://data.iana.org/rdap/ipv${version}.json`).then((data) => data?.services || [])
    );
  }
  try {
    return await ipRdapBootstrapCache.get(version);
  } catch (error) {
    ipRdapBootstrapCache.delete(version);
    throw error;
  }
}

async function lookupIpRdapRegistry(address) {
  const mappedIpv4 = address.toLowerCase().startsWith('::ffff:') ? address.slice(7) : '';
  const normalizedAddress = isIP(mappedIpv4) === 4 ? mappedIpv4 : address;
  const version = isIP(normalizedAddress);
  const services = await loadIpRdapServices(version);
  const service = services.find(([ranges]) => ranges.some((range) => isIpInRange(normalizedAddress, range)));
  const baseUrl = service?.[1]?.[0];
  if (!baseUrl) throw new Error(`No RDAP registry was found for IP address ${address}.`);
  return fetchRdap(new URL(`ip/${encodeURIComponent(normalizedAddress)}`, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`).toString());
}

async function lookupIpRdap(address) {
  if (!isPublicIp(address)) return null;
  let result;
  let primaryError;
  try {
    result = await fetchRdap(`https://rdap.org/ip/${encodeURIComponent(address)}`);
  } catch (error) {
    primaryError = error;
  }
  if (result) return result;
  try {
    result = await lookupIpRdapRegistry(address);
  } catch (fallbackError) {
    if (primaryError) {
      throw new Error(`${primaryError.message} Registry RDAP fallback failed: ${fallbackError.message}`);
    }
    throw fallbackError;
  }
  if (!result && primaryError) throw primaryError;
  return result;
}

function networkDetails(data) {
  if (!data) return null;
  const organization = data.entities?.map(entityName).find(Boolean);
  return {
    provider: data.name || organization || null,
    country: data.country || null,
    network: data.handle || null
  };
}

function getCertificate(hostname, address) {
  if (!address || !isPublicIp(address)) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: address,
      port: 443,
      servername: isIP(hostname) ? undefined : hostname,
      rejectUnauthorized: false
    });
    const timeout = setTimeout(() => socket.destroy(new Error('TLS lookup timed out.')), tlsTimeoutMs);
    socket.once('secureConnect', () => {
      const certificate = socket.getPeerCertificate(true);
      const result = certificate?.valid_to ? {
        issuer: certificate.issuer?.O || certificate.issuer?.CN || null,
        validFrom: certificate.valid_from || null,
        validTo: certificate.valid_to,
        daysRemaining: getDaysRemaining(new Date(certificate.valid_to).toISOString()),
        authorized: socket.authorized,
        authorizationError: socket.authorizationError ? String(socket.authorizationError) : null,
        hostnameMatches: !tls.checkServerIdentity(hostname, certificate),
        subjectAltNames: certificate.subjectaltname || null,
        fingerprint256: certificate.fingerprint256 || null,
        chainLength: certificateChainLength(certificate),
        protocol: socket.getProtocol() || null,
        cipher: socket.getCipher()?.name || null
      } : null;
      clearTimeout(timeout);
      socket.end();
      resolve(result);
    });
    socket.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

function certificateChainLength(certificate) {
  const seen = new Set();
  let current = certificate;
  while (current?.fingerprint256 && !seen.has(current.fingerprint256) && seen.size < 20) {
    seen.add(current.fingerprint256);
    current = current.issuerCertificate;
  }
  return seen.size || null;
}

function requestHeaders(protocol, hostname, address) {
  const transport = protocol === 'https:' ? https : http;
  const port = protocol === 'https:' ? 443 : 80;
  const hostHeader = isIP(hostname) === 6 ? `[${hostname}]` : hostname;
  return new Promise((resolve, reject) => {
    const request = transport.request({
      hostname,
      port,
      method: 'HEAD',
      path: '/',
      agent: false,
      headers: { host: hostHeader },
      lookup: (_name, options, callback) => options?.all
        ? callback(null, [{ address, family: isIP(address) }])
        : callback(null, address, isIP(address)),
      ...(protocol === 'https:' ? { servername: isIP(hostname) ? undefined : hostname, rejectUnauthorized: false } : {})
    }, (response) => {
      const result = { statusCode: response.statusCode || null, headers: response.headers };
      response.resume();
      response.once('end', () => resolve(result));
      response.once('error', reject);
    });
    request.setTimeout(tlsTimeoutMs, () => request.destroy(new Error(`${protocol.slice(0, -1).toUpperCase()} header lookup timed out.`)));
    request.once('error', reject);
    request.end();
  });
}

function detectCdn(hosting, nameservers = [], cnames = []) {
  const providers = [
    'cloudflare', 'cloudfront', 'fastly', 'akamai', 'bunny', 'imperva',
    'incapsula', 'sucuri', 'cachefly', 'edgecast', 'stackpath'
  ];
  const evidence = [hosting?.provider, ...nameservers, ...cnames].filter(Boolean);
  const matches = [...new Set(evidence.filter((value) => providers.some((provider) => value.toLowerCase().includes(provider))))];
  return { likely: matches.length > 0, evidence: matches };
}

export async function inspectDomainHosting(url) {
  const hostname = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
  const warnings = [];
  const ipVersion = isIP(hostname);
  const records = ipVersion
    ? { ipv4: ipVersion === 4 ? [hostname] : [], ipv6: ipVersion === 6 ? [hostname] : [], nameservers: [], mailExchangers: [], spf: null }
    : await resolveRecords(hostname, warnings);
  const addresses = [...records.ipv4, ...records.ipv6];
  const publicAddress = addresses.find(isPublicIp) || null;
  const domainLookup = await lookupDomainRdap(hostname).catch((error) => {
    warnings.push(`Domain registration lookup: ${error.message}`);
    return null;
  });
  const ipLookup = publicAddress ? await lookupIpRdap(publicAddress).catch((error) => {
    warnings.push(`Hosting network lookup: ${error.message}`);
    return null;
  }) : null;
  const [certificate, httpsHeaders, httpHeaders] = await Promise.all([
    getCertificate(hostname, publicAddress).catch((error) => {
      warnings.push(`SSL certificate lookup: ${error.message}`);
      return null;
    }),
    publicAddress ? requestHeaders('https:', hostname, publicAddress).catch((error) => {
      warnings.push(`HTTPS security-header lookup: ${error.message}`);
      return null;
    }) : null,
    publicAddress ? requestHeaders('http:', hostname, publicAddress).catch((error) => {
      warnings.push(`HTTP redirect lookup: ${error.message}`);
      return null;
    }) : null
  ]);
  const domainData = domainLookup?.data;
  const expiresAt = eventDate(domainData, 'expiration');
  const registeredAt = eventDate(domainData, 'registration');
  const nameservers = (domainData?.nameservers || []).map((server) => server.ldhName).filter(Boolean);
  const domainStatuses = Array.isArray(domainData?.status) ? domainData.status : [];
  const registryLink = domainData?.links?.find((link) => link.rel === 'self' && /^https?:\/\//i.test(link.href || ''))?.href || null;
  const hsts = httpsHeaders?.headers?.['strict-transport-security'] || null;
  const httpLocation = httpHeaders?.headers?.location;
  const hostnameForUrl = isIP(hostname) === 6 ? `[${hostname}]` : hostname;
  let redirectsToHttps = false;
  if (httpLocation) {
    try { redirectsToHttps = new URL(httpLocation, `http://${hostnameForUrl}`).protocol === 'https:' } catch (error) {
      warnings.push(`HTTP redirect lookup: invalid location header: ${error.message}`);
    }
  }
  if (!domainLookup) warnings.push('Public domain registration data was not available.');
  else if (!expiresAt) warnings.push('The registry did not publish an expiry date.');
  if (domainLookup && !registrarName(domainData)) warnings.push('The registrar was not listed in public registration data.');
  if (!publicAddress) warnings.push('No public IP address was found for this hostname.');
  if (!ipLookup) warnings.push('Public network/hosting details were not available.');
  if (!certificate) warnings.push('An SSL certificate could not be read from this host.');

  return {
    hostname,
    domain: domainLookup?.domain || hostname,
    registrar: registrarName(domainData),
    registryStatuses: domainStatuses,
    registryLink,
    registeredAt,
    expiresAt,
    daysUntilExpiry: getDaysRemaining(expiresAt),
    nameservers: nameservers.length ? nameservers : records.nameservers,
    dns: records,
    hosting: networkDetails(ipLookup),
    cdn: detectCdn(networkDetails(ipLookup), records.nameservers, records.cname),
    ssl: certificate,
    http: { redirectsToHttps: Boolean(redirectsToHttps), statusCode: httpHeaders?.statusCode || null },
    https: {
      statusCode: httpsHeaders?.statusCode || null,
      hsts,
      hstsMaxAge: hsts?.match(/(?:^|;)\s*max-age=(\d+)/i)?.[1] ? Number(hsts.match(/(?:^|;)\s*max-age=(\d+)/i)[1]) : null,
      hstsIncludesSubdomains: Boolean(hsts && /(?:^|;)\s*includesubdomains(?:;|$)/i.test(hsts)),
      hstsPreload: Boolean(hsts && /(?:^|;)\s*preload(?:;|$)/i.test(hsts))
    },
    warnings,
    checkedAt: new Date().toISOString()
  };
}

export const domainInfoInternals = { domainCandidates, eventDate, getDaysRemaining, isIpInRange, lookupDomainRdap, lookupIpRdap, parseDsResponse, registrarName, resolveAddressRecord, validateSpfRecord };
