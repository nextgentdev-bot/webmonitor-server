import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { config } from './config.js';
import { Check, Setting, TrafficSheetSync, TrafficWebsite, Website } from './models.js';
import { SITE_ISSUE_CATEGORIES, SITE_ISSUE_SHEET_HEADERS, siteIssueRows } from './site-issues.js';
import { normalizeUrl } from './utils.js';

const tokenUrl = 'https://oauth2.googleapis.com/token';
const sheetsApi = 'https://sheets.googleapis.com/v4/spreadsheets';
const issueSheetSchemaVersion = '2';
let cachedAccessToken;

function encryptionKey() {
  return createHash('sha256').update(config.jwtSecret).digest();
}

function encryptSecret(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `v1:${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptSecret(value) {
  const [version, ivHex, tagHex, encryptedHex] = String(value || '').split(':');
  if (version !== 'v1' || !ivHex || !tagHex || !encryptedHex) throw new Error('Stored Google connection is invalid. Reconnect your Google account.');
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(encryptedHex, 'hex')), decipher.final()]).toString('utf8');
}

async function saveSettings(values) {
  await Promise.all(Object.entries(values).map(([key, value]) => Setting.findOneAndUpdate(
    { key: `googleSheets:${key}` },
    { value: String(value) },
    { upsert: true }
  )));
}

async function readSettings() {
  const values = await Setting.find({ key: /^googleSheets:/ }).lean();
  return Object.fromEntries(values.map(({ key, value }) => [key.slice('googleSheets:'.length), value]));
}

async function accessToken(refreshToken) {
  if (cachedAccessToken && cachedAccessToken.expiresAt > Date.now() + 60_000) return cachedAccessToken.value;
  const response = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config.googleOAuthClientId,
      client_secret: config.googleOAuthClientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token'
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    const revoked = data.error === 'invalid_grant'
      || /expired|revoked|invalid grant/i.test(data.error_description || '');
    if (revoked) {
      await disconnectRevokedGoogleAccount();
      const error = new Error('Google authorization expired or revoked. Reconnect your Google account, then try again.');
      error.code = 'GOOGLE_AUTH_REVOKED';
      throw error;
    }
    throw new Error(`Google authorization failed: ${data.error_description || data.error || response.statusText}`);
  }
  cachedAccessToken = { value: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return cachedAccessToken.value;
}

const retryableStatuses = new Set([429, 500, 502, 503, 504]);
const maxSheetsAttempts = 4;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const maxInlineRetryDelayMs = 30_000;

function retryAfterMilliseconds(response) {
  const value = response.headers?.get?.('retry-after');
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const retryAt = Date.parse(value);
  return Number.isFinite(retryAt) ? Math.max(0, retryAt - Date.now()) : null;
}

function sheetsRequestError(response, data, retryAfterMs) {
  const error = new Error(`Google Sheets request failed (${response.status}): ${data.error?.message || response.statusText}`);
  error.status = response.status;
  if (retryAfterMs != null) error.retryAfterMs = retryAfterMs;
  return error;
}

// Google answers 429 when too many requests arrive in a minute, and sometimes 5xx. Both are temporary, so they are retried with a growing delay.
async function sheetsRequest(url, token, options = {}) {
  for (let attempt = 1; ; attempt += 1) {
    let response;
    try {
      response = await fetch(url, {
        ...options,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(options.body ? { 'content-type': 'application/json' } : {}),
          ...options.headers
        }
      });
    } catch (error) {
      if (attempt >= maxSheetsAttempts) throw error;
      await wait(1000 * 2 ** (attempt - 1));
      continue;
    }
    const data = await response.json().catch(() => ({}));
    if (response.ok) return data;
    const retryAfterMs = retryAfterMilliseconds(response);
    if (retryableStatuses.has(response.status) && attempt < maxSheetsAttempts) {
      if (retryAfterMs == null || retryAfterMs <= maxInlineRetryDelayMs) {
        await wait(retryAfterMs ?? 1000 * 2 ** (attempt - 1) + Math.random() * 500);
        continue;
      }
    }
    throw sheetsRequestError(response, data, retryAfterMs);
  }
}

export function formatGoogleSheetStatus(result) {
  const failure = result.failure || result.rawResult?.failure;
  if (failure) {
    const reason = compactError(failure);
    return reason === 'Check failed' ? 'Check could not be completed' : `Check failed: ${reason}`;
  }
  const issues = [];
  for (const [label, check] of [
    ['Desktop Contact', result.desktop?.contact],
    ['Desktop News', result.desktop?.news],
    ['Mobile Contact', result.mobile?.contact],
    ['Mobile News', result.mobile?.news]
  ]) {
    if (!check || !['missing', 'error'].includes(check.status)) continue;
    issues.push(`${label}: ${check.status === 'missing' ? 'Not found' : compactError(check.error || (check.statusCode ? `HTTP ${check.statusCode}` : ''))}`);
  }

  const homepage = result.homepage || {};
  const pausedChecks = result.pausedChecks || result.rawResult?.pausedChecks || [];
  // A paused homepage check is not reported at all; a paused loading-time check only hides the timeout warning.
  if (homepage.suspended) issues.unshift('Homepage: Account suspended');
  else if (pausedChecks.includes('homepage')) { /* paused: no homepage problems are written to the sheet */ }
  else if (homepage.sslValid === false) issues.unshift(`Homepage: ${compactError(homepage.error || 'SSL certificate')}`);
  else if (homepage.blank) issues.unshift('Homepage: Blank response');
  else if (homepage.timedOut) { if (!pausedChecks.includes('loadTime')) issues.unshift('Homepage: Request timed out'); }
  else if (!homepage.statusCode) issues.unshift(`Homepage: ${compactError(homepage.error || 'Could not be reached')}`);
  else if (homepage.statusCode >= 400) issues.unshift(`Homepage: HTTP ${homepage.statusCode}`);

  return issues.length ? issues.join('; ') : 'Site OK';
}

function compactError(error) {
  const message = String(error || '');
  const code = message.match(/\b(?:net::)?(ERR_[A-Z0-9_]+)\b/i)?.[1]?.toUpperCase();
  const knownErrors = {
    ERR_CONNECTION_REFUSED: 'Connection refused',
    ERR_CONNECTION_RESET: 'Connection interrupted',
    ERR_CONNECTION_TIMED_OUT: 'Connection timed out',
    ERR_TIMED_OUT: 'Connection timed out',
    ERR_NAME_NOT_RESOLVED: 'Domain name not found',
    ERR_CERT_AUTHORITY_INVALID: 'SSL certificate not trusted',
    ERR_CERT_COMMON_NAME_INVALID: 'SSL certificate domain mismatch',
    ERR_CERT_DATE_INVALID: 'SSL certificate expired',
    ERR_SSL_PROTOCOL_ERROR: 'SSL connection failed',
    ERR_TOO_MANY_REDIRECTS: 'Too many redirects'
  };
  if (knownErrors[code]) return knownErrors[code];
  const httpStatus = message.match(/\bHTTP\s+(\d{3})\b/i)?.[1];
  if (httpStatus) return `HTTP ${httpStatus}`;
  if (/took longer than/i.test(message)) return 'Timed out';
  if (/timeout/i.test(message)) return 'Connection timed out';
  if (/ssl|certificate/i.test(message)) return 'SSL problem';
  if (/not added|missing/i.test(message)) return 'Not found';
  if (/could not be opened|unable to open/i.test(message)) return 'Could not be reached';
  return 'Check failed';
}

function googleSheetRow(website, result) {
  const summary = result ? formatGoogleSheetStatus(result) : 'Not checked';
  return [
    website.url,
    summary === 'Site OK' ? 'Site OK' : result ? 'Issue found' : 'Not checked',
    summary === 'Site OK' || !result ? '' : summary
  ];
}

function spreadsheetIdFromUrl(input) {
  let url;
  try {
    url = new URL(String(input || ''));
  } catch {
    throw new Error('Enter a valid Google Sheets URL.');
  }
  const match = url.protocol === 'https:' && url.hostname === 'docs.google.com' && url.pathname.match(/^\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
  if (!match) throw new Error('Enter a Google Sheets URL in the format https://docs.google.com/spreadsheets/d/...');
  return match[1];
}

function spreadsheetUrlWithTab(spreadsheetId, worksheetId) {
  return `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=${worksheetId}`;
}

function currentResultsTabTitle(date = new Date()) {
  const dateParts = new Intl.DateTimeFormat('en', {
    timeZone: config.defaultTimezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const parts = Object.fromEntries(dateParts.map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function worksheetRange(sheetTitle, cells) {
  const escapedTitle = sheetTitle.replace(/'/g, "''");
  return `${encodeURIComponent(`'${escapedTitle}'`)}!${cells}`;
}

async function ensureDailyWorksheet(spreadsheetId, token, title = `Site Check ${currentResultsTabTitle()}`, headers = ['Website URL', 'Status', 'Issue']) {
  const encodedId = encodeURIComponent(spreadsheetId);
  const metadataUrl = `${sheetsApi}/${encodedId}?fields=sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)),bandedRanges(bandedRangeId,range),basicFilter)`;
  let metadata = await sheetsRequest(metadataUrl, token);
  if (title.startsWith('Site Check ')) {
    const sheetTitles = new Set((metadata.sheets || []).map(({ properties }) => properties?.title).filter(Boolean));
    const renamedTitles = new Map();
    const renameRequests = [];
    for (const { properties } of metadata.sheets || []) {
      const oldTitle = properties?.title;
      const renamedTitle = `Site Check ${oldTitle}`;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(oldTitle || '') || sheetTitles.has(renamedTitle)) continue;
      sheetTitles.add(renamedTitle);
      renamedTitles.set(oldTitle, renamedTitle);
      renameRequests.push({
        updateSheetProperties: {
          properties: { sheetId: properties.sheetId, title: renamedTitle },
          fields: 'title'
        }
      });
    }
    if (renameRequests.length) {
      await sheetsRequest(`${sheetsApi}/${encodedId}:batchUpdate`, token, {
        method: 'POST',
        body: JSON.stringify({ requests: renameRequests })
      });
      metadata.sheets = metadata.sheets.map((sheet) => ({
        ...sheet,
        properties: renamedTitles.has(sheet.properties?.title)
          ? { ...sheet.properties, title: renamedTitles.get(sheet.properties.title) }
          : sheet.properties
      }));
    }
  }
  let selectedSheet = metadata.sheets?.find(({ properties }) => properties?.title === title);
  if (!selectedSheet) {
    try {
      await sheetsRequest(`${sheetsApi}/${encodedId}:batchUpdate`, token, {
        method: 'POST',
        body: JSON.stringify({
          requests: [{
            addSheet: {
              properties: {
                title,
                gridProperties: { frozenRowCount: 1, columnCount: headers.length }
              }
            }
          }]
        })
      });
    } catch (error) {
      metadata = await sheetsRequest(metadataUrl, token);
      selectedSheet = metadata.sheets?.find(({ properties }) => properties?.title === title);
      if (!selectedSheet) throw error;
    }
    if (!selectedSheet) {
      metadata = await sheetsRequest(metadataUrl, token);
      selectedSheet = metadata.sheets?.find(({ properties }) => properties?.title === title);
    }
  }
  if (!selectedSheet?.properties?.title || selectedSheet.properties.sheetId == null) {
    throw new Error(`Could not find or create the Google Sheets tab "${title}".`);
  }
  const worksheetTitle = selectedSheet.properties.title;
  const worksheetId = selectedSheet.properties.sheetId;
  const lastColumn = columnName(headers.length);
  const headerRange = worksheetRange(worksheetTitle, `A1:${lastColumn}1`);
  await sheetsRequest(`${sheetsApi}/${encodedId}/values/${headerRange}?valueInputOption=RAW`, token, {
    method: 'PUT',
    body: JSON.stringify({ values: [headers] })
  });
  return {
    worksheetTitle,
    worksheetId,
    rowCount: selectedSheet.properties.gridProperties?.rowCount,
    bandedRanges: selectedSheet.bandedRanges || [],
    basicFilter: selectedSheet.basicFilter || null
  };
}

const trafficSheetHeaders = [
  'Website URL', 'GA4 Start Date', 'GA4 End Date', 'GA4 Sessions', 'GA4 Users',
  'GA4 New Users', 'GA4 Page Views', 'GA4 Active Users', 'GA4 Engaged Sessions', 'GA4 Events',
  'GA4 Key Events', 'GA4 Engagement Rate', 'GA4 Avg Engagement Time (seconds)', 'GA4 Realtime Users',
  'GSC Start Date', 'GSC End Date', 'GSC Clicks',
  'GSC Impressions', 'GSC CTR', 'GSC Avg Position',
  'GA4 Monthly Breakdown', 'GA4 Channels', 'GA4 Countries', 'GA4 Daily Breakdown',
  'GA4 Previous Period', 'GA4 Previous Period Daily', 'GSC Daily Breakdown', 'Errors'
];
const domainSheetHeaders = [
  'Website URL', 'Domain Check', 'Domain Issue', 'Domain', 'Registrar', 'Registered At', 'Expires At',
  'Days Until Expiry', 'Hosting Provider', 'Hosting Country', 'Hosting Network', 'IPv4', 'IPv6',
  'Nameservers', 'Mail Exchangers', 'SPF', 'SSL Issuer', 'SSL Valid From', 'SSL Valid To',
  'SSL Days Remaining', 'SSL Authorized', 'Warnings', 'Error', 'Checked At'
];
const professionalSheetNavy = { red: 0.075, green: 0.145, blue: 0.24 };
const professionalSheetTint = { red: 0.94, green: 0.96, blue: 0.98 };
const professionalSheetStyleCache = new Map();

function ensureProfessionalSheetStyle(spreadsheetId, token, worksheet, {
  designKey,
  columnCount,
  urlColumnIndex,
  centeredRanges = [],
  wrappedRanges = [],
  numberFormats = [],
  columnWidths = []
}) {
  const sheetId = worksheet.worksheetId;
  const cacheKey = `${designKey}:${spreadsheetId}:${sheetId}`;
  if (professionalSheetStyleCache.has(cacheKey)) return professionalSheetStyleCache.get(cacheKey);
  const promise = (async () => {
    const rowsEnd = Math.max(2, Math.min(config.maxWebsites + 1, worksheet.rowCount || 1000));
    const hasBanding = worksheet.bandedRanges.some(({ range }) => range?.sheetId === sheetId);
    const filterRange = worksheet.basicFilter?.range;
    const hasFilter = filterRange?.sheetId === sheetId
      && filterRange.startRowIndex === 0
      && filterRange.startColumnIndex === 0
      && filterRange.endColumnIndex === columnCount;
    const requests = [
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: rowsEnd, startColumnIndex: 0, endColumnIndex: columnCount },
          cell: { userEnteredFormat: { verticalAlignment: 'MIDDLE', textFormat: { foregroundColor: { red: 0.16, green: 0.21, blue: 0.29 }, fontFamily: 'Arial', fontSize: 10 } } },
          fields: 'userEnteredFormat(verticalAlignment,textFormat)'
        }
      },
      ...(
        urlColumnIndex == null ? [] : [{
          repeatCell: {
            range: { sheetId, startRowIndex: 1, endRowIndex: rowsEnd, startColumnIndex: urlColumnIndex, endColumnIndex: urlColumnIndex + 1 },
            cell: { userEnteredFormat: { horizontalAlignment: 'LEFT', textFormat: { foregroundColor: { red: 0.12, green: 0.34, blue: 0.67 }, underline: true } } },
            fields: 'userEnteredFormat(horizontalAlignment,textFormat(foregroundColor,underline))'
          }
        }]
      ),
      ...centeredRanges.map(([startColumnIndex, endColumnIndex]) => ({
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: rowsEnd, startColumnIndex, endColumnIndex },
          cell: { userEnteredFormat: { horizontalAlignment: 'CENTER' } },
          fields: 'userEnteredFormat(horizontalAlignment)'
        }
      })),
      ...wrappedRanges.map(([startColumnIndex, endColumnIndex]) => ({
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: rowsEnd, startColumnIndex, endColumnIndex },
          cell: { userEnteredFormat: { wrapStrategy: 'WRAP' } },
          fields: 'userEnteredFormat.wrapStrategy'
        }
      })),
      ...numberFormats.map(({ startColumnIndex, endColumnIndex, pattern }) => ({
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: rowsEnd, startColumnIndex, endColumnIndex },
          cell: { userEnteredFormat: { numberFormat: { type: 'NUMBER', pattern } } },
          fields: 'userEnteredFormat.numberFormat'
        }
      })),
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: columnCount },
          cell: {
            userEnteredFormat: {
              backgroundColor: professionalSheetNavy,
              horizontalAlignment: 'CENTER',
              verticalAlignment: 'MIDDLE',
              wrapStrategy: 'WRAP',
              borders: { bottom: { style: 'SOLID_MEDIUM', color: { red: 0.18, green: 0.72, blue: 0.66 } } },
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, fontFamily: 'Arial', fontSize: 12, bold: true }
            }
          },
          fields: 'userEnteredFormat(backgroundColor,horizontalAlignment,verticalAlignment,wrapStrategy,borders,textFormat)'
        }
      },
      {
        updateSheetProperties: {
          properties: { sheetId, gridProperties: { frozenRowCount: 1 } },
          fields: 'gridProperties.frozenRowCount'
        }
      },
      {
        updateDimensionProperties: {
          range: { sheetId, dimension: 'ROWS', startIndex: 0, endIndex: 1 },
          properties: { pixelSize: 48 },
          fields: 'pixelSize'
        }
      },
      ...columnWidths.map(({ startIndex, endIndex, pixelSize }) => ({
        updateDimensionProperties: {
          range: { sheetId, dimension: 'COLUMNS', startIndex, endIndex },
          properties: { pixelSize },
          fields: 'pixelSize'
        }
      }))
    ];
    if (!hasBanding) {
      requests.unshift({
        addBanding: {
          bandedRange: {
            range: { sheetId, startRowIndex: 0, endRowIndex: rowsEnd, startColumnIndex: 0, endColumnIndex: columnCount },
            rowProperties: {
              headerColor: professionalSheetNavy,
              firstBandColor: { red: 1, green: 1, blue: 1 },
              secondBandColor: professionalSheetTint
            }
          }
        }
      });
    }
    if (!hasFilter) {
      requests.push({
        setBasicFilter: {
          filter: { range: { sheetId, startRowIndex: 0, endRowIndex: rowsEnd, startColumnIndex: 0, endColumnIndex: columnCount } }
        }
      });
    }
    await sheetsRequest(`${sheetsApi}/${encodeURIComponent(spreadsheetId)}:batchUpdate`, token, {
      method: 'POST',
      body: JSON.stringify({ requests })
    });
  })();
  professionalSheetStyleCache.set(cacheKey, promise);
  promise.catch(() => {
    if (professionalSheetStyleCache.get(cacheKey) === promise) professionalSheetStyleCache.delete(cacheKey);
  });
  return promise;
}

function ensureSiteWorksheetStyle(spreadsheetId, token, worksheet) {
  return ensureProfessionalSheetStyle(spreadsheetId, token, worksheet, {
    designKey: 'site',
    columnCount: 3,
    urlColumnIndex: 0,
    centeredRanges: [[1, 2]],
    wrappedRanges: [[2, 3]],
    columnWidths: [
      { startIndex: 0, endIndex: 1, pixelSize: 280 },
      { startIndex: 1, endIndex: 2, pixelSize: 140 },
      { startIndex: 2, endIndex: 3, pixelSize: 520 }
    ]
  });
}

function columnName(columnNumber) {
  let number = columnNumber;
  let name = '';
  while (number > 0) {
    const remainder = (number - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    number = Math.floor((number - 1) / 26);
  }
  return name;
}

function sheetCell(value) {
  return value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : value;
}

function trafficSheetRow(website, report) {
  const analytics = report.analytics || {};
  const overview = report.analyticsOverview || {};
  const searchConsole = report.searchConsole || {};
  const errors = [
    report.analyticsError,
    report.analyticsOverviewError,
    report.analyticsComparisonError,
    report.analyticsDailyError,
    report.analyticsComparisonDailyError,
    report.analyticsRealtimeError,
    report.analytics?.realtimeError,
    report.searchConsoleError,
    report.searchConsoleOverviewError
  ].filter(Boolean).join('; ');
  return [
    website.url,
    report.analyticsStartDate,
    report.analyticsEndDate,
    analytics.sessions,
    analytics.users,
    analytics.newUsers,
    analytics.pageViews,
    analytics.activeUsers,
    analytics.engagedSessions,
    analytics.eventCount,
    analytics.keyEvents,
    analytics.engagementRate,
    analytics.averageEngagementTimePerActiveUser,
    analytics.realtimeActiveUsers,
    report.searchConsoleStartDate,
    report.searchConsoleEndDate,
    searchConsole.clicks,
    searchConsole.impressions,
    searchConsole.ctr,
    searchConsole.position,
    overview.monthly,
    overview.channels,
    overview.countries,
    report.analyticsDaily,
    report.analyticsComparison,
    report.analyticsComparisonDaily,
    report.searchConsoleDaily,
    errors
  ].map(sheetCell);
}

function storedTrafficReport(website) {
  const traffic = website.traffic || {};
  const report = traffic.customReport || {};
  return {
    ...report,
    analytics: report.analytics || traffic.analytics,
    analyticsError: report.analyticsError || traffic.analyticsError,
    analyticsStartDate: report.analyticsStartDate || traffic.analyticsStartDate || traffic.startDate,
    analyticsEndDate: report.analyticsEndDate || traffic.analyticsEndDate || traffic.endDate,
    searchConsole: report.searchConsole || traffic.searchConsole,
    searchConsoleError: report.searchConsoleError || traffic.searchConsoleError,
    searchConsoleStartDate: report.searchConsoleStartDate || traffic.searchConsoleStartDate || traffic.startDate,
    searchConsoleEndDate: report.searchConsoleEndDate || traffic.searchConsoleEndDate || traffic.endDate
  };
}

function domainSheetRow(website, result = website.domainHosting?.result, error = website.domainHosting?.error) {
  const hosting = result?.hosting || {};
  const ssl = result?.ssl || {};
  const dns = result?.dns || {};
  const issues = [...new Set((result?.warnings || []).filter(Boolean))];
  if (error && !issues.includes(error)) issues.unshift(`Check failed: ${error}`);
  if (result?.daysUntilExpiry != null) {
    if (result.daysUntilExpiry < 0) issues.push('Domain has expired');
    else if (result.daysUntilExpiry === 0) issues.push('Domain expires today');
    else if (result.daysUntilExpiry <= 30) issues.push(`Domain expires in ${result.daysUntilExpiry} days`);
  }
  if (ssl.authorized === false && !issues.some((issue) => /SSL certificate is not trusted/i.test(issue))) {
    issues.push('SSL certificate is not trusted');
  }
  if (ssl.daysRemaining != null) {
    if (ssl.daysRemaining < 0) issues.push('SSL certificate has expired');
    else if (ssl.daysRemaining === 0) issues.push('SSL certificate expires today');
    else if (ssl.daysRemaining <= 30) issues.push(`SSL certificate expires in ${ssl.daysRemaining} days`);
  }
  const statusLabels = {
    'not-checked': 'Not checked',
    pending: 'Queued',
    processing: 'Checking',
    completed: 'Checked',
    failed: 'Failed',
    cancelled: 'Cancelled'
  };
  const rawStatus = website.domainHosting?.status || 'not-checked';
  const status = statusLabels[rawStatus] || rawStatus;
  const issueSummary = issues.length
    ? issues.join('; ')
    : rawStatus === 'completed' ? 'No issues found'
      : rawStatus === 'not-checked' ? 'Not checked'
        : rawStatus === 'pending' ? 'Check queued'
          : rawStatus === 'processing' ? 'Check in progress'
            : rawStatus === 'cancelled' ? 'Check cancelled'
              : rawStatus === 'failed' ? 'Check failed' : '';
  return [
    website.url,
    status,
    issueSummary,
    result?.domain,
    result?.registrar,
    result?.registeredAt,
    result?.expiresAt,
    result?.daysUntilExpiry,
    hosting.provider,
    hosting.country,
    hosting.network,
    dns.ipv4,
    dns.ipv6,
    result?.nameservers || dns.nameservers,
    dns.mailExchangers,
    dns.spf,
    ssl.issuer,
    ssl.validFrom,
    ssl.validTo,
    ssl.daysRemaining,
    ssl.authorized,
    result?.warnings,
    error,
    result?.checkedAt || website.domainHosting?.checkedAt
  ].map(sheetCell);
}

let trafficWorksheetCache;
let domainWorksheetCache;

function ensureTrafficWorksheet(spreadsheetId, token, title) {
  const key = `${spreadsheetId}:${title}`;
  if (trafficWorksheetCache?.key === key) return trafficWorksheetCache.promise;
  const promise = (async () => {
    const encodedId = encodeURIComponent(spreadsheetId);
    const metadata = await sheetsRequest(`${sheetsApi}/${encodedId}`, token);
    const existingSheet = metadata.sheets?.find(({ properties }) => properties?.title === title);
    if (existingSheet?.properties?.sheetId != null) {
      const headerRange = worksheetRange(title, 'A1:B1');
      const headerData = await sheetsRequest(`${sheetsApi}/${encodedId}/values/${headerRange}`, token);
      const header = headerData.values?.[0] || [];
      if (header[0] === 'Website Name' && header[1] === 'Website URL') {
        await sheetsRequest(`${sheetsApi}/${encodedId}:batchUpdate`, token, {
          method: 'POST',
          body: JSON.stringify({
            requests: [{
              deleteDimension: {
                range: {
                  sheetId: existingSheet.properties.sheetId,
                  dimension: 'COLUMNS',
                  startIndex: 0,
                  endIndex: 1
                }
              }
            }]
          })
        });
      }
    }

    const worksheet = await ensureDailyWorksheet(spreadsheetId, token, title, trafficSheetHeaders);
    const sheetId = worksheet.worksheetId;
    const rowsEnd = Math.max(2, Math.min(config.maxWebsites + 1, worksheet.rowCount || 1000));
    const navy = { red: 0.075, green: 0.145, blue: 0.24 };
    const bodyTint = { red: 0.94, green: 0.96, blue: 0.98 };
    const trafficBanding = worksheet.bandedRanges.some(({ range }) => range?.sheetId === sheetId);
    const trafficFilter = worksheet.basicFilter?.range;
    const filterMatchesTable = trafficFilter?.sheetId === sheetId
      && trafficFilter.startRowIndex === 0
      && trafficFilter.startColumnIndex === 0
      && trafficFilter.endColumnIndex === trafficSheetHeaders.length;
    const requests = [
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: rowsEnd, startColumnIndex: 0, endColumnIndex: trafficSheetHeaders.length },
          cell: { userEnteredFormat: { verticalAlignment: 'MIDDLE', textFormat: { foregroundColor: { red: 0.16, green: 0.21, blue: 0.29 }, fontFamily: 'Arial', fontSize: 10 } } },
          fields: 'userEnteredFormat(verticalAlignment,textFormat)'
        }
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: rowsEnd, startColumnIndex: 0, endColumnIndex: 1 },
          cell: { userEnteredFormat: { horizontalAlignment: 'LEFT', textFormat: { foregroundColor: { red: 0.12, green: 0.34, blue: 0.67 }, underline: true } } },
          fields: 'userEnteredFormat(horizontalAlignment,textFormat(foregroundColor,underline))'
        }
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: rowsEnd, startColumnIndex: 1, endColumnIndex: 3 },
          cell: { userEnteredFormat: { horizontalAlignment: 'CENTER' } },
          fields: 'userEnteredFormat(horizontalAlignment)'
        }
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: rowsEnd, startColumnIndex: 3, endColumnIndex: 20 },
          cell: { userEnteredFormat: { horizontalAlignment: 'CENTER' } },
          fields: 'userEnteredFormat(horizontalAlignment)'
        }
      },
      ...[
        { startColumnIndex: 3, endColumnIndex: 11, pattern: '#,##0' },
        { startColumnIndex: 11, endColumnIndex: 12, pattern: '0.0%' },
        { startColumnIndex: 12, endColumnIndex: 13, pattern: '0.0' },
        { startColumnIndex: 13, endColumnIndex: 14, pattern: '#,##0' },
        { startColumnIndex: 16, endColumnIndex: 18, pattern: '#,##0' },
        { startColumnIndex: 18, endColumnIndex: 19, pattern: '0.0%' },
        { startColumnIndex: 19, endColumnIndex: 20, pattern: '0.0' }
      ].map(({ startColumnIndex, endColumnIndex, pattern }) => ({
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: rowsEnd, startColumnIndex, endColumnIndex },
          cell: { userEnteredFormat: { numberFormat: { type: 'NUMBER', pattern } } },
          fields: 'userEnteredFormat.numberFormat'
        }
      })),
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: trafficSheetHeaders.length },
          cell: {
            userEnteredFormat: {
              backgroundColor: navy,
              horizontalAlignment: 'CENTER',
              verticalAlignment: 'MIDDLE',
              wrapStrategy: 'WRAP',
              borders: { bottom: { style: 'SOLID_MEDIUM', color: { red: 0.18, green: 0.72, blue: 0.66 } } },
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, fontFamily: 'Arial', fontSize: 12, bold: true }
            }
          },
          fields: 'userEnteredFormat(backgroundColor,horizontalAlignment,verticalAlignment,wrapStrategy,borders,textFormat)'
        }
      },
      {
        updateSheetProperties: {
          properties: { sheetId, gridProperties: { frozenRowCount: 1 } },
          fields: 'gridProperties.frozenRowCount'
        }
      },
      {
        updateDimensionProperties: {
          range: { sheetId, dimension: 'ROWS', startIndex: 0, endIndex: 1 },
          properties: { pixelSize: 48 },
          fields: 'pixelSize'
        }
      },
      ...[
        { startIndex: 0, endIndex: 1, pixelSize: 250 },
        { startIndex: 1, endIndex: 3, pixelSize: 115 },
        { startIndex: 3, endIndex: 21, pixelSize: 130 },
        { startIndex: 21, endIndex: trafficSheetHeaders.length, pixelSize: 180 }
      ].map(({ startIndex, endIndex, pixelSize }) => ({
        updateDimensionProperties: {
          range: { sheetId, dimension: 'COLUMNS', startIndex, endIndex },
          properties: { pixelSize },
          fields: 'pixelSize'
        }
      }))
    ];
    if (!trafficBanding) {
      requests.unshift({
        addBanding: {
          bandedRange: {
            range: { sheetId, startRowIndex: 0, endRowIndex: rowsEnd, startColumnIndex: 0, endColumnIndex: trafficSheetHeaders.length },
            rowProperties: {
              headerColor: navy,
              firstBandColor: { red: 1, green: 1, blue: 1 },
              secondBandColor: bodyTint
            }
          }
        }
      });
    }
    if (!filterMatchesTable) {
      requests.push({
        setBasicFilter: {
          filter: { range: { sheetId, startRowIndex: 0, endRowIndex: rowsEnd, startColumnIndex: 0, endColumnIndex: trafficSheetHeaders.length } }
        }
      });
    }
    await sheetsRequest(`${sheetsApi}/${encodedId}:batchUpdate`, token, {
      method: 'POST',
      body: JSON.stringify({ requests })
    });
    return worksheet;
  })();
  trafficWorksheetCache = { key, promise };
  promise.catch(() => {
    if (trafficWorksheetCache?.promise === promise) trafficWorksheetCache = undefined;
  });
  return promise;
}

function ensureDomainWorksheet(spreadsheetId, token, title) {
  const key = `${spreadsheetId}:${title}`;
  if (domainWorksheetCache?.key === key) return domainWorksheetCache.promise;
  const promise = (async () => {
    const encodedId = encodeURIComponent(spreadsheetId);
    const metadata = await sheetsRequest(`${sheetsApi}/${encodedId}`, token);
    const existingSheet = metadata.sheets?.find(({ properties }) => properties?.title === title);
    if (existingSheet?.properties?.sheetId != null) {
      const headerRange = worksheetRange(title, 'A1:E1');
      const headerData = await sheetsRequest(`${sheetsApi}/${encodedId}/values/${headerRange}`, token);
      const header = headerData.values?.[0] || [];
      const oldHeader = header[0] === 'Website Name'
        && header[1] === 'Website URL'
        && header[2] === 'Status'
        && header[3] === 'Issue'
        && header[4] === 'Domain';
      const oldHeaderWithoutIssue = header[0] === 'Website Name'
        && header[1] === 'Website URL'
        && header[2] === 'Status'
        && header[3] === 'Domain';
      const hasSiteCheckColumns = header[0] === 'Website URL'
        && header[1] === 'Site Check Result'
        && header[2] === 'Site Check Issue'
        && header[3] === 'Domain Check'
        && header[4] === 'Domain Issue';
      if (oldHeader || oldHeaderWithoutIssue || hasSiteCheckColumns) {
        const sheetId = existingSheet.properties.sheetId;
        const requests = hasSiteCheckColumns
          ? [{
            deleteDimension: {
              range: { sheetId, dimension: 'COLUMNS', startIndex: 1, endIndex: 3 }
            }
          }]
          : [{
            deleteDimension: {
              range: { sheetId, dimension: 'COLUMNS', startIndex: 0, endIndex: 1 }
            }
          }];
        if (oldHeaderWithoutIssue) {
          requests.push({
            insertDimension: {
              range: { sheetId, dimension: 'COLUMNS', startIndex: 2, endIndex: 3 },
              inheritFromBefore: true
            }
          });
        }
        await sheetsRequest(`${sheetsApi}/${encodedId}:batchUpdate`, token, {
          method: 'POST',
          body: JSON.stringify({ requests })
        });
      }
    }
    const worksheet = await ensureDailyWorksheet(spreadsheetId, token, title, domainSheetHeaders);
    await ensureProfessionalSheetStyle(spreadsheetId, token, worksheet, {
      designKey: 'domain',
      columnCount: domainSheetHeaders.length,
      urlColumnIndex: 0,
      centeredRanges: [[1, 2], [7, 8], [19, 21]],
      wrappedRanges: [[2, 3], [21, 23]],
      numberFormats: [
        { startColumnIndex: 7, endColumnIndex: 8, pattern: '#,##0' },
        { startColumnIndex: 19, endColumnIndex: 20, pattern: '#,##0' }
      ],
      columnWidths: [
        { startIndex: 0, endIndex: 1, pixelSize: 250 },
        { startIndex: 1, endIndex: 2, pixelSize: 135 },
        { startIndex: 2, endIndex: 3, pixelSize: 360 },
        { startIndex: 3, endIndex: 5, pixelSize: 190 },
        { startIndex: 5, endIndex: 8, pixelSize: 135 },
        { startIndex: 8, endIndex: 11, pixelSize: 170 },
        { startIndex: 11, endIndex: 16, pixelSize: 190 },
        { startIndex: 16, endIndex: 21, pixelSize: 155 },
        { startIndex: 21, endIndex: 24, pixelSize: 220 }
      ]
    });
    return worksheet;
  })();
  domainWorksheetCache = { key, promise };
  promise.catch(() => {
    if (domainWorksheetCache?.promise === promise) domainWorksheetCache = undefined;
  });
  return promise;
}

function rowsForWebsites(websites, headers, rowForWebsite) {
  const orderedWebsites = [...websites].sort((first, second) => (first.sortOrder ?? 0) - (second.sortOrder ?? 0));
  const lastRow = orderedWebsites.reduce((max, website, index) => Math.max(
    max,
    Number.isInteger(website.sortOrder) && website.sortOrder >= 0 ? website.sortOrder + 2 : index + 2
  ), 1);
  const rows = Array.from({ length: lastRow }, () => Array(headers.length).fill(''));
  rows[0] = headers;
  orderedWebsites.forEach((website, index) => {
    const rowIndex = Number.isInteger(website.sortOrder) && website.sortOrder >= 0 ? website.sortOrder + 1 : index + 1;
    rows[rowIndex] = rowForWebsite(website);
  });
  return rows;
}

async function writeResultsRows(spreadsheetId, rows, token) {
  const worksheet = await ensureDailyWorksheet(spreadsheetId, token);
  const { worksheetTitle, worksheetId } = worksheet;
  const encodedId = encodeURIComponent(spreadsheetId);
  const range = (cells) => worksheetRange(worksheetTitle, cells);
  await sheetsRequest(`${sheetsApi}/${encodedId}/values/${range('A:C')}:clear`, token, { method: 'POST', body: JSON.stringify({}) });
  await sheetsRequest(`${sheetsApi}/${encodedId}/values/${range(`A1:C${rows.length}`)}?valueInputOption=RAW`, token, {
    method: 'PUT',
    body: JSON.stringify({ values: rows })
  });
  await ensureSiteWorksheetStyle(spreadsheetId, token, worksheet);
  return {
    spreadsheetUrl: spreadsheetUrlWithTab(spreadsheetId, worksheetId),
    worksheetTitle,
    worksheetId
  };
}

async function writeTrafficResultsRows(spreadsheetId, websites, token) {
  const title = `Traffic ${currentResultsTabTitle()}`;
  const { worksheetTitle, worksheetId } = await ensureTrafficWorksheet(spreadsheetId, token, title);
  const encodedId = encodeURIComponent(spreadsheetId);
  const range = (cells) => worksheetRange(worksheetTitle, cells);
  const lastColumn = columnName(trafficSheetHeaders.length);
  const rows = rowsForWebsites(websites, trafficSheetHeaders, (website) => trafficSheetRow(website, storedTrafficReport(website)));
  await sheetsRequest(`${sheetsApi}/${encodedId}/values/${range(`A:${lastColumn}`)}:clear`, token, { method: 'POST', body: JSON.stringify({}) });
  await sheetsRequest(`${sheetsApi}/${encodedId}/values/${range(`A1:${lastColumn}${rows.length}`)}?valueInputOption=RAW`, token, {
    method: 'PUT',
    body: JSON.stringify({ values: rows })
  });
  return { spreadsheetId, spreadsheetUrl: spreadsheetUrlWithTab(spreadsheetId, worksheetId), worksheetTitle, worksheetId };
}

async function writeDomainResultsRows(spreadsheetId, websites, token) {
  const title = `Domain & Hosting ${currentResultsTabTitle()}`;
  const worksheet = await ensureDomainWorksheet(spreadsheetId, token, title);
  const { worksheetTitle, worksheetId } = worksheet;
  const encodedId = encodeURIComponent(spreadsheetId);
  const range = (cells) => worksheetRange(worksheetTitle, cells);
  const lastColumn = columnName(domainSheetHeaders.length);
  const rows = rowsForWebsites(websites, domainSheetHeaders, (website) => domainSheetRow(website));
  await sheetsRequest(`${sheetsApi}/${encodedId}/values/${range(`A:${lastColumn}`)}:clear`, token, { method: 'POST', body: JSON.stringify({}) });
  await sheetsRequest(`${sheetsApi}/${encodedId}/values/${range(`A1:${lastColumn}${rows.length}`)}?valueInputOption=RAW`, token, {
    method: 'PUT',
    body: JSON.stringify({ values: rows })
  });
  return { spreadsheetUrl: spreadsheetUrlWithTab(spreadsheetId, worksheetId), worksheetTitle, worksheetId };
}

async function writeIssueCategoryRows(spreadsheetId, category, websites, token) {
  const worksheet = await ensureDailyWorksheet(spreadsheetId, token, category, SITE_ISSUE_SHEET_HEADERS);
  const encodedId = encodeURIComponent(spreadsheetId);
  const range = (cells) => worksheetRange(worksheet.worksheetTitle, cells);
  const rows = [SITE_ISSUE_SHEET_HEADERS, ...siteIssueRows(websites, category)];
  await sheetsRequest(`${sheetsApi}/${encodedId}/values/${range('A:E')}:clear`, token, {
    method: 'POST',
    body: JSON.stringify({})
  });
  await sheetsRequest(`${sheetsApi}/${encodedId}/values/${range(`A1:D${rows.length}`)}?valueInputOption=RAW`, token, {
    method: 'PUT',
    body: JSON.stringify({ values: rows })
  });
  return {
    spreadsheetUrl: spreadsheetUrlWithTab(spreadsheetId, worksheet.worksheetId),
    rows: rows.length - 1
  };
}

export async function createIssueResultsSheet() {
  const { values, token } = await connectedAccount();
  const websites = await Website.find({ active: true })
    .sort({ sortOrder: 1, _id: 1 })
    .populate('lastCheck')
    .lean();
  const spreadsheet = await sheetsRequest(sheetsApi, token, {
    method: 'POST',
    body: JSON.stringify({
      properties: { title: 'Website Monitor Issue Reports' },
      sheets: SITE_ISSUE_CATEGORIES.map((title) => ({
        properties: {
          title,
          gridProperties: {
            frozenRowCount: 1,
            rowCount: Math.max(config.maxWebsites + 1, 1000),
            columnCount: SITE_ISSUE_SHEET_HEADERS.length
          }
        }
      }))
    })
  });
  if (!spreadsheet.spreadsheetId) throw new Error('Google did not return the new issue spreadsheet ID.');
  if ([values.spreadsheetId, values.trafficOutputSpreadsheetId].includes(spreadsheet.spreadsheetId)) {
    throw new Error('Google returned a spreadsheet already used by another results destination.');
  }
  const firstSheet = spreadsheet.sheets?.find(({ properties }) => properties?.title === SITE_ISSUE_CATEGORIES[0]);
  if (!firstSheet?.properties?.sheetId && firstSheet?.properties?.sheetId !== 0) {
    throw new Error('Google did not create the issue report tabs.');
  }
  const spreadsheetUrl = spreadsheetUrlWithTab(spreadsheet.spreadsheetId, firstSheet.properties.sheetId);
  await saveSettings({
    issueSpreadsheetId: spreadsheet.spreadsheetId,
    issueSpreadsheetUrl: spreadsheetUrl,
    lastIssueSpreadsheetId: spreadsheet.spreadsheetId,
    lastIssueSpreadsheetUrl: spreadsheetUrl,
    issueSyncError: ''
  });

  try {
    for (const category of SITE_ISSUE_CATEGORIES) {
      await writeIssueCategoryRows(spreadsheet.spreadsheetId, category, websites, token);
    }
    await saveSettings({
      issueLastSyncAt: new Date().toISOString(),
      issueLastCategory: 'All categories',
      issueSheetSchemaVersion,
      issueSyncError: ''
    });
  } catch (error) {
    await saveSettings({ issueSyncError: error.message });
    throw error;
  }
  return { spreadsheetUrl, created: true };
}

export async function syncIssueCategoryToSheet(category) {
  if (!SITE_ISSUE_CATEGORIES.includes(category)) throw new Error('Choose a valid Site Check issue category.');
  const values = await readSettings();
  if (!values.issueSpreadsheetId || !values.refreshToken) {
    throw new Error('Create an independent Site Check Issues spreadsheet before syncing a category.');
  }

  try {
    const websites = await Website.find({ active: true })
      .sort({ sortOrder: 1, _id: 1 })
      .populate('lastCheck')
      .lean();
    const token = await accessToken(decryptSecret(values.refreshToken));
    const categoriesToSync = values.issueSheetSchemaVersion === issueSheetSchemaVersion
      ? [category]
      : SITE_ISSUE_CATEGORIES;
    let selectedResult;
    for (const issueCategory of categoriesToSync) {
      const result = await writeIssueCategoryRows(values.issueSpreadsheetId, issueCategory, websites, token);
      if (issueCategory === category) selectedResult = result;
    }
    await saveSettings({
      issueSpreadsheetUrl: selectedResult.spreadsheetUrl,
      lastIssueSpreadsheetUrl: selectedResult.spreadsheetUrl,
      issueLastSyncAt: new Date().toISOString(),
      issueLastCategory: categoriesToSync.length > 1 ? 'All categories' : category,
      issueSheetSchemaVersion,
      issueSyncError: ''
    });
    return { ...selectedResult, migrated: categoriesToSync.length > 1 };
  } catch (error) {
    await saveSettings({ issueSyncError: error.message });
    throw error;
  }
}

export function googleSheetsConfigured() {
  return Boolean(config.googleOAuthClientId && config.googleOAuthClientSecret);
}

export function createGoogleAuthorizationUrl(state, redirectUri = config.googleOAuthRedirectUri) {
  if (!googleSheetsConfigured() || !redirectUri) throw new Error('Google OAuth is not configured on the server.');
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', config.googleOAuthClientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/analytics.readonly https://www.googleapis.com/auth/webmasters.readonly');
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('include_granted_scopes', 'true');
  url.searchParams.set('prompt', 'select_account consent');
  url.searchParams.set('state', state);
  return url.toString();
}

export async function exchangeGoogleAuthorizationCode(code, redirectUri = config.googleOAuthRedirectUri) {
  if (!googleSheetsConfigured() || !redirectUri) throw new Error('Google OAuth is not configured on the server.');
  const response = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: config.googleOAuthClientId,
      client_secret: config.googleOAuthClientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code'
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    throw new Error(`Google authorization failed: ${data.error_description || data.error || response.statusText}`);
  }
  let refreshToken = data.refresh_token;
  if (!refreshToken) refreshToken = decryptSecret((await readSettings()).refreshToken);
  if (!refreshToken) throw new Error('Google did not provide a refresh token. Reconnect and approve offline access.');

  const userResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: `Bearer ${data.access_token}` }
  });
  const user = await userResponse.json().catch(() => ({}));
  if (!userResponse.ok || !user.email) throw new Error('Google account email could not be verified.');

  await saveSettings({ refreshToken: encryptSecret(refreshToken), email: user.email });
  cachedAccessToken = { value: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return user.email;
}

export async function googleSheetsStatus() {
  const values = await readSettings();
  let connected = Boolean(values.refreshToken && values.email);
  let connectionError = null;
  if (connected) {
    try {
      await accessToken(decryptSecret(values.refreshToken));
    } catch (error) {
      connected = false;
      connectionError = error.message;
    }
  }
  return {
    configured: googleSheetsConfigured(),
    connected,
    email: connected ? values.email : null,
    spreadsheetUrl: values.spreadsheetUrl || null,
    domainSpreadsheetUrl: values.domainSpreadsheetId === values.spreadsheetId ? values.domainSpreadsheetUrl || null : null,
    trafficSpreadsheetUrl: values.trafficOutputSpreadsheetUrl || null,
    issueSpreadsheetUrl: values.issueSpreadsheetUrl || null,
    issueSyncError: values.issueSyncError || null,
    issueLastSyncAt: values.issueLastSyncAt || null,
    issueLastCategory: values.issueLastCategory || null,
    // Results that are saved in the monitor but not yet written to the sheet.
    pending: connected && values.spreadsheetId ? await pendingSheetRowCount() : 0,
    lastSyncError: values.lastSyncError || null,
    lastSyncAt: values.lastSyncAt || null,
    trafficSyncError: values.trafficSyncError || null,
    domainSyncError: values.domainSyncError || null,
    connectionError
  };
}

export async function connectedGoogleAccessToken() {
  const values = await readSettings();
  if (!values.refreshToken) throw new Error('Connect a Google account before checking traffic.');
  return accessToken(decryptSecret(values.refreshToken));
}

async function disconnectRevokedGoogleAccount() {
  cachedAccessToken = undefined;
  await Setting.deleteMany({
    key: {
      $in: [
        'googleSheets:refreshToken',
        'googleSheets:email',
        'googleSheets:spreadsheetId',
        'googleSheets:spreadsheetUrl',
        'googleSheets:worksheetTitle',
        'googleSheets:domainSpreadsheetId',
        'googleSheets:domainSpreadsheetUrl',
        'googleSheets:trafficOutputSpreadsheetId',
        'googleSheets:trafficOutputSpreadsheetUrl',
        'googleSheets:trafficOutputWorksheetTitle',
        'googleSheets:issueSpreadsheetId',
        'googleSheets:issueSpreadsheetUrl',
        'googleSheets:lastIssueSpreadsheetId',
        'googleSheets:lastIssueSpreadsheetUrl',
        'googleSheets:issueSyncError',
        'googleSheets:issueLastSyncAt',
        'googleSheets:issueLastCategory',
        'googleSheets:issueSheetSchemaVersion'
      ]
    }
  });
}

async function connectedAccount() {
  const values = await readSettings();
  if (!values.refreshToken) throw new Error('Connect a Google account before creating a results sheet.');
  return { values, token: await accessToken(decryptSecret(values.refreshToken)) };
}

function sheetSettingKeys(scope) {
  if (scope === 'traffic') {
    return {
      spreadsheetId: 'trafficOutputSpreadsheetId',
      spreadsheetUrl: 'trafficOutputSpreadsheetUrl',
      worksheetTitle: 'trafficOutputWorksheetTitle',
      lastSpreadsheetId: 'lastTrafficOutputSpreadsheetId',
      lastSpreadsheetUrl: 'lastTrafficOutputSpreadsheetUrl'
    };
  }
  return {
    spreadsheetId: 'spreadsheetId',
    spreadsheetUrl: 'spreadsheetUrl',
    worksheetTitle: 'worksheetTitle',
    lastSpreadsheetId: 'lastSpreadsheetId',
    lastSpreadsheetUrl: 'lastSpreadsheetUrl'
  };
}

async function createSpreadsheet(token, title, worksheetTitle, columnCount) {
  return sheetsRequest(sheetsApi, token, {
    method: 'POST',
    body: JSON.stringify({
      properties: { title },
      sheets: [{
        properties: {
          title: worksheetTitle,
          gridProperties: { frozenRowCount: 1, rowCount: Math.max(config.maxWebsites + 1, 1000), columnCount }
        }
      }]
    })
  });
}

export async function createResultsSheet(websites, {
  mode = 'reuse',
  spreadsheetUrl: requestedSpreadsheetUrl = '',
  scope = 'site'
} = {}) {
  if (!['site', 'traffic'].includes(scope)) throw new Error('Choose a valid Google Sheets destination.');
  if (!websites.length && scope !== 'traffic') throw new Error('Add at least one website before creating a results sheet.');
  const { values, token } = await connectedAccount();
  if (!['reuse', 'new', 'existing'].includes(mode)) throw new Error('Choose whether to create a new sheet or use an existing sheet.');
  if (mode === 'existing' && !requestedSpreadsheetUrl) throw new Error('Paste the Google Sheets URL you want to use.');
  const keys = sheetSettingKeys(scope);
  const existingSpreadsheetId = mode === 'existing'
    ? spreadsheetIdFromUrl(requestedSpreadsheetUrl)
    : mode === 'reuse' ? values[keys.spreadsheetId] || values[keys.lastSpreadsheetId] : null;
  const otherSpreadsheetIds = scope === 'traffic'
    ? [values.spreadsheetId, values.issueSpreadsheetId]
    : [values.trafficOutputSpreadsheetId, values.issueSpreadsheetId];
  if (existingSpreadsheetId && otherSpreadsheetIds.includes(existingSpreadsheetId)) {
    throw new Error('Traffic Check and Site Check + Domain & Hosting must use separate spreadsheets.');
  }

  if (scope === 'traffic') {
    const rowsResult = existingSpreadsheetId
      ? await writeTrafficResultsRows(existingSpreadsheetId, websites, token)
      : await (async () => {
        const title = `Traffic ${currentResultsTabTitle()}`;
        const spreadsheet = await createSpreadsheet(token, 'Website Monitor Traffic Reports', title, trafficSheetHeaders.length);
        return writeTrafficResultsRows(spreadsheet.spreadsheetId, websites, token);
      })();
    await saveSettings({
      [keys.spreadsheetId]: rowsResult.spreadsheetId,
      [keys.spreadsheetUrl]: rowsResult.spreadsheetUrl,
      [keys.worksheetTitle]: rowsResult.worksheetTitle,
      [keys.lastSpreadsheetId]: rowsResult.spreadsheetId,
      [keys.lastSpreadsheetUrl]: rowsResult.spreadsheetUrl,
      trafficSyncError: ''
    });
    return { spreadsheetUrl: rowsResult.spreadsheetUrl, created: !existingSpreadsheetId };
  }

  const orderedWebsites = [...websites].sort((first, second) => first.sortOrder - second.sortOrder);
  const lastRow = orderedWebsites.reduce((max, website) => Math.max(max, Number.isInteger(website.sortOrder) && website.sortOrder >= 0 ? website.sortOrder + 2 : max), 1);
  const rows = Array.from({ length: lastRow }, () => ['', '', '']);
  rows[0] = ['Website URL', 'Status', 'Issue'];
  for (const website of orderedWebsites) {
    const rowIndex = Number.isInteger(website.sortOrder) && website.sortOrder >= 0 ? website.sortOrder + 1 : rows.length;
    rows[rowIndex] = googleSheetRow(website, website.lastCheck);
  }

  if (existingSpreadsheetId) {
    const selectedSheet = await writeResultsRows(existingSpreadsheetId, rows, token);
    const spreadsheetUrl = selectedSheet.spreadsheetUrl;
    const domainSheet = await writeDomainResultsRows(existingSpreadsheetId, websites, token);
    await saveSettings({
      spreadsheetId: existingSpreadsheetId,
      spreadsheetUrl,
      worksheetTitle: selectedSheet.worksheetTitle,
      lastSpreadsheetId: existingSpreadsheetId,
      lastSpreadsheetUrl: spreadsheetUrl,
      ...(domainSheet ? {
        domainSpreadsheetId: existingSpreadsheetId,
        domainSpreadsheetUrl: domainSheet.spreadsheetUrl
      } : {})
    });
    return { spreadsheetUrl, domainSpreadsheetUrl: domainSheet?.spreadsheetUrl || null, created: false };
  }

  const spreadsheet = await createSpreadsheet(token, 'Website Monitor Results', `Site Check ${currentResultsTabTitle()}`, 3);
  const selectedSheet = await writeResultsRows(spreadsheet.spreadsheetId, rows, token);
  const spreadsheetUrl = selectedSheet.spreadsheetUrl;
  const domainSheet = await writeDomainResultsRows(spreadsheet.spreadsheetId, websites, token);
  await saveSettings({
    spreadsheetId: spreadsheet.spreadsheetId,
    spreadsheetUrl,
    worksheetTitle: selectedSheet.worksheetTitle,
    lastSpreadsheetId: spreadsheet.spreadsheetId,
    lastSpreadsheetUrl: spreadsheetUrl,
    domainSpreadsheetId: spreadsheet.spreadsheetId,
    domainSpreadsheetUrl: domainSheet.spreadsheetUrl
  });
  return { spreadsheetUrl, domainSpreadsheetUrl: domainSheet?.spreadsheetUrl || null, created: true };
}

export async function syncWebsiteStatusToSheet(website, result) {
  const values = await readSettings();
  if (!values.spreadsheetId || !values.refreshToken) return false;
  const token = await accessToken(decryptSecret(values.refreshToken));
  const worksheet = await ensureDailyWorksheet(values.spreadsheetId, token);
  const { worksheetTitle, worksheetId } = worksheet;
  await ensureSiteWorksheetStyle(values.spreadsheetId, token, worksheet);
  if (values.worksheetTitle !== worksheetTitle) {
    const spreadsheetUrl = spreadsheetUrlWithTab(values.spreadsheetId, worksheetId);
    await saveSettings({ worksheetTitle, spreadsheetUrl, lastSpreadsheetUrl: spreadsheetUrl });
  }

  let rowNumber = Number.isInteger(website.sortOrder) && website.sortOrder >= 0 ? website.sortOrder + 2 : null;
  if (rowNumber === null) {
    const range = worksheetRange(worksheetTitle, 'A:A');
    const data = await sheetsRequest(`${sheetsApi}/${encodeURIComponent(values.spreadsheetId)}/values/${range}`, token);
    const url = normalizeUrl(website.url);
    rowNumber = (data.values || []).findIndex((row, index) => index > 0 && safeNormalizeUrl(row[0]) === url) + 1;
    if (rowNumber < 2) throw new Error(`Website row was not found in the results sheet: ${website.url}`);
  }
  const range = worksheetRange(worksheetTitle, `A${rowNumber}:C${rowNumber}`);
  await sheetsRequest(`${sheetsApi}/${encodeURIComponent(values.spreadsheetId)}/values/${range}?valueInputOption=RAW`, token, {
    method: 'PUT',
    body: JSON.stringify({ values: [googleSheetRow(website, result)] })
  });
  return true;
}

const trafficSheetSyncBatchSize = 50;
const trafficSheetSyncLeaseMs = 10 * 60 * 1000;
const trafficSheetSyncMaxBackoffMs = 60 * 60 * 1000;
let trafficSheetSyncRunning = false;

export async function queueTrafficReportToSheet(website, report, now = new Date()) {
  const values = await readSettings();
  const spreadsheetId = values.trafficOutputSpreadsheetId;
  if (!spreadsheetId || !values.refreshToken) return false;
  const identity = { website: website._id, tabTitle: `Traffic ${currentResultsTabTitle(now)}` };
  const update = {
    $set: {
      name: website.name || '',
      url: website.url,
      sortOrder: Number.isInteger(website.sortOrder) && website.sortOrder >= 0 ? website.sortOrder : null,
      report,
      queuedAt: new Date(now),
      retryAt: null,
      attempts: 0,
      lastError: ''
    },
    $inc: { generation: 1 }
  };
  try {
    await TrafficSheetSync.findOneAndUpdate(identity, update, { upsert: true, new: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
    await TrafficSheetSync.findOneAndUpdate(identity, update, { new: true });
  }
  return {
    spreadsheetUrl: values.trafficOutputSpreadsheetUrl
      || `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`
  };
}

function trafficSheetSyncClaimFilter(now, tabTitle) {
  return {
    ...(tabTitle ? { tabTitle } : {}),
    $or: [
      { status: 'queued', $or: [{ retryAt: null }, { retryAt: { $lte: now } }] },
      { status: 'sending', leaseUntil: { $lte: now } }
    ]
  };
}

async function claimTrafficSheetSyncBatch(now, limit) {
  const jobs = [];
  let tabTitle;
  for (let index = 0; index < limit; index += 1) {
    const job = await TrafficSheetSync.findOneAndUpdate(
      trafficSheetSyncClaimFilter(now, tabTitle),
      {
        $set: { status: 'sending', leaseUntil: new Date(now.getTime() + trafficSheetSyncLeaseMs), retryAt: null },
        $inc: { attempts: 1 }
      },
      { sort: { queuedAt: 1, _id: 1 }, new: true }
    );
    if (!job) break;
    const claimedJob = job.toObject ? job.toObject() : job;
    tabTitle = claimedJob.tabTitle;
    jobs.push(claimedJob);
  }
  return jobs;
}

function retryTrafficSheetSyncAt(error, attempts, now) {
  const backoffMs = Math.min(trafficSheetSyncMaxBackoffMs, 30_000 * (2 ** Math.min(attempts - 1, 7)));
  return new Date(now.getTime() + Math.max(backoffMs, Number(error.retryAfterMs) || 0));
}

async function trafficSheetBatchData(spreadsheetId, worksheetTitle, token, jobs) {
  const unordered = jobs.filter(({ sortOrder }) => !Number.isInteger(sortOrder) || sortOrder < 0);
  const rowByUrl = new Map();
  let nextAppendRow = 2;
  if (unordered.length) {
    const urlRange = worksheetRange(worksheetTitle, 'A:A');
    const existing = await sheetsRequest(`${sheetsApi}/${encodeURIComponent(spreadsheetId)}/values/${urlRange}`, token);
    const rows = existing.values || [];
    rows.forEach((row, index) => {
      if (index > 0 && row[0]) rowByUrl.set(safeNormalizeUrl(row[0]), index + 1);
    });
    nextAppendRow = Math.max(2, rows.length + 1);
  }

  const data = [];
  const orderedJobs = [...jobs].sort((first, second) => {
    const firstOrder = Number.isInteger(first.sortOrder) && first.sortOrder >= 0 ? first.sortOrder : Number.MAX_SAFE_INTEGER;
    const secondOrder = Number.isInteger(second.sortOrder) && second.sortOrder >= 0 ? second.sortOrder : Number.MAX_SAFE_INTEGER;
    return firstOrder - secondOrder || String(first._id).localeCompare(String(second._id));
  });
  for (const job of orderedJobs) {
    let rowNumber;
    if (Number.isInteger(job.sortOrder) && job.sortOrder >= 0) {
      rowNumber = job.sortOrder + 2;
    } else {
      const key = safeNormalizeUrl(job.url);
      rowNumber = rowByUrl.get(key);
      if (!rowNumber) {
        rowNumber = nextAppendRow;
        nextAppendRow += 1;
        rowByUrl.set(key, rowNumber);
      }
    }
    const lastColumn = columnName(trafficSheetHeaders.length);
    data.push({
      range: rawWorksheetRange(worksheetTitle, `A${rowNumber}:${lastColumn}${rowNumber}`),
      values: [trafficSheetRow(job, job.report)]
    });
  }
  return data;
}

function generationFilters(jobs) {
  return jobs.map(({ _id, generation }) => ({ _id, generation, status: 'sending' }));
}

function supersededGenerationFilters(jobs) {
  return jobs.map(({ _id, generation }) => ({ _id, generation: { $ne: generation }, status: 'sending' }));
}

export async function syncPendingTrafficSheetRows(now = new Date(), limit = trafficSheetSyncBatchSize) {
  if (trafficSheetSyncRunning) return { claimed: 0, synced: 0, failed: 0 };
  trafficSheetSyncRunning = true;
  try {
    const values = await readSettings();
    if (!values.trafficOutputSpreadsheetId || !values.refreshToken) return { claimed: 0, synced: 0, failed: 0 };
    const token = await accessToken(decryptSecret(values.refreshToken));
    const jobs = await claimTrafficSheetSyncBatch(new Date(now), limit);
    const summary = { claimed: jobs.length, synced: 0, failed: 0, errors: [] };
    if (!jobs.length) return summary;

    const groups = new Map();
    for (const job of jobs) {
      if (!groups.has(job.tabTitle)) groups.set(job.tabTitle, []);
      groups.get(job.tabTitle).push(job);
    }
    let latestSpreadsheetUrl = '';
    let lastError = '';
    for (const [tabTitle, group] of groups) {
      try {
        const worksheet = await ensureTrafficWorksheet(values.trafficOutputSpreadsheetId, token, tabTitle);
        const data = await trafficSheetBatchData(values.trafficOutputSpreadsheetId, worksheet.worksheetTitle, token, group);
        await sheetsRequest(`${sheetsApi}/${encodeURIComponent(values.trafficOutputSpreadsheetId)}/values:batchUpdate`, token, {
          method: 'POST',
          body: JSON.stringify({ valueInputOption: 'RAW', data })
        });
        latestSpreadsheetUrl = spreadsheetUrlWithTab(values.trafficOutputSpreadsheetId, worksheet.worksheetId);
        await saveSettings({ trafficOutputSpreadsheetUrl: latestSpreadsheetUrl });
        await TrafficSheetSync.deleteMany({ $or: generationFilters(group) });
        await TrafficSheetSync.updateMany(
          { $or: supersededGenerationFilters(group) },
          { $set: { status: 'queued', retryAt: null, leaseUntil: null } }
        );
        summary.synced += group.length;
      } catch (error) {
        lastError = error.message || String(error);
        const retryAt = retryTrafficSheetSyncAt(error, Math.max(...group.map(({ attempts }) => attempts || 1)), new Date(now));
        await TrafficSheetSync.updateMany(
          { $or: generationFilters(group) },
          { $set: { status: 'queued', retryAt, leaseUntil: null, lastError: lastError.slice(0, 2000) } }
        );
        await TrafficSheetSync.updateMany(
          { $or: supersededGenerationFilters(group) },
          { $set: { status: 'queued', retryAt, leaseUntil: null, lastError: lastError.slice(0, 2000) } }
        );
        summary.failed += group.length;
        summary.errors.push({ tabTitle, count: group.length, error: lastError });
      }
    }
    await saveSettings({ trafficSyncError: lastError });
    return summary;
  } finally {
    trafficSheetSyncRunning = false;
  }
}

export async function syncDomainHostingToSheet(website, result, error = '') {
  const values = await readSettings();
  if (!values.spreadsheetId || !values.refreshToken) return false;
  try {
    const token = await accessToken(decryptSecret(values.refreshToken));
    const title = `Domain & Hosting ${currentResultsTabTitle()}`;
    const { worksheetTitle, worksheetId } = await ensureDomainWorksheet(values.spreadsheetId, token, title);
    let rowNumber = Number.isInteger(website.sortOrder) && website.sortOrder >= 0 ? website.sortOrder + 2 : null;
    if (rowNumber === null) {
      const range = worksheetRange(worksheetTitle, 'A:A');
      const data = await sheetsRequest(`${sheetsApi}/${encodeURIComponent(values.spreadsheetId)}/values/${range}`, token);
      const url = normalizeUrl(website.url);
      rowNumber = (data.values || []).findIndex((row, index) => index > 0 && safeNormalizeUrl(row[0]) === url) + 1;
      if (rowNumber < 2) rowNumber = (data.values || []).length + 1;
    }
    const updatedWebsite = {
      ...website,
      domainHosting: {
        ...website.domainHosting,
        status: error ? 'failed' : 'completed',
        result: result || website.domainHosting?.result,
        error: error || ''
      }
    };
    const range = worksheetRange(worksheetTitle, `B${rowNumber}:${columnName(domainSheetHeaders.length)}${rowNumber}`);
    await sheetsRequest(`${sheetsApi}/${encodeURIComponent(values.spreadsheetId)}/values/${range}?valueInputOption=RAW`, token, {
      method: 'PUT',
      body: JSON.stringify({ values: [domainSheetRow(updatedWebsite, result || updatedWebsite.domainHosting.result, error).slice(1)] })
    });
    const domainSpreadsheetUrl = spreadsheetUrlWithTab(values.spreadsheetId, worksheetId);
    await saveSettings({
      domainSpreadsheetId: values.spreadsheetId,
      domainSpreadsheetUrl,
      domainSyncError: ''
    });
    return domainSpreadsheetUrl;
  } catch (syncError) {
    await saveSettings({ domainSyncError: syncError.message });
    throw syncError;
  }
}

export async function syncDomainResultsToSheet() {
  const values = await readSettings();
  if (!values.spreadsheetId || !values.refreshToken) {
    throw new Error('Configure the Site Check + Domain & Hosting spreadsheet before syncing domain results.');
  }
  try {
    const token = await accessToken(decryptSecret(values.refreshToken));
    const websites = await Website.find()
      .populate('lastCheck')
      .sort({ sortOrder: 1, _id: 1 })
      .limit(config.maxWebsites)
      .lean();
    const domainSheet = await writeDomainResultsRows(values.spreadsheetId, websites, token);
    await saveSettings({
      domainSpreadsheetId: values.spreadsheetId,
      domainSpreadsheetUrl: domainSheet.spreadsheetUrl,
      domainSyncError: ''
    });
    return { spreadsheetUrl: domainSheet.spreadsheetUrl, rows: websites.length };
  } catch (error) {
    await saveSettings({ domainSyncError: error.message });
    throw error;
  }
}

// A website is waiting for the sheet while its latest check differs from the check already written there.
const pendingSheetFilter = { lastCheck: { $ne: null }, sortOrder: { $type: 'number' }, $expr: { $ne: ['$lastCheck', '$sheetSyncedCheck'] } };
let sheetSyncRunning = false;
let sheetSyncPausedUntil = 0;

export function pendingSheetRowCount() {
  return Website.countDocuments(pendingSheetFilter);
}

function rawWorksheetRange(sheetTitle, cells) {
  return `'${sheetTitle.replace(/'/g, "''")}'!${cells}`;
}

