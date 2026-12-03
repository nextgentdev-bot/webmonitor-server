import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from './config.js';
import { Setting } from './models.js';
import { createGoogleAuthorizationUrl, createResultsSheet, disableGoogleSheetSync, exchangeGoogleAuthorizationCode, formatGoogleSheetStatus, syncDomainHostingToSheet, syncTrafficReportToSheet, syncWebsiteStatusToSheet } from './google-sheets.js';

const homepage = { statusCode: 200, sslValid: true, blank: false, timedOut: false };

test('healthy checks and slow-only warnings show Site OK', () => {
  const workingNavigation = {
    desktop: { contact: { status: 'working' }, news: { status: 'working' } },
    mobile: { contact: { status: 'working' }, news: { status: 'working' } }
  };
  assert.equal(formatGoogleSheetStatus({ homepage, ...workingNavigation }), 'Site OK');
  assert.equal(formatGoogleSheetStatus({
    homepage,
    ...workingNavigation,
    issues: ['Main website is slow (9000 ms).']
  }), 'Site OK');
});

test('contact, news and homepage failures are summarized in the sheet', () => {
  assert.equal(formatGoogleSheetStatus({
    homepage,
    desktop: { contact: { status: 'missing' }, news: { status: 'error', statusCode: 404 } },
    mobile: { contact: { status: 'working' }, news: { status: 'skipped' } }
  }), 'Desktop Contact: Not found; Desktop News: HTTP 404');
  assert.equal(formatGoogleSheetStatus({
    homepage: { statusCode: null, sslValid: true, error: 'page.goto: net::ERR_CONNECTION_REFUSED' }
  }), 'Homepage: Connection refused');
  assert.equal(formatGoogleSheetStatus({
    homepage: { statusCode: 200, suspended: true },
    pausedChecks: ['homepage']
  }), 'Homepage: Account suspended');
});

test('builds a Google OAuth URL with the registered redirect URI and private sheet scopes', () => {
  const previousId = config.googleOAuthClientId;
  const previousSecret = config.googleOAuthClientSecret;
  const previousRedirect = config.googleOAuthRedirectUri;
  config.googleOAuthClientId = 'client-id';
  config.googleOAuthClientSecret = 'client-secret';
  config.googleOAuthRedirectUri = 'https://api.example.com/api/google-sheets/oauth/callback';
  try {
    const authorization = new URL(createGoogleAuthorizationUrl('signed-state'));
    assert.equal(authorization.origin, 'https://accounts.google.com');
    assert.equal(authorization.searchParams.get('client_id'), 'client-id');
    assert.equal(authorization.searchParams.get('redirect_uri'), config.googleOAuthRedirectUri);
    assert.equal(authorization.searchParams.get('state'), 'signed-state');
    assert.match(authorization.searchParams.get('scope'), /spreadsheets/);
    assert.match(authorization.searchParams.get('scope'), /drive\.file/);
    assert.match(authorization.searchParams.get('scope'), /analytics\.readonly/);
    assert.match(authorization.searchParams.get('scope'), /webmasters\.readonly/);
  } finally {
    config.googleOAuthClientId = previousId;
    config.googleOAuthClientSecret = previousSecret;
    config.googleOAuthRedirectUri = previousRedirect;
  }
});

