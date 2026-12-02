import test from 'node:test';
import assert from 'node:assert/strict';
import { analyticsDateRangeError, analyticsTodayRange, isValidSearchConsoleSiteUrl, latestTrafficUpdate, matchAnalyticsProperty, matchSearchConsoleSite, previousTrafficDateRange, readAnalyticsDailyReport, readAnalyticsMetricReport, readAnalyticsTrafficOverview, readRealtimeActiveUsers, readRealtimeActiveUserMinutes, readRealtimeAnalyticsBreakdown, readSearchConsoleDailyReport, searchConsoleDateRange, searchConsoleHourlyDateRange, searchConsoleToday, trafficDateRange, trafficReportRangeErrors } from './google-traffic.js';

test('auto-matches only a single exact GA4 property name', () => {
  const properties = [
    { propertyId: '12345', displayName: 'example.com' },
    { propertyId: '67890', displayName: 'Another site' }
  ];
  assert.equal(matchAnalyticsProperty({ name: 'Example', url: 'https://www.example.com' }, properties), '12345');
  assert.equal(matchAnalyticsProperty({ name: 'example.com', url: 'https://www.example.com' }, [
    ...properties,
    { propertyId: '24680', displayName: 'example.com' }
  ]), '');
});

test('matches Search Console URL-prefix and domain properties to website hosts', () => {
  const sites = [
    { siteUrl: 'sc-domain:example.com' },
    { siteUrl: 'https://shop.example.com/' },
    { siteUrl: 'https://other.example.com/' }
  ];
  assert.equal(matchSearchConsoleSite('https://shop.example.com/products', sites), 'https://shop.example.com/');
  assert.equal(matchSearchConsoleSite('https://www.example.com/', sites), 'sc-domain:example.com');
  assert.equal(matchSearchConsoleSite('https://outside.test/', sites), '');
});

test('does not auto-match Search Console URL-prefix properties outside their protocol, host, or path', () => {
  const sites = [
    { siteUrl: 'https://example.com/blog/' },
    { siteUrl: 'http://example.com/' },
    { siteUrl: 'https://example.com/' }
  ];
  assert.equal(matchSearchConsoleSite('https://example.com/', sites), 'https://example.com/');
  assert.equal(matchSearchConsoleSite('https://example.com/blog/article', sites), 'https://example.com/blog/');
  assert.equal(matchSearchConsoleSite('https://shop.example.com/', sites), '');
  assert.equal(matchSearchConsoleSite('http://example.com/', sites), 'http://example.com/');
});

test('uses the configured local calendar date for GA4 and Search Console reports', () => {
  const afterDhakaMidnight = new Date('2024-03-31T20:00:00.000Z');
  assert.deepEqual(trafficDateRange(afterDhakaMidnight), {
    startDate: '2024-04-01',
    endDate: '2024-04-01'
  });
  assert.deepEqual(analyticsTodayRange(afterDhakaMidnight), {
    startDate: '2024-04-01',
    endDate: '2024-04-01'
  });
});

test('uses today for both GA4 and Search Console reports', () => {
  assert.deepEqual(trafficDateRange(new Date('2024-03-31T12:00:00.000Z')), {
    startDate: '2024-03-31',
    endDate: '2024-03-31'
  });
});

test('uses today for GA4 and keeps the shared today range consistent', () => {
  assert.deepEqual(analyticsTodayRange(new Date('2024-03-31T12:00:00.000Z')), {
    startDate: '2024-03-31',
    endDate: '2024-03-31'
  });
  assert.deepEqual(trafficDateRange(new Date('2024-03-31T12:00:00.000Z')), {
    startDate: '2024-03-31',
    endDate: '2024-03-31'
  });
});

test('uses yesterday as the freshest Search Console date and publishes it as latest', () => {
  const now = new Date('2024-03-31T20:00:00.000Z');
  assert.deepEqual(searchConsoleDateRange(now), {
    startDate: '2024-03-30',
    endDate: '2024-03-30'
  });
  assert.deepEqual(latestTrafficUpdate({
    analytics: { sessions: 12 },
    analyticsStartDate: '2024-04-01',
    analyticsEndDate: '2024-04-01',
    searchConsole: { clicks: 4 },
    searchConsoleStartDate: '2024-03-30',
    searchConsoleEndDate: '2024-03-30'
  }, now), {
    'traffic.latest.analytics': { sessions: 12 },
    'traffic.latest.analyticsDate': '2024-04-01',
    'traffic.latest.analyticsUpdatedAt': now,
    'traffic.latest.searchConsole': { clicks: 4 },
    'traffic.latest.searchConsoleDate': '2024-03-30',
    'traffic.latest.searchConsoleUpdatedAt': now
  });
});