// Writes every waiting result to the sheet in one request per batch. Nothing is lost when Google is slow or unreachable:
// the websites simply stay "waiting" and the next run of this function sends them again.
export async function syncPendingSheetRows({ force = false, batchSize = 100, maxBatches = 1 } = {}) {
  if (sheetSyncRunning) return { synced: 0, busy: true };
  if (!force && Date.now() < sheetSyncPausedUntil) return { synced: 0, waiting: true };
  sheetSyncRunning = true;
  let synced = 0;
  try {
    const values = await readSettings();
    if (!values.spreadsheetId || !values.refreshToken) return { synced: 0 };
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const websites = await Website.find(pendingSheetFilter).sort({ sortOrder: 1, _id: 1 }).limit(batchSize).select('url sortOrder lastCheck').lean();
      if (!websites.length) break;
      const checks = await Check.find({ _id: { $in: websites.map((website) => website.lastCheck) } }).lean();
      const checkById = new Map(checks.map((check) => [String(check._id), check]));
      const writable = websites.filter((website) => checkById.has(String(website.lastCheck)));
      if (writable.length) {
        const token = await accessToken(decryptSecret(values.refreshToken));
        const { worksheetTitle, worksheetId } = await ensureDailyWorksheet(values.spreadsheetId, token);
        if (values.worksheetTitle !== worksheetTitle) {
          const spreadsheetUrl = spreadsheetUrlWithTab(values.spreadsheetId, worksheetId);
          await saveSettings({ worksheetTitle, spreadsheetUrl, lastSpreadsheetUrl: spreadsheetUrl });
          values.worksheetTitle = worksheetTitle;
        }
        await sheetsRequest(`${sheetsApi}/${encodeURIComponent(values.spreadsheetId)}/values:batchUpdate`, token, {
          method: 'POST',
          body: JSON.stringify({
            valueInputOption: 'RAW',
            data: writable.map((website) => ({
              range: rawWorksheetRange(worksheetTitle, `A${website.sortOrder + 2}:C${website.sortOrder + 2}`),
              values: [googleSheetRow(website, checkById.get(String(website.lastCheck)))]
            }))
          })
        });
      }
      // Websites whose check no longer exists have nothing to write, so they are marked as done too. Only the exact check that was sent is marked, so a newer result is never skipped.
      await Website.bulkWrite(websites.map((website) => ({
        updateOne: { filter: { _id: website._id, lastCheck: website.lastCheck }, update: { $set: { sheetSyncedCheck: website.lastCheck } } }
      })));
      synced += writable.length;
      if (websites.length < batchSize) break;
    }
    await saveSettings({ lastSyncAt: new Date().toISOString(), lastSyncError: '' });
    return { synced };
  } catch (error) {
    sheetSyncPausedUntil = Date.now() + 30_000;
    await saveSettings({ lastSyncError: error.message }).catch(() => {});
    throw error;
  } finally {
    sheetSyncRunning = false;
  }
}

