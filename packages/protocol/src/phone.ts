export const PHONE_INPUT_PATTERN = /^\+?[0-9\s()-]{7,24}$/

export interface NormalizedPhone {
  digits: string
}

/**
 * Validates and normalizes an Indian/E.164 phone number matching native/sip_bridge.cpp `destination()`.
 * Rejects numbers shorter than 10 digits (e.g. landline numbers missing their area code).
 */
export function normalizePhoneNumber(input: string): string {
  let cleaned = input.replace(/[^0-9+]/g, '')
  const hasIndiaCountryCode = cleaned.startsWith('+91')
  if (hasIndiaCountryCode) cleaned = cleaned.slice(3)
  else if (cleaned.startsWith('+')) cleaned = cleaned.slice(1)

  if (cleaned.length < 10) {
    throw new Error('Enter the full phone number, including the area code for landlines')
  }
  if (cleaned.length > 16 || !/^[0-9]+$/.test(cleaned)) {
    throw new Error('Enter a valid phone number')
  }
  if (cleaned.length === 10 && (hasIndiaCountryCode || (cleaned[0] >= '6' && cleaned[0] <= '9'))) {
    cleaned = '0' + cleaned
  } else if (cleaned.length === 12 && cleaned.startsWith('91') && cleaned[2] >= '6' && cleaned[2] <= '9') {
    cleaned = '0' + cleaned.slice(2)
  }
  return cleaned
}

export function isDialablePhoneNumber(input: string): boolean {
  try {
    normalizePhoneNumber(input)
    return true
  } catch {
    return false
  }
}

export function extractDisplayNumber(remote: string): string {
  return remote.match(/sips?:([^@;>]+)/i)?.[1] || remote || 'Unknown caller'
}
