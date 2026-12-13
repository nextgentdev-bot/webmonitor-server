import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from './config.js';
import { Setting, TrafficSheetSync, Website } from './models.js';
import { createGoogleAuthorizationUrl, createIssueResultsSheet, createResultsSheet, disableGoogleSheetSync, exchangeGoogleAuthorizationCode, formatGoogleSheetStatus, queueTrafficReportToSheet, syncDomainHostingToSheet, syncDomainResultsToSheet, syncIssueCategoryToSheet, syncPendingTrafficSheetRows, syncWebsiteStatusToSheet } from './google-sheets.js';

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
    assert.equal(authorization.searchParams.get('prompt'), 'select_account consent');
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
  const previousWebsiteFind = Website.find;
  const previousTrafficSheetSync = {
    findOneAndUpdate: TrafficSheetSync.findOneAndUpdate,
    deleteMany: TrafficSheetSync.deleteMany,
    updateMany: TrafficSheetSync.updateMany
  };
  const storedSettings = new Map();
  const trafficSyncJobs = [];
  let nextTrafficSyncJobId = 1;
  const sheetWrites = [];
  const trafficBatchWrites = [];
  let failTrafficBatchWrite = false;
  const findSheetWrite = (predicate) => sheetWrites.find(predicate);
  const sheetClears = [];
  const professionalFormattingRequests = [];
  let spreadsheetCreates = 0;
  let trafficSpreadsheetCreates = 0;
  let issueSpreadsheetCreates = 0;
  let dateTabTitle = '';
  let dateTabSheetId = 9;
  let dateTabRenamed = false;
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
  let domainRowsForSync = [];
  let domainSiteColumnsRemoved = false;
  let hasSeparateTrafficSheet = true;
  let legacyTrafficNameColumnRemoved = false;
  let trafficFormattingRequests = [];
  let includeUnorderedTrafficRows = false;
  const dateTabAddRequests = [];
  config.googleOAuthClientId = 'client-id';
  config.googleOAuthClientSecret = 'client-secret';
  config.googleOAuthRedirectUri = 'https://api.example.com/api/google-sheets/oauth/callback';
  config.defaultTimezone = 'UTC';
  Setting.findOneAndUpdate = async (filter, update) => storedSettings.set(filter.key, update.value);
  Setting.find = () => ({ lean: async () => [...storedSettings].map(([key, value]) => ({ key, value })) });
  Website.find = () => ({
    populate() { return this; },
    sort() { return this; },
    limit() { return this; },
    lean: async () => domainRowsForSync
  });
  Setting.deleteMany = async ({ key }) => {
    for (const settingKey of key.$in) storedSettings.delete(settingKey);
  };
  TrafficSheetSync.findOneAndUpdate = async (filter, update, options = {}) => {
    let job;
    if (filter.website) {
      job = trafficSyncJobs.find((entry) => String(entry.website) === String(filter.website) && entry.tabTitle === filter.tabTitle);
      if (!job && !options.upsert) return null;
      if (!job) {
        job = {
          _id: `traffic-sync-${nextTrafficSyncJobId++}`,
          website: filter.website,
          tabTitle: filter.tabTitle,
          status: 'queued',
          attempts: 0,
          generation: 0,
          retryAt: null,
          leaseUntil: null
        };
        trafficSyncJobs.push(job);
      }
    } else {
      const now = filter.$or[0].$or[1].retryAt.$lte;
      job = trafficSyncJobs.find((entry) =>
        (!filter.tabTitle || entry.tabTitle === filter.tabTitle)
        && (
          (entry.status === 'queued' && (!entry.retryAt || entry.retryAt <= now))
          || (entry.status === 'sending' && entry.leaseUntil && entry.leaseUntil <= now)
        )
      );
      if (!job) return null;
    }
    Object.assign(job, update.$set || {});
    for (const [key, increment] of Object.entries(update.$inc || {})) job[key] = (job[key] || 0) + increment;
    return { ...job };
  };
  TrafficSheetSync.deleteMany = async (filter) => {
    if (!filter.$or) {
      const deletedCount = trafficSyncJobs.length;
      trafficSyncJobs.length = 0;
      return { deletedCount };
    }
    const matches = (entry) => filter.$or.some((candidate) =>
      String(entry._id) === String(candidate._id)
      && entry.generation === candidate.generation
      && entry.status === candidate.status
    );
    const before = trafficSyncJobs.length;
    for (let index = trafficSyncJobs.length - 1; index >= 0; index -= 1) {
      if (matches(trafficSyncJobs[index])) trafficSyncJobs.splice(index, 1);
    }
    return { deletedCount: before - trafficSyncJobs.length };
  };
  TrafficSheetSync.updateMany = async (filter, update) => {
    for (const entry of trafficSyncJobs) {
      if (filter.$or.some((candidate) =>
        String(entry._id) === String(candidate._id)
        && (candidate.generation?.$ne != null
          ? entry.generation !== candidate.generation.$ne
          : entry.generation === candidate.generation)
        && entry.status === candidate.status
      )) Object.assign(entry, update.$set);
    }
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
      if (request.properties.title === 'Website Monitor Issue Reports') {
        issueSpreadsheetCreates += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            spreadsheetId: 'created-issue-sheet',
            spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/created-issue-sheet/edit',
            sheets: request.sheets.map(({ properties }, index) => ({ properties: { sheetId: index, title: properties.title } }))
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
      const requests = JSON.parse(options.body).requests;
      if (requests.some((request) => request.repeatCell?.cell?.userEnteredFormat?.textFormat?.fontSize === 12)) {
        professionalFormattingRequests.push(requests);
      }
      const request = requests.find((item) => item.addSheet);
      if (request?.addSheet) {
        const title = request.addSheet.properties.title;
        if (title.startsWith('Domain & Hosting ')) {
          domainTabTitle = title;
          hasDomainTab = true;
        } else {
          trafficTabTitle = title;
          hasTrafficTab = true;
        }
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
      const addSheet = requests.find((request) => request.addSheet);
      if (addSheet) {
        trafficTabTitle = addSheet.addSheet.properties.title;
        hasTrafficTab = true;
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (url === 'https://sheets.googleapis.com/v4/spreadsheets/traffic-sheet/values:batchUpdate') {
      trafficBatchWrites.push(JSON.parse(options.body));
      if (failTrafficBatchWrite) {
        return {
          ok: false,
          status: 429,
          statusText: 'Too Many Requests',
          headers: { get: (name) => name.toLowerCase() === 'retry-after' ? '0.001' : null },
          json: async () => ({ error: { message: 'Quota exceeded for write requests.' } })
        };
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
    if (url === 'https://sheets.googleapis.com/v4/spreadsheets/created-issue-sheet' || url.startsWith('https://sheets.googleapis.com/v4/spreadsheets/created-issue-sheet?fields=')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          spreadsheetId: 'created-issue-sheet',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/created-issue-sheet/edit',
          sheets: [
            'Homepage load time',
            'Homepage availability',
            'News',
            'Contact'
          ].map((title, index) => ({ properties: { sheetId: index, title } }))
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
            ...(hasDomainTab ? [{ properties: { sheetId: 2, title: domainTabTitle } }] : []),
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
      const requests = JSON.parse(options.body).requests;
      if (requests.some((request) => request.repeatCell?.cell?.userEnteredFormat?.textFormat?.fontSize === 12)) {
        professionalFormattingRequests.push(requests);
      }
      if (requests.some((request) => request.deleteDimension?.range?.startIndex === 1 && request.deleteDimension?.range?.endIndex === 3)) {
        domainSiteColumnsRemoved = true;
      }
      const renameRequest = requests.find((request) => request.updateSheetProperties?.properties?.title);
      if (renameRequest) {
        dateTabTitle = renameRequest.updateSheetProperties.properties.title;
        dateTabRenamed = true;
      }
      const request = requests[0];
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
      if (url.startsWith('https://sheets.googleapis.com/v4/spreadsheets/traffic-sheet/values/') && url.includes('A:A')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ values: includeUnorderedTrafficRows ? [
            ['Website URL'],
            ['https://other.example'],
            ['https://unordered.example']
          ] : [] })
        };
      }
      if (url.startsWith('https://sheets.googleapis.com/v4/spreadsheets/existing-sheet/values/') && url.includes('A1:E1')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ values: [['Website URL', 'Site Check Result', 'Site Check Issue', 'Domain Check', 'Domain Issue']] })
        };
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
    assert.equal(created.domainSpreadsheetUrl, `https://docs.google.com/spreadsheets/d/created-sheet/edit#gid=2`);
    const initialDomainTable = findSheetWrite(({ url, body }) => url.includes('Domain%20%26%20Hosting') && body.values[1]?.[0] === 'https://example.com');
    assert.ok(initialDomainTable);
    assert.deepEqual(initialDomainTable.body.values[0].slice(0, 5), [
      'Website URL', 'Domain Check', 'Domain Issue', 'Domain', 'Registrar'
    ]);
    assert.equal(initialDomainTable.body.values[1][1], 'Not checked');
    assert.ok(professionalFormattingRequests.some((requests) => requests.some((request) => request.repeatCell?.range?.endColumnIndex === 3 && request.repeatCell?.cell?.userEnteredFormat?.textFormat?.fontSize === 12)));
    assert.ok(professionalFormattingRequests.some((requests) => requests.some((request) => request.repeatCell?.range?.endColumnIndex === 24 && request.repeatCell?.cell?.userEnteredFormat?.textFormat?.fontSize === 12)));
    assert.match(dateTabTitle, /^Site Check \d{4}-\d{2}-\d{2}$/);
    assert.deepEqual(sheetWrites[1].body.values, [
      ['Website URL', 'Status', 'Issue'],
      ['https://example.com', 'Site OK', '']
    ]);

    await syncWebsiteStatusToSheet({ name: 'Example', url: 'https://example.com', sortOrder: 0 }, {
      homepage,
      desktop: { contact: { status: 'missing' } },
      mobile: {}
    });
    const updatedSiteRow = findSheetWrite(({ url, body }) => url.includes(`'${dateTabTitle.replace(/ /g, '%20')}'!A2:C2`) && body.values[0]?.[1] === 'Issue found');
    assert.ok(updatedSiteRow);
    assert.deepEqual(updatedSiteRow.body.values, [['https://example.com', 'Issue found', 'Desktop Contact: Not found']]);
    const updatedDomainSiteRow = findSheetWrite(({ url, body }) =>
      url.includes("'Domain%20%26%20Hosting")
      && url.includes('!A2:C2')
      && body.values[0]?.[1] === 'Issue found'
    );
    assert.equal(updatedDomainSiteRow, undefined);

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

    const trafficReport = {
      analyticsStartDate: '2024-04-01',
      analyticsEndDate: '2024-04-30',
      analytics: { sessions: 12, users: 8, pageViews: 30, engagementRate: 0.75 },
      analyticsOverview: { channels: [{ name: 'Organic Search', sessions: 10 }] },
      searchConsoleStartDate: '2024-04-01',
      searchConsoleEndDate: '2024-04-30',
      searchConsole: { clicks: 4, impressions: 20, ctr: 0.2, position: 3 },
      searchConsoleError: 'Partial data'
    };
    const queueDate = new Date();
    const queuedTrafficReport = await queueTrafficReportToSheet({
      _id: 'traffic-site-1',
      name: 'Example',
      url: 'https://example.com',
      sortOrder: 0
    }, trafficReport, queueDate);
    assert.equal(queuedTrafficReport.spreadsheetUrl, trafficSheet.spreadsheetUrl);
    await queueTrafficReportToSheet({
      _id: 'traffic-site-2',
      name: 'Example Two',
      url: 'https://example.org',
      sortOrder: 1
    }, trafficReport, queueDate);
    assert.equal(trafficSyncJobs.length, 2);

    const syncedTrafficReports = await syncPendingTrafficSheetRows(queueDate);
    assert.deepEqual(syncedTrafficReports, { claimed: 2, synced: 2, failed: 0, errors: [] });
    assert.equal(trafficSyncJobs.length, 0);
    assert.equal(trafficBatchWrites.length, 1);
    assert.equal(trafficBatchWrites[0].data.length, 2);
    assert.equal(trafficBatchWrites[0].data[0].range, `'${trafficTabTitle}'!A2:AB2`);
    assert.equal(trafficBatchWrites[0].data[1].range, `'${trafficTabTitle}'!A3:AB3`);
    assert.deepEqual(trafficBatchWrites[0].data[0].values, [[
      'https://example.com', '2024-04-01', '2024-04-30', 12, 8, '', 30, '', '', '', '',
      0.75, '', '', '2024-04-01', '2024-04-30', 4, 20, 0.2, 3, '', '[{"name":"Organic Search","sessions":10}]',
      '', '', '', '', '', 'Partial data'
    ]]);

    const retryQueued = await queueTrafficReportToSheet({
      _id: 'traffic-site-3',
      name: 'Example Three',
      url: 'https://example.net',
      sortOrder: 2
    }, trafficReport, queueDate);
    assert.ok(retryQueued);
    failTrafficBatchWrite = true;
    const failedTrafficSync = await syncPendingTrafficSheetRows(queueDate);
    assert.deepEqual(failedTrafficSync, { claimed: 1, synced: 0, failed: 1, errors: [{ tabTitle: trafficSyncJobs[0].tabTitle, count: 1, error: trafficSyncJobs[0].lastError }] });
    assert.equal(trafficSyncJobs[0].status, 'queued');
    assert.match(trafficSyncJobs[0].lastError, /Quota exceeded/);
    assert.ok(trafficSyncJobs[0].retryAt.getTime() >= queueDate.getTime() + 30_000);
    failTrafficBatchWrite = false;
    const retriedTrafficSync = await syncPendingTrafficSheetRows(new Date(trafficSyncJobs[0].retryAt.getTime() + 1));
    assert.deepEqual(retriedTrafficSync, { claimed: 1, synced: 1, failed: 0, errors: [] });
    assert.equal(trafficSyncJobs.length, 0);

    const laterQueueDate = new Date(queueDate.getTime() + 48 * 60 * 60 * 1000);
    await queueTrafficReportToSheet({
      _id: 'traffic-site-4',
      name: 'Example Four',
      url: 'https://example-four.example',
      sortOrder: 3
    }, trafficReport, queueDate);
    await queueTrafficReportToSheet({
      _id: 'traffic-site-5',
      name: 'Example Five',
      url: 'https://example-five.example',
      sortOrder: 4
    }, trafficReport, laterQueueDate);
    const firstTabSync = await syncPendingTrafficSheetRows(queueDate);
    assert.deepEqual(firstTabSync, { claimed: 1, synced: 1, failed: 0, errors: [] });
    assert.equal(trafficSyncJobs.length, 1);
    const secondTabSync = await syncPendingTrafficSheetRows(laterQueueDate);
    assert.deepEqual(secondTabSync, { claimed: 1, synced: 1, failed: 0, errors: [] });
    assert.equal(trafficSyncJobs.length, 0);

    includeUnorderedTrafficRows = true;
    await queueTrafficReportToSheet({
      _id: 'traffic-site-unordered',
      name: 'Unordered',
      url: 'https://unordered.example',
      sortOrder: null
    }, trafficReport, queueDate);
    const unorderedTrafficSync = await syncPendingTrafficSheetRows(queueDate);
    assert.deepEqual(unorderedTrafficSync, { claimed: 1, synced: 1, failed: 0, errors: [] });
    assert.equal(trafficBatchWrites[trafficBatchWrites.length - 1].data[0].range, `'${trafficTabTitle}'!A3:AB3`);

    assert.equal(storedSettings.get('googleSheets:trafficOutputSpreadsheetUrl'), 'https://docs.google.com/spreadsheets/d/traffic-sheet/edit#gid=1');
    assert.match(trafficTabTitle, /^Traffic \d{4}-\d{2}-\d{2}$/);
    assert.equal(legacyTrafficNameColumnRemoved, true);
    const trafficHeaderWrite = findSheetWrite(({ url, body }) => url.includes(`'${trafficTabTitle.replace(' ', '%20')}'!A1:AB1`) && body.values[0]?.length === 28);
    assert.ok(trafficHeaderWrite);
    assert.equal(trafficHeaderWrite.body.values[0][0], 'Website URL');
    assert.deepEqual(trafficHeaderWrite.body.values[0].slice(14, 20), [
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

    const updated = await createResultsSheet([{
      name: 'Example',
      url: 'https://example.com',
      sortOrder: 0,
      lastCheck: { homepage, desktop: { contact: { status: 'missing' } }, mobile: {} }
    }]);
    assert.equal(updated.created, false);
    assert.equal(updated.spreadsheetUrl, created.spreadsheetUrl);
    assert.equal(spreadsheetCreates, 1);
    assert.equal(sheetClears.length, 5);
    const refreshedSiteTable = findSheetWrite(({ url, body }) => url.includes(`'${dateTabTitle.replace(/ /g, '%20')}'!A1:C2`) && body.values[1]?.[1] === 'Issue found');
    assert.ok(refreshedSiteTable);
    assert.deepEqual(refreshedSiteTable.body.values, [
      ['Website URL', 'Status', 'Issue'],
      ['https://example.com', 'Issue found', 'Desktop Contact: Not found']
    ]);

    dateTabTitle = dateTabTitle.replace(/^Site Check /, '');
    hasDateTab = true;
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
    assert.equal(selectedExisting.domainSpreadsheetUrl, 'https://docs.google.com/spreadsheets/d/existing-sheet/edit#gid=10');
    assert.equal(domainSiteColumnsRemoved, true);
    assert.equal(dateTabRenamed, true);
    assert.deepEqual(dateTabAddRequests, []);
    const existingSiteTable = findSheetWrite(({ url, body }) => url.includes(`'${dateTabTitle.replace(/ /g, '%20')}'!A1:C2`) && body.values[1]?.[1] === 'Site OK');
    assert.ok(existingSiteTable);
    assert.deepEqual(existingSiteTable.body.values, [
      ['Website URL', 'Status', 'Issue'],
      ['https://example.com', 'Site OK', '']
    ]);

    await syncWebsiteStatusToSheet({ name: 'Example', url: 'https://example.com', sortOrder: 0 }, {
      homepage,
      desktop: { contact: { status: 'missing' } },
      mobile: {}
    });
    const existingSiteRow = findSheetWrite(({ url, body }) => url.includes(`spreadsheets/existing-sheet/values/'${dateTabTitle.replace(/ /g, '%20')}'!A2:C2`) && body.values[0]?.[1] === 'Issue found');
    assert.ok(existingSiteRow);
    assert.deepEqual(existingSiteRow.body.values, [['https://example.com', 'Issue found', 'Desktop Contact: Not found']]);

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
    const domainReportRow = findSheetWrite(({ url, body }) => url.includes('Domain%20%26%20Hosting') && body.values[0]?.[7] === 'Example Host');
    assert.ok(domainReportRow);
    assert.match(domainReportRow.url, /!B2:X2/);
    assert.equal(domainReportRow.body.values[0][0], 'Checked');
    assert.equal(domainReportRow.body.values[0][21], '');

    domainRowsForSync = [{
      name: 'Example',
      url: 'https://example.com',
      sortOrder: 0,
      lastCheck: { homepage, desktop: { contact: { status: 'missing' } }, mobile: {} },
      domainHosting: {
        status: 'completed',
        result: {
          domain: 'example.com',
          registrar: 'Example Registrar',
          hosting: { provider: 'Example Host' },
          ssl: { daysRemaining: 30 }
        }
      }
    }];
    const domainSync = await syncDomainResultsToSheet();
    assert.equal(domainSync.spreadsheetUrl, selectedExisting.domainSpreadsheetUrl);
    assert.equal(domainSync.rows, 1);
    const domainTableWrite = sheetWrites[sheetWrites.length - 1];
    assert.equal(domainTableWrite.body.values[1][0], 'https://example.com');
    assert.equal(domainTableWrite.body.values[1][1], 'Checked');
    assert.equal(domainTableWrite.body.values[1][2], 'SSL certificate expires in 30 days');
    assert.equal(domainTableWrite.body.values[1][8], 'Example Host');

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

    await queueTrafficReportToSheet({
      _id: 'traffic-site-pending-disable',
      name: 'Pending',
      url: 'https://pending.example',
      sortOrder: 2
    }, trafficReport);
    assert.equal(trafficSyncJobs.length, 1);
    await disableGoogleSheetSync('traffic');
    assert.equal(trafficSyncJobs.length, 0);
    assert.equal(storedSettings.has('googleSheets:trafficOutputSpreadsheetId'), false);
    assert.equal(storedSettings.get('googleSheets:lastTrafficOutputSpreadsheetId'), 'created-traffic-sheet');
    assert.ok(storedSettings.has('googleSheets:spreadsheetId'));

    const reusedTrafficSheet = await createResultsSheet([], { scope: 'traffic', mode: 'reuse' });
    assert.equal(reusedTrafficSheet.created, false);
    assert.equal(reusedTrafficSheet.spreadsheetUrl, newTrafficSheet.spreadsheetUrl);
    assert.equal(trafficSpreadsheetCreates, 1);

    domainRowsForSync = [
      {
        name: 'News Site',
        url: 'https://news.example',
        active: true,
        sortOrder: 0,
        lastCheck: {
          status: 'critical',
          finishedAt: '2026-12-13T10:00:00.000Z',
          issues: ['Desktop News: Not found.', 'Mobile Contact: HTTP 404.']
        }
      },
      {
        name: 'Paused Site',
        url: 'https://paused.example',
        active: false,
        sortOrder: 1,
        lastCheck: { status: 'warning', issues: ['Desktop News: Not found.'] }
      }
    ];
    const issueSheet = await createIssueResultsSheet();
    assert.equal(issueSheet.created, true);
    assert.equal(issueSheet.spreadsheetUrl, 'https://docs.google.com/spreadsheets/d/created-issue-sheet/edit#gid=0');
    assert.equal(issueSpreadsheetCreates, 1);
    const initialNewsRows = findSheetWrite(({ url, body }) =>
      url.includes('created-issue-sheet/values/')
      && url.includes("'News'")
      && body.values[1]?.[0] === 'https://news.example'
    );
    assert.ok(initialNewsRows, JSON.stringify(sheetWrites.filter(({ url }) => url.includes('created-issue-sheet/values/'))));
    assert.deepEqual(initialNewsRows.body.values, [
      ['Website URL', 'Check Status', 'Issue Details', 'Last Checked'],
      ['https://news.example', 'critical', 'Desktop News: Not found.', '2026-12-13T10:00:00.000Z']
    ]);
    assert.ok(sheetClears.some((url) => url.includes('created-issue-sheet/values/') && url.includes("'News'")));

    const issueClearsBeforeMigration = sheetClears.filter((url) => url.includes('created-issue-sheet/values/')).length;
    storedSettings.delete('googleSheets:issueSheetSchemaVersion');
    const issueSync = await syncIssueCategoryToSheet('Contact');
    assert.equal(issueSync.rows, 1);
    assert.equal(issueSync.migrated, true);
    assert.equal(issueSync.spreadsheetUrl, 'https://docs.google.com/spreadsheets/d/created-issue-sheet/edit#gid=3');
    assert.equal(
      sheetClears.filter((url) => url.includes('created-issue-sheet/values/')).length - issueClearsBeforeMigration,
      4
    );
    assert.equal(storedSettings.get('googleSheets:issueSheetSchemaVersion'), '2');
    assert.ok(findSheetWrite(({ url, body }) =>
      url.includes('created-issue-sheet/values/')
      && url.includes("'Contact'")
      && body.values[1]?.[2] === 'Mobile Contact: HTTP 404.'
    ));
    domainRowsForSync = [];
    const clearedIssueSync = await syncIssueCategoryToSheet('News');
    assert.equal(clearedIssueSync.rows, 0);
    assert.ok(findSheetWrite(({ url, body }) =>
      url.includes('created-issue-sheet/values/')
      && url.includes("'News'")
      && body.values.length === 1
      && body.values[0][0] === 'Website URL'
    ));
    await assert.rejects(createResultsSheet([{
      name: 'Example',
      url: 'https://example.com',
      sortOrder: 0
    }], {
      scope: 'site',
      mode: 'existing',
      spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/created-issue-sheet/edit'
    }), /must use separate spreadsheets/);

    await disableGoogleSheetSync('issues');
    assert.equal(storedSettings.has('googleSheets:issueSpreadsheetId'), false);
    assert.equal(storedSettings.get('googleSheets:lastIssueSpreadsheetId'), 'created-issue-sheet');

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
    Website.find = previousWebsiteFind;
    TrafficSheetSync.findOneAndUpdate = previousTrafficSheetSync.findOneAndUpdate;
    TrafficSheetSync.deleteMany = previousTrafficSheetSync.deleteMany;
    TrafficSheetSync.updateMany = previousTrafficSheetSync.updateMany;
  }
});