export async function disableGoogleSheetSync(scope = 'site') {
  if (scope === 'issues') {
    const values = await readSettings();
    if (values.issueSpreadsheetId && values.issueSpreadsheetUrl) {
      await saveSettings({
        lastIssueSpreadsheetId: values.issueSpreadsheetId,
        lastIssueSpreadsheetUrl: values.issueSpreadsheetUrl
      });
    }
    await Setting.deleteMany({
      key: {
        $in: [
          'googleSheets:issueSpreadsheetId',
          'googleSheets:issueSpreadsheetUrl',
          'googleSheets:issueSyncError',
          'googleSheets:issueLastSyncAt',
          'googleSheets:issueLastCategory',
          'googleSheets:issueSheetSchemaVersion'
        ]
      }
    });
    return;
  }
  const keys = sheetSettingKeys(scope);
  const values = await readSettings();
  if (values[keys.spreadsheetId] && values[keys.spreadsheetUrl]) {
    await saveSettings({
      [keys.lastSpreadsheetId]: values[keys.spreadsheetId],
      [keys.lastSpreadsheetUrl]: values[keys.spreadsheetUrl]
    });
  }
  const removeKeys = [
    `googleSheets:${keys.spreadsheetId}`,
    `googleSheets:${keys.spreadsheetUrl}`,
    `googleSheets:${keys.worksheetTitle}`
  ];
  if (scope === 'traffic') {
    removeKeys.push('googleSheets:trafficSyncError');
    await TrafficSheetSync.deleteMany({});
  } else {
    removeKeys.push('googleSheets:domainSpreadsheetId', 'googleSheets:domainSpreadsheetUrl', 'googleSheets:domainSyncError');
  }
  await Setting.deleteMany({ key: { $in: removeKeys } });
}

function safeNormalizeUrl(value) {
  try {
    return normalizeUrl(value);
  } catch {
    return '';
  }
}