import { XMLParser } from 'fast-xml-parser'
import type { CallAction, MediaEncoding } from '@airfiber/protocol'

interface OrderedXmlNode {
  [tag: string]: unknown
  ':@'?: Record<string, string>
}

const xmlParser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  trimValues: true,
})

export function isTwimlContent(body: string, contentType?: string | null): boolean {
  if (contentType && /\b(xml|twiml)\b/i.test(contentType)) return true
  return body.trimStart().startsWith('<')
}

function getTagName(node: OrderedXmlNode): string | null {
  for (const key of Object.keys(node)) {
    if (key !== ':@' && key !== '#text') return key
  }
  return null
}

function getText(children: unknown): string {
  if (!Array.isArray(children)) return ''
  let out = ''
  for (const child of children) {
    if (child && typeof child === 'object' && '#text' in child) {
      out += String((child as { '#text': unknown })['#text'])
    }
  }
  return out.trim()
}

function getAttr(node: OrderedXmlNode, name: string): string | undefined {
  const attrs = node[':@']
  if (!attrs) return undefined
  const direct = attrs[`@_${name}`]
  if (direct !== undefined) return String(direct)
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(attrs)) {
    if (k.toLowerCase() === `@_${lower}`) return String(v)
  }
  return undefined
}

function parseStreamNode(streamNode: OrderedXmlNode): CallAction | null {
  const url = getAttr(streamNode, 'url')?.trim()
  if (!url) return null

  const parameters: Record<string, string> = {}
  const children = streamNode.Stream
  if (Array.isArray(children)) {
    for (const child of children as OrderedXmlNode[]) {
      if (getTagName(child)?.toLowerCase() === 'parameter') {
        const name = getAttr(child, 'name')
        const value = getAttr(child, 'value')
        if (name && value !== undefined) parameters[name] = value
      }
    }
  }

  // Twilio <Stream> defaults to 8 kHz G.711 µ-law; allow explicit opt-in to pcm_16000
  const encRaw = (getAttr(streamNode, 'encoding') || parameters.encoding || '').toLowerCase()
  const encoding: MediaEncoding = encRaw === 'pcm_16000' ? 'pcm_16000' : 'mulaw_8000'

  return {
    action: 'stream',
    url,
    encoding,
    parameters: Object.keys(parameters).length > 0 ? parameters : undefined,
  }
}

/**
 * Parses standard Twilio TwiML XML (<Response>...</Response>) into AirFiber CallAction[].
 * Supports <Connect><Stream>, <Start><Stream>, <Play>, <Gather>, <Pause>, <Reject>, and <Hangup>.
 */
export function parseTwiml(xml: string): CallAction[] {
  const parsed = xmlParser.parse(xml) as OrderedXmlNode[]
  if (!Array.isArray(parsed)) throw new Error('Invalid TwiML XML')

  const responseNode = parsed.find((node) => getTagName(node)?.toLowerCase() === 'response')
  if (!responseNode) throw new Error('TwiML must contain a <Response> root element')

  const rootTag = getTagName(responseNode)!
  const children = responseNode[rootTag]
  if (!Array.isArray(children)) return []

  const actions: CallAction[] = []

  for (const child of children as OrderedXmlNode[]) {
    const tag = getTagName(child)
    if (!tag) continue
    const lower = tag.toLowerCase()

    if (lower === 'connect' || lower === 'start') {
      const nested = child[tag]
      if (Array.isArray(nested)) {
        for (const sub of nested as OrderedXmlNode[]) {
          if (getTagName(sub)?.toLowerCase() === 'stream') {
            const streamAction = parseStreamNode(sub)
            if (streamAction) actions.push(streamAction)
          }
        }
      }
    } else if (lower === 'play') {
      const url = getText(child[tag])
      const loopAttr = getAttr(child, 'loop')
      const loop = loopAttr ? Number(loopAttr) : undefined
      if (url) {
        actions.push({
          action: 'play',
          url,
          ...(loop && Number.isFinite(loop) ? { loop } : {}),
        })
      }
    } else if (lower === 'gather') {
      const actionUrl = getAttr(child, 'action')
      if (!actionUrl) continue
      const numDigitsAttr = getAttr(child, 'numDigits')
      const timeoutAttr = getAttr(child, 'timeout')
      const finishOnKey = getAttr(child, 'finishOnKey')
      const bargeInAttr = getAttr(child, 'bargeIn')

      let playSpec: { url?: string } | undefined
      const nested = child[tag]
      if (Array.isArray(nested)) {
        for (const sub of nested as OrderedXmlNode[]) {
          const subTag = getTagName(sub)
          if (subTag?.toLowerCase() === 'play') {
            const url = getText(sub[subTag])
            if (url) {
              playSpec = { url }
              break
            }
          }
        }
      }

      actions.push({
        action: 'gather',
        actionUrl,
        ...(numDigitsAttr ? { numDigits: Number(numDigitsAttr) } : {}),
        ...(timeoutAttr ? { timeoutSeconds: Number(timeoutAttr) } : {}),
        ...(finishOnKey !== undefined ? { finishOnKey } : {}),
        ...(bargeInAttr !== undefined ? { bargeIn: bargeInAttr !== 'false' } : {}),
        ...(playSpec ? { play: playSpec } : {}),
      })
    } else if (lower === 'pause') {
      const lengthAttr = getAttr(child, 'length')
      const seconds = lengthAttr ? Number(lengthAttr) : 1
      actions.push({ action: 'pause', seconds: Number.isFinite(seconds) ? seconds : 1 })
    } else if (lower === 'reject') {
      const reason = getAttr(child, 'reason')?.toLowerCase() === 'busy' ? 'busy' : 'decline'
      actions.push({ action: 'reject', reason })
    } else if (lower === 'hangup') {
      actions.push({ action: 'hangup' })
    }
  }

  return actions
}
