export const SITE_ISSUE_CATEGORIES = Object.freeze([
  'Homepage load time',
  'Homepage availability',
  'News',
  'Contact'
]);

export const SITE_ISSUE_SHEET_HEADERS = [
  'Website URL',
  'Check Status',
  'Issue Details',
  'Last Checked'
];

export function categorizeSiteIssue(issue) {
  const text = String(issue || '');
  if (text.startsWith('Main website is slow') || text.startsWith('Main website took longer')) return 'Homepage load time';
  if (text.startsWith('Main website')) return 'Homepage availability';
  if (/^(Desktop|Mobile) News:/.test(text)) return 'News';
  if (/^(Desktop|Mobile) Contact:/.test(text)) return 'Contact';
  return null;
}

export function siteIssueRows(websites, category) {
  if (!SITE_ISSUE_CATEGORIES.includes(category)) throw new Error('Choose a valid Site Check issue category.');

  return [...websites]
    .filter((website) => website.active !== false && website.lastCheck)
    .sort((first, second) => (first.sortOrder ?? 0) - (second.sortOrder ?? 0))
    .flatMap((website) => {
      const check = website.lastCheck;
      const issues = (check.issues || []).filter((issue) => categorizeSiteIssue(issue) === category);
      if (!issues.length) return [];
      return [[
        website.url,
        check.status || '',
        issues.join('; '),
        check.finishedAt || check.updatedAt || website.updatedAt || ''
      ]];
    });
}
