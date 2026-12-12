import { createFileRoute, Link } from '@tanstack/react-router'
import { useCallback, useEffect, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button, buttonStyles } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Heading } from '@/components/ui/heading'
import { Input } from '@/components/ui/input'
import { Note } from '@/components/ui/note'
import { TextField } from '@/components/ui/text-field'
import { adminApi, formatDuration, formatTimestamp, type OverviewResponse } from '../lib/api'

export const Route = createFileRoute('/')({ component: OverviewPage })

function OverviewPage() {
  const [data, setData] = useState<OverviewResponse | null>(null)
  const [error, setError] = useState('')
  const [dtmfInput, setDtmfInput] = useState('')
  const [busyAction, setBusyAction] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const refresh = useCallback(async () => {
    try {
      const next = await adminApi<OverviewResponse>('/admin/overview')
      setData(next)
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reach voice-api')
    }
  }, [])

  useEffect(() => {
    void refresh()
    const poll = setInterval(() => void refresh(), 2000)
    const tick = setInterval(() => setNowMs(Date.now()), 1000)
    return () => {
      clearInterval(poll)
      clearInterval(tick)
    }
  }, [refresh])

  async function callControl(callId: string, action: 'hangup' | 'transfer' | 'dtmf') {
    setBusyAction(true)
    setError('')
    try {
      await adminApi(`/admin/calls/${callId}/${action}`, {
        method: 'POST',
        body: JSON.stringify(action === 'dtmf' ? { digits: dtmfInput } : {}),
      })
      if (action === 'dtmf') setDtmfInput('')
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed')
    } finally {
      setBusyAction(false)
    }
  }

  const active = data?.activeCall
  const elapsedSec = active ? Math.max(0, Math.floor((nowMs - (active.answeredAt ?? active.startedAt)) / 1000)) : 0

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Heading level={1}>Voice Line Overview</Heading>
          <p className="mt-1 text-sm text-muted-foreground">
            Single-channel Jio AirFiber gateway · Twilio-compatible REST, TwiML &amp; Media Streams
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Link to="/keys" className={buttonStyles({ intent: 'outline', size: 'sm' })}>
            Manage API Keys
          </Link>
          <Link to="/playground" className={buttonStyles({ intent: 'primary', size: 'sm' })}>
            Place Test Call
          </Link>
        </div>
      </div>

      {error ? <Note intent="danger">{error}</Note> : null}

      <Card>
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2.5">
            <span className="tabular-nums">{data?.line.line || 'Unprovisioned'}</span>
            <Badge intent={data?.line.registered ? 'success' : 'danger'}>
              {data?.line.registrationStatus || 'Connecting…'}
            </Badge>
          </CardTitle>
          <CardDescription>
            Single-call lock:{' '}
            <strong className="font-medium text-foreground">
              {data?.line.busy
                ? data.line.ownerKind === 'browser'
                  ? 'Locked by Browser Dialer (API calls fail fast with 409)'
                  : 'Locked by Active API Call (Browser Dialer locked)'
                : 'Idle — Ready for Browser or API calls'}
            </strong>
          </CardDescription>
          <CardAction className="text-right text-xs text-muted-foreground space-y-1">
            <div>
              API Auth:{' '}
              <strong className="font-medium text-foreground">Always enforced</strong>
            </div>
            <div>
              Inbound:{' '}
              <span className="font-mono text-foreground">
                {data?.settings.inboundWebhookUrl || 'Rings browser'}
              </span>
            </div>
          </CardAction>
        </CardHeader>

        {active ? (
          <CardContent>
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-border bg-muted/60 p-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Badge intent="warning" className="tabular-nums">
                    Live {active.direction} · {formatDuration(elapsedSec)}
                  </Badge>
                  {active.record ? <Badge intent="info">Recording WAV</Badge> : null}
                </div>
                <div className="text-base font-semibold tabular-nums">
                  {active.direction === 'outgoing' ? active.to : active.from}
                </div>
                <div className="font-mono text-xs text-muted-foreground">
                  {active.id}
                  {active.apiKeyName ? ` · Key: ${active.apiKeyName}` : ''}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <form
                  className="flex items-center gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (dtmfInput.trim()) void callControl(active.id, 'dtmf')
                  }}
                >
                  <TextField aria-label="DTMF digits" value={dtmfInput} onChange={setDtmfInput} className="w-28">
                    <Input placeholder="DTMF (12#)" className="font-mono text-xs" />
                  </TextField>
                  <Button type="submit" intent="outline" size="sm" isDisabled={busyAction || !dtmfInput.trim()}>
                    Send
                  </Button>
                </form>
                <Button
                  intent="secondary"
                  size="sm"
                  isDisabled={busyAction}
                  onPress={() => void callControl(active.id, 'transfer')}
                >
                  Transfer to Browser
                </Button>
                <Button
                  intent="danger"
                  size="sm"
                  isDisabled={busyAction}
                  onPress={() => void callControl(active.id, 'hangup')}
                >
                  Hang Up
                </Button>
              </div>
            </div>
          </CardContent>
        ) : null}
      </Card>

      <section className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Card className="[--card-spacing:--spacing(4)]">
          <CardHeader>
            <CardDescription>Total API Calls</CardDescription>
            <CardTitle className="text-2xl tabular-nums">{data?.stats.totalCalls ?? 0}</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            {data?.stats.outgoingCalls ?? 0} outgoing · {data?.stats.incomingCalls ?? 0} incoming
          </CardContent>
        </Card>

        <Card className="[--card-spacing:--spacing(4)]">
          <CardHeader>
            <CardDescription>Completed</CardDescription>
            <CardTitle className="text-2xl tabular-nums">{data?.stats.completedCalls ?? 0}</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">Answered &amp; finished</CardContent>
        </Card>

        <Card className="[--card-spacing:--spacing(4)]">
          <CardHeader>
            <CardDescription>Total Talk Time</CardDescription>
            <CardTitle className="text-2xl tabular-nums">
              {formatDuration(data?.stats.totalDurationSec ?? 0)}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">mm:ss across API calls</CardContent>
        </Card>

        <Card className="[--card-spacing:--spacing(4)]">
          <CardHeader>
            <CardDescription>Active API Keys</CardDescription>
            <CardTitle className="text-2xl tabular-nums">{data?.auth.activeKeys ?? 0}</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            {data?.auth.activeKeys || data?.auth.envApiTokenSet
              ? 'Bearer & Twilio Basic active'
              : 'Create a key to authorize API clients'}
          </CardContent>
        </Card>
      </section>

      <Card>
        <CardHeader>
          <CardTitle>Recent API Calls</CardTitle>
          <CardDescription>Latest outbound and inbound webhook calls handled by voice-api</CardDescription>
          <CardAction>
            <Link to="/calls" className={buttonStyles({ intent: 'plain', size: 'xs' })}>
              View all →
            </Link>
          </CardAction>
        </CardHeader>
        <CardContent className="px-0">
          {data?.recentCalls.length ? (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-y border-border bg-muted/50 text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-6 py-2.5 font-medium">Direction / Number</th>
                    <th className="px-4 py-2.5 font-medium">Status</th>
                    <th className="px-4 py-2.5 font-medium">API Key</th>
                    <th className="px-4 py-2.5 font-medium">Duration</th>
                    <th className="px-6 py-2.5 text-right font-medium">Started</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {data.recentCalls.map((call) => (
                    <tr key={call.id} className="hover:bg-muted/30">
                      <td className="px-6 py-3">
                        <div className="font-medium tabular-nums">
                          {call.direction === 'outgoing' ? call.to : call.from}
                        </div>
                        <div className="font-mono text-xs text-muted-foreground">
                          {call.direction} · {call.id.slice(0, 14)}…
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <Badge
                          intent={
                            call.status === 'completed'
                              ? 'success'
                              : call.status === 'active'
                                ? 'warning'
                                : call.status === 'failed' || call.status === 'rejected'
                                  ? 'danger'
                                  : 'secondary'
                          }
                          className="capitalize"
                        >
                          {call.status}
                        </Badge>
                      </td>
                      <td className="px-4 py-3 text-xs text-muted-foreground">{call.apiKeyName || '—'}</td>
                      <td className="px-4 py-3 text-xs tabular-nums">{formatDuration(call.duration)}</td>
                      <td className="px-6 py-3 text-right text-xs text-muted-foreground">
                        {formatTimestamp(call.startedAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="px-6 py-8 text-center text-sm text-muted-foreground">
              No programmatic calls recorded yet. Try placing one from the{' '}
              <Link to="/playground" className="font-medium text-foreground underline">
                Playground
              </Link>
              .
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
