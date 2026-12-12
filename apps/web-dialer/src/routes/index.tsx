import { createFileRoute } from '@tanstack/react-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  extractDisplayNumber,
  isDialablePhoneNumber,
  tabTokenHeader,
  type CallOwnerKind,
  type CallOwnership,
} from '@airfiber/protocol'

export const Route = createFileRoute('/')({ component: Home })

type Status = {
  registered: boolean
  registrationStatus: string
  call: {
    id: string | null
    state: string
    remote: string
    direction: string
    reason: string
    statusCode: number
    ownership: CallOwnership
    ownerKind?: CallOwnerKind | null
    ownerLabel?: string | null
  }
  autoAnswer: boolean
  history?: {
    id: string
    remote: string
    direction: 'incoming' | 'outgoing'
    outcome: 'completed' | 'missed' | 'unanswered'
    startedAt: number
    duration: number | null
  }[]
}

// A duplicated tab gets its own token, even if the browser copies sessionStorage.
let tabToken: string | undefined

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  tabToken ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')
  const response = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', [tabTokenHeader]: tabToken },
  })
  if (!response.ok) throw new Error((await response.text()) || 'HTTP ' + response.status)
  return response.json() as Promise<T>
}

type BrowserAudio = {
  callId: string | null
  abort: AbortController
  stream?: MediaStream
  peer?: RTCPeerConnection
  speaker?: HTMLAudioElement
}

function notifyAudioReleased(callId: string, keepalive = false) {
  return api('/api/release-audio', {
    method: 'POST',
    body: JSON.stringify({ callId }),
    keepalive,
    signal: AbortSignal.timeout(2000),
  }).catch(() => {})
}

function waitForIce(peer: RTCPeerConnection, signal: AbortSignal) {
  if (peer.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: unknown) => {
      clearTimeout(timer)
      peer.removeEventListener('icegatheringstatechange', change)
      signal.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve()
    }
    const change = () => {
      if (peer.iceGatheringState === 'complete') finish()
    }
    const abort = () => finish(signal.reason)
    const timer = setTimeout(() => finish(new Error('Timed out gathering audio candidates')), 6000)
    peer.addEventListener('icegatheringstatechange', change)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}

