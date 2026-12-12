import { createFileRoute } from '@tanstack/react-router'
import { CheckIcon, ClipboardDocumentIcon, KeyIcon } from '@heroicons/react/20/solid'
import { useCallback, useEffect, useState } from 'react'
import type { ApiKeyRecord } from '@airfiber/protocol'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Label } from '@/components/ui/field'
import { Heading } from '@/components/ui/heading'
import { Input } from '@/components/ui/input'
import { Note } from '@/components/ui/note'
import { TextField } from '@/components/ui/text-field'
import { adminApi, formatTimestamp, type KeysListResponse } from '../lib/api'

export const Route = createFileRoute('/keys')({ component: KeysPage })

function KeysPage() {
  const [data, setData] = useState<KeysListResponse | null>(null)
  const [name, setName] = useState('')
  const [notes, setNotes] = useState('')
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')
  const [revealed, setRevealed] = useState<{ key: ApiKeyRecord; plaintext: string } | null>(null)
  const [copied, setCopied] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const next = await adminApi<KeysListResponse>('/admin/keys')
      setData(next)
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load API keys')
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault()
    if (!name.trim()) return
    setCreating(true)
    setError('')
    try {
      const created = await adminApi<{ key: ApiKeyRecord; plaintext: string }>('/admin/keys', {
        method: 'POST',
        body: JSON.stringify({ name: name.trim(), notes: notes.trim() }),
      })
      setRevealed(created)
      setName('')
      setNotes('')
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create API key')
    } finally {
      setCreating(false)
    }
  }

  async function handleRevoke(id: string) {
    setError('')
    try {
      await adminApi(`/admin/keys/${id}/revoke`, { method: 'POST' })
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke key')
    }
  }

  async function handleDelete(id: string) {
    setError('')
    try {
      await adminApi(`/admin/keys/${id}`, { method: 'DELETE' })
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete key')
    }
  }

  function copyText(label: string, text: string) {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(label)
      setTimeout(() => setCopied((prev) => (prev === label ? null : prev)), 1800)
    })
  }

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8089'

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Heading level={1}>API Keys</Heading>
          <p className="mt-1 text-sm text-muted-foreground">
            Mint keys for LAN apps. Keys work with both <span className="font-mono">Bearer</span> auth (
            <span className="font-mono">/v1/*</span>) and Twilio <span className="font-mono">Basic</span> auth (
            <span className="font-mono">/2010-04-01/*</span>).
          </p>
        </div>
        <Badge intent="success">API Authentication Always Enforced</Badge>
      </div>

      {error ? <Note intent="danger">{error}</Note> : null}

      {revealed ? (
        <Note intent="success" indicator={false} className="block space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="font-semibold">API Key Created — Copy This Secret Now</div>
              <p className="mt-0.5 text-xs opacity-85">
                Only the SHA-256 hash is saved in SQLite. You won&apos;t be able to view the full key again after dismissing this box.
              </p>
            </div>
            <Button intent="outline" size="xs" onPress={() => setRevealed(null)}>
              Dismiss
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <code className="min-w-[240px] flex-1 break-all rounded-lg border border-border bg-card px-3 py-2 font-mono text-xs text-foreground">
              {revealed.plaintext}
            </code>
            <Button size="sm" onPress={() => copyText('secret', revealed.plaintext)}>
              {copied === 'secret' ? <CheckIcon className="size-4" /> : <ClipboardDocumentIcon className="size-4" />}
              {copied === 'secret' ? 'Copied' : 'Copy Key'}
            </Button>
          </div>

          <div className="grid gap-3 text-xs md:grid-cols-2">
            <div className="space-y-1.5 rounded-lg border border-border bg-card p-3 text-foreground">
              <div className="flex items-center justify-between font-medium">
                <span>Native REST (curl)</span>
                <Button
                  intent="plain"
                  size="xs"
                  onPress={() =>
                    copyText(
                      'curl',
                      `curl -X POST ${origin}/v1/calls \\\n  -H "Authorization: Bearer ${revealed.plaintext}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"to":"+919876543210","actions":[{"action":"stream","url":"ws://YOUR_APP:3000/stream","encoding":"pcm_16000"}]}'`,
                    )
                  }
                >
                  {copied === 'curl' ? 'Copied' : 'Copy'}
                </Button>
              </div>
              <pre className="overflow-x-auto font-mono text-[11px] text-muted-foreground">
{`curl ${origin}/v1/line \\
  -H "Authorization: Bearer ${revealed.plaintext}"`}
              </pre>
            </div>

            <div className="space-y-1.5 rounded-lg border border-border bg-card p-3 text-foreground">
              <div className="flex items-center justify-between font-medium">
                <span>Twilio SDK (Basic Auth)</span>
                <Button
                  intent="plain"
                  size="xs"
                  onPress={() =>
                    copyText(
                      'twilio',
                      `const client = twilio('AC_LOCAL', '${revealed.plaintext}', {\n  httpClient: new LocalTwilioHttpClient('${origin}'),\n})`,
                    )
                  }
                >
                  {copied === 'twilio' ? 'Copied' : 'Copy'}
                </Button>
              </div>
              <pre className="overflow-x-auto font-mono text-[11px] text-muted-foreground">
{`twilio('AC_LOCAL', '${revealed.plaintext}', {
  httpClient: new LocalTwilioHttpClient('${origin}')
})`}
              </pre>
            </div>
          </div>
        </Note>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Create New API Key</CardTitle>
          <CardDescription>Assign a separate key per integration so call logs track which app dialed.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={(e) => void handleCreate(e)} className="grid items-end gap-4 sm:grid-cols-[1fr_1.4fr_auto]">
            <TextField value={name} onChange={setName} isRequired>
              <Label>Application Name</Label>
              <Input placeholder="e.g. ElevenLabs Bridge" />
            </TextField>
            <TextField value={notes} onChange={setNotes}>
              <Label>Notes (optional)</Label>
              <Input placeholder="e.g. Outbound appointment reminders on LAN" />
            </TextField>
            <Button type="submit" isDisabled={creating || !name.trim()}>
              <KeyIcon className="size-4" />
              {creating ? 'Creating…' : 'Generate Key'}
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Issued Keys ({data?.keys.length ?? 0})</CardTitle>
          <CardDescription>Revoking a key blocks requests immediately; hashes are stored in SQLite.</CardDescription>
          {data?.envApiTokenSet ? (
            <CardAction>
              <Badge intent="info">Env API_TOKEN active</Badge>
            </CardAction>
          ) : null}
        </CardHeader>
        <CardContent className="px-0">
          {data?.keys.length ? (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-y border-border bg-muted/50 text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-6 py-2.5 font-medium">Name</th>
                    <th className="px-4 py-2.5 font-medium">Key Prefix</th>
                    <th className="px-4 py-2.5 font-medium">Calls / Reqs</th>
                    <th className="px-4 py-2.5 font-medium">Last Used</th>
                    <th className="px-4 py-2.5 font-medium">Status</th>
                    <th className="px-6 py-2.5 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {data.keys.map((k) => {
                    const revoked = Boolean(k.revokedAt)
                    return (
                      <tr key={k.id} className={revoked ? 'opacity-60' : 'hover:bg-muted/30'}>
                        <td className="px-6 py-3">
                          <div className="font-medium">{k.name}</div>
                          {k.notes ? <div className="text-xs text-muted-foreground">{k.notes}</div> : null}
                        </td>
                        <td className="px-4 py-3 font-mono text-xs">{k.prefix}…</td>
                        <td className="px-4 py-3 text-xs tabular-nums">
                          {k.callCount} calls · {k.requestCount} reqs
                        </td>
                        <td className="px-4 py-3 text-xs text-muted-foreground">{formatTimestamp(k.lastUsedAt)}</td>
                        <td className="px-4 py-3">
                          <Badge intent={revoked ? 'danger' : 'success'}>{revoked ? 'Revoked' : 'Active'}</Badge>
                        </td>
                        <td className="space-x-2 whitespace-nowrap px-6 py-3 text-right">
                          {!revoked ? (
                            <Button intent="outline" size="xs" onPress={() => void handleRevoke(k.id)}>
                              Revoke
                            </Button>
                          ) : null}
                          <Button intent="danger" size="xs" onPress={() => void handleDelete(k.id)}>
                            Delete
                          </Button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="px-6 py-8 text-center text-sm text-muted-foreground">
              No API keys issued yet. All <span className="font-mono">/v1/*</span> (except{' '}
              <span className="font-mono">/v1/health</span>) and <span className="font-mono">/2010-04-01/*</span>{' '}
              requests require a valid API key—generate your first key above to authorize clients.
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