test('uses the Search Console Pacific date independently of the app timezone', () => {
  const now = new Date('2026-12-02T03:00:00.000Z');
  assert.equal(searchConsoleToday(now), '2026-12-01');
  assert.deepEqual(searchConsoleDateRange(now), {
    startDate: '2026-11-30',
    endDate: '2026-11-30'
  });
});

test('validates custom GA4 report date ranges', () => {
  assert.equal(analyticsDateRangeError('2024-03-01', '2024-04-01', '2024-04-01'), '');
  assert.equal(analyticsDateRangeError('2024-02-31', '2024-03-01', '2024-04-01'), 'Enter valid start and end dates.');
  assert.equal(analyticsDateRangeError('2024-04-02', '2024-04-01', '2024-04-01'), 'Start date must be on or before end date.');
  assert.equal(analyticsDateRangeError('2024-04-01', '2024-04-02', '2024-04-01'), 'End date cannot be after today (2024-04-01).');
});

test('validates GA4 and Search Console report ranges independently', () => {
  assert.deepEqual(trafficReportRangeErrors({
    analyticsStartDate: '2024-03-01',
    analyticsEndDate: '2024-03-31',
    searchConsoleStartDate: '2024-04-01',
    searchConsoleEndDate: '2024-04-09'
  }, '2024-04-10', '2024-04-09'), { analytics: '', searchConsole: '' });
  assert.deepEqual(trafficReportRangeErrors({
    analyticsStartDate: '2024-03-01',
    analyticsEndDate: '2024-03-31',
    searchConsoleStartDate: '2024-04-01',
    searchConsoleEndDate: '2024-04-10'
  }, '2024-04-10', '2024-04-09'), {
    analytics: '',
    searchConsole: 'End date cannot be after the latest available day (2024-04-09).'
  });
});

test('uses the previous calendar month when the selected range is a full month', () => {
  assert.deepEqual(previousTrafficDateRange({
    startDate: '2026-10-01',
    endDate: '2026-10-31'
  }), {
    startDate: '2026-09-01',
    endDate: '2026-09-30'
  });
});

