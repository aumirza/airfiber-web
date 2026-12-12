import { createFileRoute } from '@tanstack/react-router'
import { ArrowPathIcon } from '@heroicons/react/20/solid'
import { useCallback, useEffect, useState } from 'react'
import type { CallRecord } from '@airfiber/protocol'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Heading } from '@/components/ui/heading'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectContent } from '@/components/ui/native-select'
import { Note } from '@/components/ui/note'
import { TextField } from '@/components/ui/text-field'
import { adminApi, formatDuration, formatTimestamp } from '../lib/api'

export const Route = createFileRoute('/calls')({ component: CallsPage })

function CallsPage() {
  const [calls, setCalls] = useState<CallRecord[]>([])
  const [direction, setDirection] = useState('')
  const [status, setStatus] = useState('')
  const [query, setQuery] = useState('')
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [error, setError] = useState('')

  const refresh = useCallback(async () => {
    try {
      const params = new URLSearchParams({ limit: '100' })
      if (direction) params.set('direction', direction)
      if (status) params.set('status', status)
      if (query.trim()) params.set('q', query.trim())
      const res = await adminApi<{ calls: CallRecord[] }>(`/admin/calls?${params.toString()}`)
      setCalls(res.calls)
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load calls')
    }
  }, [direction, status, query])

  useEffect(() => {
    void refresh()
  }, [refresh])

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Heading level={1}>Call Logs &amp; Recordings</Heading>
          <p className="mt-1 text-sm text-muted-foreground">
            Inspect SIP status codes, API key attribution, metadata, and stereo WAV recordings.
          </p>
        </div>
        <Button intent="outline" size="sm" onPress={() => void refresh()}>
          <ArrowPathIcon className="size-4" />
          Refresh
        </Button>
      </div>

      <Card className="[--card-spacing:--spacing(4)]">
        <CardContent className="grid gap-3 sm:grid-cols-[1.5fr_1fr_1fr]">
          <TextField aria-label="Search calls" value={query} onChange={setQuery}>
            <Input placeholder="Search Call SID, phone number, or API key…" />
          </TextField>
          <NativeSelect>
            <NativeSelectContent
              aria-label="Filter direction"
              value={direction}
              onChange={(e) => setDirection(e.target.value)}
            >
              <option value="">All directions</option>
              <option value="outgoing">Outgoing</option>
              <option value="incoming">Incoming</option>
            </NativeSelectContent>
          </NativeSelect>
          <NativeSelect>
            <NativeSelectContent
              aria-label="Filter status"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="">All statuses</option>
              <option value="active">Active</option>
              <option value="completed">Completed</option>
              <option value="unanswered">Unanswered</option>
              <option value="missed">Missed</option>
              <option value="failed">Failed</option>
              <option value="rejected">Rejected</option>
            </NativeSelectContent>
          </NativeSelect>
        </CardContent>
      </Card>

      {error ? <Note intent="danger">{error}</Note> : null}

      <Card className="py-0">
        {calls.length ? (
          <ul className="divide-y divide-border">
            {calls.map((call) => {
              const expanded = expandedId === call.id
              return (
                <li key={call.id} className="space-y-3 p-4 sm:px-6">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold tabular-nums">
                          {call.direction === 'outgoing' ? call.to : call.from}
                        </span>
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
                          {call.direction} · {call.status}
                        </Badge>
                        {call.apiKeyName ? <Badge intent="primary">Key: {call.apiKeyName}</Badge> : null}
                        {call.sipCode ? <Badge intent="outline">SIP {call.sipCode}</Badge> : null}
                      </div>
                      <div className="truncate font-mono text-xs text-muted-foreground">
                        {call.id} · From {call.from || '—'} → {call.to || '—'}
                      </div>
                    </div>

                    <div className="flex items-center gap-3 text-xs">
                      <span className="font-medium tabular-nums">{formatDuration(call.duration)}</span>
                      <span className="text-muted-foreground">{formatTimestamp(call.startedAt)}</span>
                      <Button
                        intent="outline"
                        size="xs"
                        onPress={() => setExpandedId(expanded ? null : call.id)}
                      >
                        {expanded ? 'Hide' : 'Details'}
                      </Button>
                    </div>
                  </div>

                  {expanded ? (
                    <div className="space-y-3 rounded-lg border border-border bg-muted/50 p-4 text-xs">
                      <div className="grid gap-2 sm:grid-cols-3">
                        <div>
                          <span className="text-muted-foreground">Reason:</span> {call.reason || '—'}
                        </div>
                        <div>
                          <span className="text-muted-foreground">Answered:</span> {formatTimestamp(call.answeredAt)}
                        </div>
                        <div>
                          <span className="text-muted-foreground">Ended:</span> {formatTimestamp(call.endedAt)}
                        </div>
                      </div>

                      {call.recordingPath ? (
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between">
                            <span className="font-medium">Stereo WAV Recording (L: Caller · R: API)</span>
                            <a
                              href={`/admin/calls/${call.id}/recording`}
                              download={`${call.id}.wav`}
                              className="font-medium text-primary underline"
                            >
                              Download WAV
                            </a>
                          </div>
                          <audio controls src={`/admin/calls/${call.id}/recording`} className="h-9 w-full" />
                        </div>
                      ) : null}

                      {call.metadata ? (
                        <div>
                          <div className="mb-1 text-muted-foreground">Metadata</div>
                          <pre className="overflow-x-auto rounded-lg border border-border bg-card p-3 font-mono">
                            {JSON.stringify(call.metadata, null, 2)}
                          </pre>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        ) : (
          <div className="p-8 text-center text-sm text-muted-foreground">No calls match your current filter.</div>
        )}
      </Card>
    </div>
  )
}
