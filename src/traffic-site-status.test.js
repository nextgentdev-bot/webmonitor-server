import test from 'node:test'
import assert from 'node:assert/strict'
import { buildTrafficSiteStatusUpdate } from './traffic-site-status.js'

test('pausing requires and stores a trimmed reason and timestamp', () => {
  const now = new Date('2026-12-15T00:00:00.000Z')
  const result = buildTrafficSiteStatusUpdate('pause', '  Maintenance  ', now)

  assert.deepEqual(result, {
    update: { active: false, pauseReason: 'Maintenance', pausedAt: now }
  })
})

test('pausing rejects an empty reason and limits its length', () => {
  assert.deepEqual(buildTrafficSiteStatusUpdate('pause', '  '), {
    error: 'A pause reason is required.'
  })
  const result = buildTrafficSiteStatusUpdate('pause', 'r'.repeat(350))
  assert.equal(result.update.pauseReason.length, 300)
})

test('resuming clears the saved pause reason and timestamp', () => {
  assert.deepEqual(buildTrafficSiteStatusUpdate('resume'), {
    update: { active: true, pauseReason: '', pausedAt: null }
  })
})
