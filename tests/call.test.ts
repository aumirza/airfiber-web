import { expect, test } from 'bun:test'
import { CallSession, LineBusyError, normalizePhoneNumber } from '@airfiber/protocol'

test('the microphone is forwarded only after a call connects and until hangup starts', () => {
  const session = new CallSession()
  expect(session.matches(null)).toBe(false)
  for (const state of ['dialing', 'ringing']) {
    session.update(state)
    expect(session.allowsMicrophone(state)).toBe(false)
  }

  session.update('active')
  expect(session.allowsMicrophone('active')).toBe(true)
  session.ending = true
  expect(session.allowsMicrophone('active')).toBe(false)
})

test('a delayed offer cannot attach to a later call', () => {
  const session = new CallSession()
  session.update('ringing')
  const first = session.id
  session.update('active')
  expect(session.matches(first)).toBe(true)
  session.update('idle')
  expect(session.matches(first)).toBe(false)

  session.update('ringing')
  expect(session.matches(first)).toBe(false)
  expect(session.matches(session.id)).toBe(true)
})

test('unified ownership tracks browser vs api owners and throws LineBusyError on conflict', () => {
  const session = new CallSession()
  session.update('active')
  const browserTab = 'a'.repeat(32)
  const apiToken = 'api_test_token_123456'

  session.claim(browserTab, 1000, 'browser')
  expect(session.ownerKind).toBe('browser')
  expect(session.ownership(browserTab)).toBe('self')
  expect(session.ownership(apiToken)).toBe('other')
  expect(() => session.claim(apiToken, 1000, 'api')).toThrow(LineBusyError)

  session.release(browserTab)
  session.claim(apiToken, 1000, 'api', 'Webhook stream')
  expect(session.ownerKind).toBe('api')
  expect(session.ownerLabel).toBe('Webhook stream')
  expect(session.ownership(browserTab)).toBe('other')
})

test('phone normalization requires full 10-digit numbers and formats Indian mobile numbers', () => {
  expect(normalizePhoneNumber('+91 98765-43210')).toBe('09876543210')
  expect(normalizePhoneNumber('9876543210')).toBe('09876543210')
  expect(normalizePhoneNumber('03322345678')).toBe('03322345678')
  expect(() => normalizePhoneNumber('2234567')).toThrow('area code')
  expect(() => normalizePhoneNumber('abc')).toThrow('area code')
})