test('creates a results sheet and updates completed check rows', async () => {
  const previousConfig = {
    clientId: config.googleOAuthClientId,
    clientSecret: config.googleOAuthClientSecret,
    redirectUri: config.googleOAuthRedirectUri,
    defaultTimezone: config.defaultTimezone
  };
  const previousFetch = globalThis.fetch;
  const previousFind = Setting.find;
  const previousFindOneAndUpdate = Setting.findOneAndUpdate;
  const previousDeleteMany = Setting.deleteMany;
  const storedSettings = new Map();
  const sheetWrites = [];
  const sheetClears = [];
  let spreadsheetCreates = 0;
  let trafficSpreadsheetCreates = 0;
  let dateTabTitle = '';
  let dateTabSheetId = 9;
  let hasDateTab = false;
  const dateParts = new Intl.DateTimeFormat('en', {
    timeZone: 'UTC',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const dateValues = Object.fromEntries(dateParts.map(({ type, value }) => [type, value]));
  let trafficTabTitle = `Traffic ${dateValues.year}-${dateValues.month}-${dateValues.day}`;
  let hasTrafficTab = true;
  let domainTabTitle = '';
  let hasDomainTab = false;
  let hasSeparateTrafficSheet = true;
  let legacyTrafficNameColumnRemoved = false;
  let trafficFormattingRequests = [];
  const dateTabAddRequests = [];
  config.googleOAuthClientId = 'client-id';
  config.googleOAuthClientSecret = 'client-secret';
  config.googleOAuthRedirectUri = 'https://api.example.com/api/google-sheets/oauth/callback';
  config.defaultTimezone = 'UTC';
  Setting.findOneAndUpdate = async (filter, update) => storedSettings.set(filter.key, update.value);
  Setting.find = () => ({ lean: async () => [...storedSettings].map(([key, value]) => ({ key, value })) });
  Setting.deleteMany = async ({ key }) => {
    for (const settingKey of key.$in) storedSettings.delete(settingKey);
  };
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    if (url === 'https://oauth2.googleapis.com/token') {
      return {
        ok: true,
        status: 200,
        json: async () => String(options.body).includes('authorization_code')
          ? { access_token: 'google-access-token', refresh_token: 'google-refresh-token', expires_in: 3600 }
          : { access_token: 'google-refreshed-token', expires_in: 3600 }
      };
    }
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return { ok: true, status: 200, json: async () => ({ email: 'owner@example.com' }) };
    }
    if (url === 'https://sheets.googleapis.com/v4/spreadsheets' && options.method === 'POST') {
      const request = JSON.parse(options.body);
      if (request.properties.title === 'Website Monitor Traffic Reports') {
        trafficSpreadsheetCreates += 1;
        trafficTabTitle = request.sheets[0].properties.title;
        hasTrafficTab = true;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            spreadsheetId: 'created-traffic-sheet',
            spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/created-traffic-sheet/edit',
            sheets: [{ properties: { sheetId: 0, title: trafficTabTitle } }]
          })
        };
      }
      spreadsheetCreates += 1;
      dateTabTitle = request.sheets[0].properties.title;
      hasDateTab = true;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          spreadsheetId: 'created-sheet',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/created-sheet/edit',
          sheets: [
            { properties: { sheetId: 0, title: dateTabTitle } },
            ...(hasTrafficTab ? [{ properties: { sheetId: 1, title: trafficTabTitle } }] : [])
          ]
        })
      };
    }
    if (url === 'https://sheets.googleapis.com/v4/spreadsheets/created-sheet:batchUpdate') {
      const request = JSON.parse(options.body).requests[0];
      if (request.addSheet) {
        trafficTabTitle = request.addSheet.properties.title;
        hasTrafficTab = true;
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (url === 'https://sheets.googleapis.com/v4/spreadsheets/traffic-sheet' || url.startsWith('https://sheets.googleapis.com/v4/spreadsheets/traffic-sheet?fields=')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          spreadsheetId: 'traffic-sheet',
          sheets: hasTrafficTab ? [{ properties: { sheetId: 1, title: trafficTabTitle } }] : []
        })
      };
    }
    if (url === 'https://sheets.googleapis.com/v4/spreadsheets/traffic-sheet:batchUpdate') {
      const requests = JSON.parse(options.body).requests;
      if (requests.some((request) => request.deleteDimension)) legacyTrafficNameColumnRemoved = true;
      if (requests.some((request) => request.repeatCell?.cell?.userEnteredFormat?.textFormat?.fontSize === 12)) {
        trafficFormattingRequests = requests;
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (url === 'https://sheets.googleapis.com/v4/spreadsheets/created-traffic-sheet' || url.startsWith('https://sheets.googleapis.com/v4/spreadsheets/created-traffic-sheet?fields=')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          spreadsheetId: 'created-traffic-sheet',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/created-traffic-sheet/edit',
          sheets: [{ properties: { sheetId: 0, title: trafficTabTitle } }]
        })
      };
    }
    if (url === 'https://sheets.googleapis.com/v4/spreadsheets/created-sheet' || url.startsWith('https://sheets.googleapis.com/v4/spreadsheets/created-sheet?fields=')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          spreadsheetId: 'created-sheet',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/created-sheet/edit',
          sheets: [
            { properties: { sheetId: 0, title: dateTabTitle } },
            ...(hasTrafficTab ? [{ properties: { sheetId: 1, title: trafficTabTitle } }] : [])
          ]
        })
      };
    }
    if (url === 'https://sheets.googleapis.com/v4/spreadsheets/existing-sheet' || url.startsWith('https://sheets.googleapis.com/v4/spreadsheets/existing-sheet?fields=')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          spreadsheetId: 'existing-sheet',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/existing-sheet/edit',
          sheets: [
            { properties: { sheetId: 5, title: 'Personal notes' } },
            ...(hasDateTab ? [{ properties: { sheetId: dateTabSheetId, title: dateTabTitle } }] : []),
            ...(hasDomainTab ? [{ properties: { sheetId: 10, title: domainTabTitle } }] : [])
          ]
        })
      };
    }
    if (url === 'https://sheets.googleapis.com/v4/spreadsheets/existing-sheet:batchUpdate') {
      const request = JSON.parse(options.body).requests[0];
      if (request.addSheet) {
        const title = request.addSheet.properties.title;
        if (title.startsWith('Domain & Hosting ')) {
          domainTabTitle = title;
          hasDomainTab = true;
        } else {
          dateTabAddRequests.push(title);
          dateTabTitle = title;
          hasDateTab = true;
        }
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (url.includes('/values/') && (!options.method || options.method === 'GET')) {
      if (url.startsWith('https://sheets.googleapis.com/v4/spreadsheets/traffic-sheet/values/') && url.includes('A1:B1')) {
        return { ok: true, status: 200, json: async () => ({ values: [['Website Name', 'Website URL']] }) };
      }
      return { ok: true, status: 200, json: async () => ({ values: [] }) };
    }
    if (url.includes('/values/') && url.endsWith(':clear')) {
      sheetClears.push(url);
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (url.includes(':batchUpdate')) return { ok: true, status: 200, json: async () => ({}) };
    if (url.includes('/values/')) {
      sheetWrites.push({ url, method: options.method, body: JSON.parse(options.body) });
      return { ok: true, status: 200, json: async () => ({}) };
    }
    throw new Error(`Unexpected Google API request: ${url}`);
  };

  try {
    await exchangeGoogleAuthorizationCode('authorization-code');
    await assert.rejects(createResultsSheet([]), /Add at least one website before creating a results sheet/);
    assert.equal(spreadsheetCreates, 0);

    const created = await createResultsSheet([{
      name: 'Example',
      url: 'https://example.com',
      sortOrder: 0,
      lastCheck: {
        homepage,
        desktop: { contact: { status: 'working' }, news: { status: 'working' } },
        mobile: { contact: { status: 'working' }, news: { status: 'working' } }
      }
    }]);
    assert.equal(created.created, true);
    assert.equal(created.spreadsheetUrl, `https://docs.google.com/spreadsheets/d/created-sheet/edit#gid=0`);
    assert.match(dateTabTitle, /^\d{4}-\d{2}-\d{2}$/);
    assert.deepEqual(sheetWrites[1].body.values, [
      ['Website URL', 'Status', 'Issue'],
      ['https://example.com', 'Site OK', '']
    ]);

    await syncWebsiteStatusToSheet({ name: 'Example', url: 'https://example.com', sortOrder: 0 }, {
      homepage,
      desktop: { contact: { status: 'missing' } },
      mobile: {}
    });
    assert.match(sheetWrites[3].url, new RegExp(`'${dateTabTitle}'!A2:C2`));
    assert.deepEqual(sheetWrites[3].body.values, [['https://example.com', 'Issue found', 'Desktop Contact: Not found']]);

    const trafficSheet = await createResultsSheet([{
      name: 'Example',
      url: 'https://example.com',
      sortOrder: 0,
      traffic: {}
    }], {
      scope: 'traffic',
      mode: 'existing',
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/traffic-sheet/edit'
    });
    assert.equal(trafficSheet.created, false);
    assert.equal(storedSettings.get('googleSheets:trafficOutputSpreadsheetId'), 'traffic-sheet');
    assert.ok(hasSeparateTrafficSheet);
    await assert.rejects(createResultsSheet([{
      name: 'Example',
      url: 'https://example.com',
      sortOrder: 0
    }], {
      scope: 'site',
      mode: 'existing',
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/traffic-sheet/edit'
    }), /must use separate spreadsheets/);

    const syncedTrafficReport = await syncTrafficReportToSheet({
      name: 'Example',
      url: 'https://example.com',
      sortOrder: 0
    }, {
      analyticsStartDate: '2024-04-01',
      analyticsEndDate: '2024-04-30',
      analytics: { sessions: 12, users: 8, pageViews: 30, engagementRate: 0.75 },
      analyticsOverview: { channels: [{ name: 'Organic Search', sessions: 10 }] },
      searchConsoleStartDate: '2024-04-01',
      searchConsoleEndDate: '2024-04-30',
      searchConsole: { clicks: 4, impressions: 20, ctr: 0.2, position: 3 },
      searchConsoleError: 'Partial data'
    });
    assert.equal(syncedTrafficReport, 'https://docs.google.com/spreadsheets/d/traffic-sheet/edit#gid=1');
    assert.equal(storedSettings.get('googleSheets:trafficOutputSpreadsheetUrl'), syncedTrafficReport);
    assert.match(trafficTabTitle, /^Traffic \d{4}-\d{2}-\d{2}$/);
    assert.equal(legacyTrafficNameColumnRemoved, true);
    assert.equal(sheetWrites[4].body.values[0].length, 28);
    assert.equal(sheetWrites[4].body.values[0][0], 'Website URL');
    assert.deepEqual(sheetWrites[4].body.values[0].slice(14, 20), [
      'GSC Start Date', 'GSC End Date', 'GSC Clicks', 'GSC Impressions', 'GSC CTR', 'GSC Avg Position'
    ]);
    assert.deepEqual(trafficFormattingRequests.find((request) => request.repeatCell?.range?.startRowIndex === 0)?.repeatCell.cell.userEnteredFormat.textFormat, {
      foregroundColor: { red: 1, green: 1, blue: 1 },
      fontFamily: 'Arial',
      fontSize: 12,
      bold: true
    });
    assert.ok(trafficFormattingRequests.some((request) => request.addBanding));
    assert.ok(trafficFormattingRequests.some((request) => request.setBasicFilter));
    assert.ok(trafficFormattingRequests.some((request) => request.repeatCell?.cell?.userEnteredFormat?.numberFormat?.pattern === '#,##0'));
    assert.match(sheetWrites[6].url, new RegExp(`'${trafficTabTitle.replace(' ', '%20')}'!A2:AB2`));
    assert.deepEqual(sheetWrites[6].body.values, [[
      'https://example.com', '2024-04-01', '2024-04-30', 12, 8, '', 30, '', '', '', '',
      0.75, '', '', '2024-04-01', '2024-04-30', 4, 20, 0.2, 3, '', '[{"name":"Organic Search","sessions":10}]',
      '', '', '', '', '', 'Partial data'
    ]]);

    const updated = await createResultsSheet([{
      name: 'Example',
      url: 'https://example.com',
      sortOrder: 0,
      lastCheck: { homepage, desktop: { contact: { status: 'missing' } }, mobile: {} }
    }]);
    assert.equal(updated.created, false);
    assert.equal(updated.spreadsheetUrl, created.spreadsheetUrl);
    assert.equal(spreadsheetCreates, 1);
    assert.equal(sheetClears.length, 3);
    assert.deepEqual(sheetWrites[8].body.values, [
      ['Website URL', 'Status', 'Issue'],
      ['https://example.com', 'Issue found', 'Desktop Contact: Not found']
    ]);

    hasDateTab = false;
    const selectedExisting = await createResultsSheet([{
      name: 'Example',
      url: 'https://example.com',
      sortOrder: 0,
      lastCheck: { homepage, desktop: { contact: { status: 'working' } }, mobile: {} }
    }], {
      mode: 'existing',
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/existing-sheet/edit#gid=5'
    });
    assert.equal(selectedExisting.created, false);
    assert.equal(selectedExisting.spreadsheetUrl, `https://docs.google.com/spreadsheets/d/existing-sheet/edit#gid=${dateTabSheetId}`);
    assert.deepEqual(dateTabAddRequests, [dateTabTitle]);
    assert.deepEqual(sheetWrites[10].body.values, [
      ['Website URL', 'Status', 'Issue'],
      ['https://example.com', 'Site OK', '']
    ]);

    await syncWebsiteStatusToSheet({ name: 'Example', url: 'https://example.com', sortOrder: 0 }, {
      homepage,
      desktop: { contact: { status: 'missing' } },
      mobile: {}
    });
    assert.match(sheetWrites[12].url, new RegExp(`spreadsheets/existing-sheet/values/'${dateTabTitle}'!A2:C2`));
    assert.deepEqual(sheetWrites[12].body.values, [['https://example.com', 'Issue found', 'Desktop Contact: Not found']]);

    const domainSheetUrl = await syncDomainHostingToSheet({
      name: 'Example',
      url: 'https://example.com',
      sortOrder: 0,
      domainHosting: { status: 'processing' }
    }, {
      domain: 'example.com',
      registrar: 'Example Registrar',
      registeredAt: '2020-01-01T00:00:00.000Z',
      expiresAt: '2030-01-01T00:00:00.000Z',
      daysUntilExpiry: 1460,
      hosting: { provider: 'Example Host', country: 'US', network: 'AS123' },
      dns: { ipv4: ['203.0.113.1'], ipv6: [], nameservers: ['ns1.example.com'], mailExchangers: [], spf: null },
      nameservers: ['ns1.example.com'],
      ssl: { issuer: 'Example CA', validFrom: '2024-01-01', validTo: '2025-01-01', daysRemaining: 30, authorized: true },
      warnings: [],
      checkedAt: '2024-04-30T00:00:00.000Z'
    });
    assert.equal(domainSheetUrl, 'https://docs.google.com/spreadsheets/d/existing-sheet/edit#gid=10');
    assert.equal(storedSettings.get('googleSheets:domainSpreadsheetId'), 'existing-sheet');
    assert.equal(sheetWrites[14].body.values[0][8], 'Example Host');
    assert.equal(sheetWrites[14].body.values[0][22], '');

    await disableGoogleSheetSync();
    const recreatedSync = await createResultsSheet([{
      name: 'Example',
      url: 'https://example.com',
      sortOrder: 0,
      lastCheck: { homepage, desktop: { contact: { status: 'working' } }, mobile: {} }
    }]);
    assert.equal(recreatedSync.created, false);
    assert.equal(recreatedSync.spreadsheetUrl, selectedExisting.spreadsheetUrl);
    assert.equal(spreadsheetCreates, 1);

    const newTrafficSheet = await createResultsSheet([], { scope: 'traffic', mode: 'new' });
    assert.equal(newTrafficSheet.created, true);
    assert.equal(newTrafficSheet.spreadsheetUrl, 'https://docs.google.com/spreadsheets/d/created-traffic-sheet/edit#gid=0');
    assert.equal(trafficSpreadsheetCreates, 1);
    assert.ok(storedSettings.has('googleSheets:spreadsheetId'));

    await disableGoogleSheetSync('traffic');
    assert.equal(storedSettings.has('googleSheets:trafficOutputSpreadsheetId'), false);
    assert.equal(storedSettings.get('googleSheets:lastTrafficOutputSpreadsheetId'), 'created-traffic-sheet');
    assert.ok(storedSettings.has('googleSheets:spreadsheetId'));

    const reusedTrafficSheet = await createResultsSheet([], { scope: 'traffic', mode: 'reuse' });
    assert.equal(reusedTrafficSheet.created, false);
    assert.equal(reusedTrafficSheet.spreadsheetUrl, newTrafficSheet.spreadsheetUrl);
    assert.equal(trafficSpreadsheetCreates, 1);

    await disableGoogleSheetSync('site');
    assert.equal(storedSettings.has('googleSheets:spreadsheetId'), false);
    assert.ok(storedSettings.has('googleSheets:trafficOutputSpreadsheetId'));
    assert.equal(storedSettings.get('googleSheets:lastSpreadsheetId'), 'existing-sheet');
  } finally {
    config.googleOAuthClientId = previousConfig.clientId;
    config.googleOAuthClientSecret = previousConfig.clientSecret;
    config.googleOAuthRedirectUri = previousConfig.redirectUri;
    config.defaultTimezone = previousConfig.defaultTimezone;
    globalThis.fetch = previousFetch;
    Setting.find = previousFind;
    Setting.findOneAndUpdate = previousFindOneAndUpdate;
    Setting.deleteMany = previousDeleteMany;
  }
});