function Home() {
  const [status, setStatus] = useState<Status | null>(null)
  const [number, setNumber] = useState('')
  const [message, setMessage] = useState('')
  const [filter, setFilter] = useState<'all' | 'missed'>('all')
  const [busy, setBusy] = useState(false)
  const [hangingUp, setHangingUp] = useState(false)
  const [audioAttached, setAudioAttached] = useState(false)
  const audio = useRef<BrowserAudio | null>(null)
  const numberInput = useRef<HTMLInputElement>(null)
  const statusRequest = useRef(0)
  const call = status?.call
  const otherOwnsCall = call?.ownership === 'other'
  const apiOwnsCall = otherOwnsCall && call?.ownerKind === 'api'
  const idle = !call || call.state === 'idle'
  const canFocusDialer = idle && !busy && !hangingUp && !otherOwnsCall
  const canDial = canFocusDialer && status?.registered && Boolean(number.trim())
  const incoming = call?.state === 'ringing' && call.direction === 'incoming'

  const focusDialer = useCallback(() => {
    numberInput.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    if (canFocusDialer) focusDialer()
  }, [canFocusDialer, focusDialer])

  const releaseAudio = useCallback(() => {
    const current = audio.current
    if (!current) return
    audio.current = null
    current.abort.abort()
    current.stream?.getTracks().forEach((track) => track.stop())
    current.peer?.close()
    if (current.speaker) {
      current.speaker.srcObject = null
      current.speaker.remove()
    }
  }, [])

  const applyStatus = useCallback(
    (next: Status) => {
      const current = audio.current
      if (current && (next.call.ownership === 'other' || (current.callId && next.call.id !== current.callId))) {
        releaseAudio()
        setAudioAttached(false)
        setBusy(false)
      }
      setStatus(next)
    },
    [releaseAudio],
  )

  const refresh = useCallback(async () => {
    const requestId = ++statusRequest.current
    try {
      const next = await api<Status>('/api/status', { signal: AbortSignal.timeout(2000), cache: 'no-store' })
      if (requestId === statusRequest.current) applyStatus(next)
    } catch {
      if (requestId !== statusRequest.current) return
      if (audio.current) {
        releaseAudio()
        setAudioAttached(false)
        setBusy(false)
      }
      setMessage('Lost contact with the phone service.')
    }
  }, [applyStatus, releaseAudio])

  useEffect(() => {
    void refresh()
    // Continue checking for remote hangup even when the tab is in the background.
    const timer = setInterval(() => {
      if (audio.current || !document.hidden) void refresh()
    }, 2250)
    const pageHide = () => {
      const callId = audio.current?.callId
      if (callId) void notifyAudioReleased(callId, true)
      releaseAudio()
      setAudioAttached(false)
      setBusy(false)
    }
    const pageVisible = () => {
      if (!document.hidden) void refresh()
    }
    window.addEventListener('pagehide', pageHide)
    document.addEventListener('visibilitychange', pageVisible)
    return () => {
      clearInterval(timer)
      window.removeEventListener('pagehide', pageHide)
      document.removeEventListener('visibilitychange', pageVisible)
      statusRequest.current++
      releaseAudio()
    }
  }, [refresh, releaseAudio])

  async function connectAudio(current: BrowserAudio, stream: MediaStream) {
    const signal = current.abort.signal
    const connection = new RTCPeerConnection()
    current.peer = connection
    for (const track of stream.getAudioTracks()) connection.addTrack(track, stream)
    const speaker = document.createElement('audio')
    speaker.autoplay = true
    speaker.setAttribute('playsinline', '')
    speaker.hidden = true
    document.body.append(speaker)
    current.speaker = speaker
    connection.ontrack = (event) => {
      if (signal.aborted) return
      speaker.srcObject = event.streams[0] ?? new MediaStream([event.track])
      void speaker.play().catch(() => {
        if (!signal.aborted) setMessage('The browser blocked speaker playback.')
      })
    }
    await connection.setLocalDescription(await connection.createOffer())
    await waitForIce(connection, signal)
    signal.throwIfAborted()
    const answer = await api<RTCSessionDescriptionInit>('/api/offer', {
      method: 'POST',
      body: JSON.stringify({ ...connection.localDescription!.toJSON(), callId: current.callId }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    })
    await connection.setRemoteDescription(answer)
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: unknown) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        connection.removeEventListener('connectionstatechange', change)
        if (error) reject(error)
        else resolve()
      }
      const change = () => {
        if (connection.connectionState === 'connected') finish()
        if (['failed', 'disconnected', 'closed'].includes(connection.connectionState)) {
          finish(new Error('Audio connection lost.'))
        }
      }
      const abort = () => finish(signal.reason)
      const timer = setTimeout(() => finish(new Error('Timed out connecting call audio')), 8000)
      signal.addEventListener('abort', abort, { once: true })
      connection.addEventListener('connectionstatechange', change)
      change()
    })
    connection.onconnectionstatechange = () => {
      if (!signal.aborted && ['failed', 'disconnected', 'closed'].includes(connection.connectionState)) {
        releaseAudio()
        setAudioAttached(false)
        setMessage('Audio connection lost. The microphone was released.')
        if (current.callId) void notifyAudioReleased(current.callId).then(refresh)
      }
    }
  }

  async function act(action: 'dial' | 'answer' | 'hangup' | 'join') {
    if (status?.call.ownership === 'other' || hangingUp || (busy && action !== 'hangup')) return
    setBusy(true)
    setMessage('')
    const callId = status?.call.id ?? null
    if (action === 'hangup') {
      setHangingUp(true)
      releaseAudio()
      setAudioAttached(false)
      try {
        await api('/api/hangup', { method: 'POST', body: JSON.stringify({ callId }), signal: AbortSignal.timeout(5000) })
        await refresh()
      } catch (error) {
        setMessage(error instanceof Error ? error.message : 'Hangup failed')
        await refresh()
      } finally {
        setHangingUp(false)
        setBusy(false)
      }
      return
    }

    const current: BrowserAudio = { callId: action === 'dial' ? null : callId, abort: new AbortController() }
    const signal = current.abort.signal
    audio.current = current
    let startedCall = false
    try {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        throw new Error('Microphone access requires a trusted HTTPS connection or localhost.')
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: false,
      })
      if (signal.aborted) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }
      current.stream = stream
      if (action !== 'join') {
        const next = await api<Status>('/api/' + action, {
          method: 'POST',
          body: JSON.stringify(action === 'dial' ? { number } : { callId }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        })
        signal.throwIfAborted()
        if (action === 'answer' && next.call.id !== callId) throw new Error('The incoming call ended.')
        current.callId = next.call.id
        statusRequest.current++
        applyStatus(next)
        startedCall = !!current.callId
      }
      if (!current.callId) throw new Error('The call ended before audio was connected.')
      await connectAudio(current, stream)
      if (!signal.aborted) {
        setAudioAttached(true)
        if (action === 'join') await refresh()
      }
    } catch (error) {
      if (signal.aborted) return
      releaseAudio()
      setAudioAttached(false)
      setMessage(error instanceof Error ? error.message : 'Call setup failed')
      if (startedCall) {
        await api('/api/hangup', {
          method: 'POST',
          body: JSON.stringify({ callId: current.callId }),
          signal: AbortSignal.timeout(5000),
        }).catch(() => {})
      } else if (action === 'join' && current.callId) {
        await notifyAudioReleased(current.callId)
      }
      await refresh()
    } finally {
      if (audio.current === current || audio.current === null) setBusy(false)
    }
  }

  const history = status?.history ?? []
  const entries = filter === 'missed' ? history.filter((entry) => entry.outcome === 'missed') : history

  return (
    <main className="phone-shell">
      {otherOwnsCall ? (
        <div className="phone-call-overlay" role="status" aria-atomic="true">
          <div className="phone-call-overlay-card">
            <h1>{apiOwnsCall ? 'Call active via API' : 'Call active in another window or device'}</h1>
            <p>
              {apiOwnsCall
                ? 'A programmatic API call is currently using the voice line. This dialer will unlock automatically when it ends.'
                : 'Use the window that started or answered the call. This dialer will unlock automatically.'}
            </p>
          </div>
        </div>
      ) : null}
      <div className="phone-grid" inert={otherOwnsCall}>
        <section className="phone-panel phone-dialer" aria-label="Dialer">
          <form
            onSubmit={(event) => {
              event.preventDefault()
              if (canDial) void act('dial')
            }}
          >
            {idle ? (
              <input
                ref={numberInput}
                className="phone-number"
                aria-label="Phone number"
                type="tel"
                autoComplete="tel"
                enterKeyHint="go"
                value={number}
                onChange={(event) => setNumber(event.target.value)}
                placeholder="Enter a number"
                disabled={busy}
              />
            ) : (
              <div className="phone-number phone-current" role="status">
                <strong>{extractDisplayNumber(call.remote)}</strong>
                <span>{incoming ? 'Incoming call' : call.state}</span>
              </div>
            )}
            <div className="phone-keys" aria-label="Keypad">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].map((digit) => (
                <button
                  key={digit}
                  type="button"
                  disabled={!idle || busy}
                  onClick={() => {
                    setNumber((value) => value + digit)
                    focusDialer()
                  }}
                >
                  {digit}
                </button>
              ))}
            </div>
            <div className="phone-actions">
              {idle ? (
                <button type="submit" className="phone-primary" disabled={!canDial}>
                  Call
                </button>
              ) : null}
              {incoming ? (
                <button type="button" className="phone-primary" disabled={busy || hangingUp} onClick={() => void act('answer')}>
                  Answer
                </button>
              ) : null}
              {!idle ? (
                <button type="button" className="phone-hangup" disabled={hangingUp} onClick={() => void act('hangup')}>
                  {incoming ? 'Decline' : 'Hang up'}
                </button>
              ) : null}
            </div>
          </form>
          {call?.state === 'active' && !audioAttached ? (
            <button className="phone-audio" type="button" disabled={busy || hangingUp} onClick={() => void act('join')}>
              Join call audio
            </button>
          ) : null}
          {message || (idle && status && !status.registered) ? (
            <p className="phone-error" role="status">
              {message || status?.registrationStatus}
            </p>
          ) : null}
        </section>

        <section className="phone-panel phone-history" aria-labelledby="history">
          <div className="phone-panel-header phone-history-header">
            <h2 id="history">Call history</h2>
            <div className="phone-filters" aria-label="Filter call history">
              <button
                type="button"
                aria-pressed={filter === 'all'}
                onClick={(event) => {
                  setFilter('all')
                  if (canFocusDialer && event.detail > 0) focusDialer()
                }}
              >
                All
              </button>
              <button
                type="button"
                aria-pressed={filter === 'missed'}
                onClick={(event) => {
                  setFilter('missed')
                  if (canFocusDialer && event.detail > 0) focusDialer()
                }}
              >
                Missed
              </button>
            </div>
          </div>
          <div key={filter} className="phone-history-scroll" role="region" aria-label="Call history entries" tabIndex={0}>
            {entries.length ? (
              <ul className="phone-log">
                {entries.map((entry) => {
                  const remote = extractDisplayNumber(entry.remote)
                  const dialable = isDialablePhoneNumber(remote)
                  return (
                    <li key={entry.id}>
                      <div className="phone-log-entry">
                        <strong data-missed={entry.outcome === 'missed'}>{remote}</strong>
                        <span>
                          {entry.outcome === 'missed'
                            ? 'Missed'
                            : entry.outcome === 'unanswered'
                              ? 'Outgoing · Unanswered'
                              : entry.direction === 'incoming'
                                ? 'Incoming'
                                : 'Outgoing'}
                          {entry.duration !== null ? ' · ' + formatDuration(entry.duration) : ''}
                        </span>
                      </div>
                      <time dateTime={new Date(entry.startedAt).toISOString()}>
                        {new Date(entry.startedAt).toLocaleString(undefined, {
                          month: 'short',
                          day: 'numeric',
                          hour: 'numeric',
                          minute: '2-digit',
                        })}
                      </time>
                      <button
                        type="button"
                        disabled={!dialable || !idle || busy}
                        aria-label={`Use ${remote} in dialer`}
                        onClick={() => {
                          setNumber(remote)
                          focusDialer()
                        }}
                      >
                        Redial
                      </button>
                    </li>
                  )
                })}
              </ul>
            ) : (
              <div className="phone-empty">
                <strong>{filter === 'missed' ? 'No missed calls' : 'No calls yet'}</strong>
              </div>
            )}
          </div>
        </section>
      </div>
    </main>
  )
}

function formatDuration(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}