test('reads GA4 realtime active users for the selected property', async () => {
  const originalFetch = globalThis.fetch;
  let requestUrl;
  let requestBody;
  globalThis.fetch = async (url, options) => {
    requestUrl = url;
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      json: async () => ({ rows: [{ metricValues: [{ value: '3' }] }] })
    };
  };
  try {
    assert.equal(await readRealtimeActiveUsers('property/123', 'access-token'), 3);
    assert.equal(requestUrl, 'https://analyticsdata.googleapis.com/v1beta/properties/property%2F123:runRealtimeReport');
    assert.deepEqual(requestBody, { metrics: [{ name: 'activeUsers' }] });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('reads the latest GA4 active-user count for each minute in the realtime window', async () => {
  const originalFetch = globalThis.fetch;
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      json: async () => ({
        rows: [
          { dimensionValues: [{ value: '0' }], metricValues: [{ value: '3' }] },
          { dimensionValues: [{ value: '29' }], metricValues: [{ value: '1' }] }
        ]
      })
    };
  };
  try {
    const minutes = await readRealtimeActiveUserMinutes('property/123', 'access-token');
    assert.deepEqual(requestBody, {
      minuteRanges: [{ startMinutesAgo: 29, endMinutesAgo: 0 }],
      dimensions: [{ name: 'minutesAgo' }],
      metrics: [{ name: 'activeUsers' }],
      limit: '30'
    });
    assert.equal(minutes.length, 30);
    assert.deepEqual(minutes[0], { minutesAgo: 29, activeUsers: 1 });
    assert.deepEqual(minutes[1], { minutesAgo: 28, activeUsers: 0 });
    assert.deepEqual(minutes[29], { minutesAgo: 0, activeUsers: 3 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('reads GA4 home metrics for the selected date range', async () => {
  const originalFetch = globalThis.fetch;
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      json: async () => ({
        rows: [{
          metricValues: [
            { value: '957' },
            { value: '4200' },
            { value: '0' },
            { value: '700' },
            { value: '0.5' },
            { value: '1800' },
            { value: '1200' },
            { value: '800' },
            { value: '300' },
            { value: '1400' }
          ]
        }]
      })
    };
  };
  try {
    const report = await readAnalyticsMetricReport('562080584', {
      startDate: '2026-11-25',
      endDate: '2026-12-01'
    }, 'access-token');
    assert.deepEqual(report, {
      activeUsers: 957,
      eventCount: 4200,
      keyEvents: 0,
      engagedSessions: 700,
      engagementRate: 0.5,
      averageEngagementTimePerActiveUser: 1800 / 957,
      sessions: 1200,
      users: 800,
      newUsers: 300,
      pageViews: 1400
    });
    assert.deepEqual(requestBody.dateRanges, [{ startDate: '2026-11-25', endDate: '2026-12-01' }]);
    assert.deepEqual(requestBody.metrics.map(({ name }) => name), [
      'activeUsers',
      'eventCount',
      'keyEvents',
      'engagedSessions',
      'engagementRate',
      'userEngagementDuration',
      'sessions',
      'totalUsers',
      'newUsers',
      'screenPageViews'
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('reads GA4 chart metrics by day', async () => {
  const originalFetch = globalThis.fetch;
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      json: async () => ({
        rows: [
          { dimensionValues: [{ value: '20261201' }], metricValues: [{ value: '88' }, { value: '120' }, { value: '4' }, { value: '95' }] },
          { dimensionValues: [{ value: '20261202' }], metricValues: [{ value: '95' }, { value: '160' }, { value: '6' }, { value: '110' }] }
        ]
      })
    };
  };
  try {
    assert.deepEqual(await readAnalyticsDailyReport('562080584', {
      startDate: '2026-12-01',
      endDate: '2026-12-02'
    }, 'access-token'), [
      { date: '2026-12-01', activeUsers: 88, eventCount: 120, keyEvents: 4, pageViews: 95 },
      { date: '2026-12-02', activeUsers: 95, eventCount: 160, keyEvents: 6, pageViews: 110 }
    ]);
    assert.deepEqual(requestBody.dimensions, [{ name: 'date' }]);
    assert.deepEqual(requestBody.metrics.map(({ name }) => name), ['activeUsers', 'eventCount', 'keyEvents', 'screenPageViews']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('reads GA4 realtime minute and country breakdowns for the last 30 minutes', async () => {
  const originalFetch = globalThis.fetch;
  const requestBodies = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    requestBodies.push(body);
    const dimension = body.dimensions[0].name;
    return {
      ok: true,
      json: async () => ({
        rows: dimension === 'minutesAgo'
          ? [
            { dimensionValues: [{ value: '0' }], metricValues: [{ value: '2' }] },
            { dimensionValues: [{ value: '29' }], metricValues: [{ value: '1' }] }
          ]
          : [{ dimensionValues: [{ value: 'Australia' }], metricValues: [{ value: '1' }] }]
      })
    };
  };
  try {
    const report = await readRealtimeAnalyticsBreakdown('562080584', 'access-token');
    assert.deepEqual(requestBodies[0].minuteRanges, [{ startMinutesAgo: 29, endMinutesAgo: 0 }]);
    assert.equal(report.minutes.length, 30);
    assert.deepEqual(report.minutes[0], { minutesAgo: 29, activeUsers: 1 });
    assert.deepEqual(report.minutes[29], { minutesAgo: 0, activeUsers: 2 });
    assert.deepEqual(report.countries, [{ name: 'Australia', activeUsers: 1 }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('reads monthly GA4 traffic, channels, and countries for the requested range', async () => {
  const originalFetch = globalThis.fetch;
  const requestBodies = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    requestBodies.push(body);
    const dimension = body.dimensions[0].name;
    const rows = dimension === 'yearMonth'
      ? [{ dimensionValues: [{ value: '202610' }], metricValues: [{ value: '39' }, { value: '33' }, { value: '42' }] }]
      : [{ dimensionValues: [{ value: dimension === 'country' ? 'Bangladesh' : 'Organic Search' }], metricValues: [{ value: '36' }] }];
    return { ok: true, json: async () => ({ rows }) };
  };
  try {
    const overview = await readAnalyticsTrafficOverview('12345', {
      startDate: '2026-10-01',
      endDate: '2026-10-31'
    }, 'access-token');
    assert.deepEqual(overview, {
      monthly: [{ month: '2026-10', sessions: 39, users: 33, pageViews: 42 }],
      channels: [{ name: 'Organic Search', sessions: 36 }],
      countries: [{ name: 'Bangladesh', sessions: 36 }]
    });
    assert.equal(requestBodies.length, 3);
    assert.equal(requestBodies[0].dimensions[0].name, 'yearMonth');
    assert.ok(requestBodies.every((body) => body.dateRanges[0].startDate === '2026-10-01' && body.dateRanges[0].endDate === '2026-10-31'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('reads Search Console clicks and impressions by date for charting', async () => {
  const originalFetch = globalThis.fetch;
  let requestUrl;
  let requestBody;
  globalThis.fetch = async (url, options) => {
    requestUrl = url;
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      json: async () => ({
        rows: [
          { keys: ['2026-11-22'], clicks: 140, impressions: 17396, ctr: 0.008, position: 7.6 },
          { keys: ['2026-11-23'], clicks: 152, impressions: 18120, ctr: 0.0084, position: 7.2 }
        ]
      })
    };
  };
  try {
    const rows = await readSearchConsoleDailyReport('https://example.com/', {
      startDate: '2026-11-22',
      endDate: '2026-11-28'
    }, 'access-token');
    assert.equal(requestUrl, 'https://www.googleapis.com/webmasters/v3/sites/https%3A%2F%2Fexample.com%2F/searchAnalytics/query');
    assert.deepEqual(requestBody, {
      startDate: '2026-11-22',
      endDate: '2026-11-28',
      dataState: 'all',
      type: 'web',
      dimensions: ['date'],
      rowLimit: 25000
    });
    assert.deepEqual(rows, [
      { date: '2026-11-22', clicks: 140, impressions: 17396, ctr: 0.008, position: 7.6 },
      { date: '2026-11-23', clicks: 152, impressions: 18120, ctr: 0.0084, position: 7.2 }
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('includes both hourly boundary buckets for the latest 24 hours', async () => {
  const originalFetch = globalThis.fetch;
  const now = new Date('2026-12-02T15:30:00.000Z');
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      json: async () => ({
        rows: [
          { keys: ['2026-11-30T06:00:00-08:00'], clicks: 99, impressions: 990, ctr: 0.1, position: 2 },
          { keys: ['2026-12-01T03:00:00-08:00'], clicks: 11, impressions: 120, ctr: 0.0917, position: 5 },
          { keys: ['2026-12-01T04:00:00-08:00'], clicks: 4, impressions: 50, ctr: 0.08, position: 5.5 },
          { keys: ['2026-12-01T05:00:00-08:00'], clicks: 6, impressions: 70, ctr: 0.0857, position: 5.2 },
          { keys: ['2026-12-01T10:00:00-08:00'], clicks: 3, impressions: 40, ctr: 0.075, position: 6 },
          { keys: ['2026-12-02T04:00:00-08:00'], clicks: 5, impressions: 80, ctr: 0.0625, position: 7 },
          { keys: ['2026-12-02T08:00:00-08:00'], clicks: 7, impressions: 100, ctr: 0.07, position: 5 }
        ]
      })
    };
  };
  try {
    assert.deepEqual(searchConsoleHourlyDateRange(now), {
      startDate: '2026-12-01',
      endDate: '2026-12-02'
    });
    const rows = await readSearchConsoleDailyReport('https://example.com/', {
      startDate: '2026-12-01',
      endDate: '2026-12-02',
      dataState: 'hourly_all'
    }, 'access-token', now);
    assert.deepEqual(requestBody, {
      startDate: '2026-12-01',
      endDate: '2026-12-02',
      dataState: 'hourly_all',
      type: 'web',
      dimensions: ['hour'],
      rowLimit: 25000
    });
    assert.deepEqual(rows, [
      { hour: '2026-12-01T04:00:00-08:00', clicks: 4, impressions: 50, ctr: 0.08, position: 5.5 },
      { hour: '2026-12-01T05:00:00-08:00', clicks: 6, impressions: 70, ctr: 0.0857, position: 5.2 },
      { hour: '2026-12-01T10:00:00-08:00', clicks: 3, impressions: 40, ctr: 0.075, position: 6 },
      { hour: '2026-12-02T04:00:00-08:00', clicks: 5, impressions: 80, ctr: 0.0625, position: 7 }
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('validates Search Console URL-prefix and domain properties', () => {
  assert.equal(isValidSearchConsoleSiteUrl('sc-domain:example.com'), true);
  assert.equal(isValidSearchConsoleSiteUrl('https://www.example.com/path/'), true);
  assert.equal(isValidSearchConsoleSiteUrl('sc-domain:example..com'), false);
  assert.equal(isValidSearchConsoleSiteUrl('https://user@example.com/'), false);
  assert.equal(isValidSearchConsoleSiteUrl('javascript:alert(1)'), false);
});
