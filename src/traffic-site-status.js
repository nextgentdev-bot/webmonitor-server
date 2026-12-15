const MAX_PAUSE_REASON_LENGTH = 300

export function buildTrafficSiteStatusUpdate(action, pauseReason, now = new Date()) {
  if (!['pause', 'resume'].includes(action)) {
    return { error: 'Choose pause or resume for the selected Traffic Check websites.' }
  }

  if (action === 'resume') {
    return { update: { active: true, pauseReason: '', pausedAt: null } }
  }

  const reason = String(pauseReason || '').trim().slice(0, MAX_PAUSE_REASON_LENGTH)
  if (!reason) return { error: 'A pause reason is required.' }

  return { update: { active: false, pauseReason: reason, pausedAt: now } }
}
