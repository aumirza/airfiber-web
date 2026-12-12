import { createFileRoute } from '@tanstack/react-router'
import { BoltIcon } from '@heroicons/react/20/solid'
import { useEffect, useState } from 'react'
import type { VoiceApiSettings } from '@airfiber/protocol'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Description, Label } from '@/components/ui/field'
import { Heading } from '@/components/ui/heading'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectContent } from '@/components/ui/native-select'
import { Note } from '@/components/ui/note'
import { Separator } from '@/components/ui/separator'
import { TextField } from '@/components/ui/text-field'
import { adminApi, type TestWebhookResponse } from '../lib/api'

export const Route = createFileRoute('/settings')({ component: SettingsPage })

function SettingsPage() {
  const [settings, setSettings] = useState<VoiceApiSettings | null>(null)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [savedMsg, setSavedMsg] = useState('')
  const [error, setError] = useState('')
  const [testResult, setTestResult] = useState<TestWebhookResponse | null>(null)

  useEffect(() => {
    void adminApi<{ settings: VoiceApiSettings }>('/admin/settings')
      .then((res) => setSettings(res.settings))
      .catch((err) => setError(err instanceof Error ? err.message : 'Could not load settings'))
  }, [])

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    if (!settings) return
    setSaving(true)
    setSavedMsg('')
    setError('')
    try {
      const res = await adminApi<{ settings: VoiceApiSettings }>('/admin/settings', {
        method: 'PUT',
        body: JSON.stringify(settings),
      })
      setSettings(res.settings)
      setSavedMsg('Settings saved — active immediately for the next call.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save settings')
    } finally {
      setSaving(false)
    }
  }

  async function handleTestWebhook() {
    if (!settings?.inboundWebhookUrl.trim()) return
    setTesting(true)
    setTestResult(null)
    setError('')
    try {
      const res = await adminApi<TestWebhookResponse>('/admin/settings/test-webhook', {
        method: 'POST',
        body: JSON.stringify({
          url: settings.inboundWebhookUrl,
          format: settings.inboundWebhookFormat,
        }),
      })
      setTestResult(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Test request failed')
    } finally {
      setTesting(false)
    }
  }

  if (!settings) {
    return <div className="text-sm text-muted-foreground">{error || 'Loading settings…'}</div>
  }

  return (
    <div className="space-y-6">
      <div>
        <Heading level={1}>Webhooks &amp; Runtime Settings</Heading>
        <p className="mt-1 text-sm text-muted-foreground">
          Persisted in SQLite and applied immediately without restarting the container.
        </p>
      </div>

      {error ? <Note intent="danger">{error}</Note> : null}
      {savedMsg ? <Note intent="success">{savedMsg}</Note> : null}

      <form onSubmit={(e) => void handleSave(e)}>
        <Card>
          <CardHeader>
            <CardTitle>Incoming Call Routing</CardTitle>
            <CardDescription>Leave the webhook URL blank to let incoming PSTN calls ring the browser dialer.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="grid items-end gap-3 sm:grid-cols-[1fr_auto]">
              <TextField
                value={settings.inboundWebhookUrl}
                onChange={(v) => setSettings({ ...settings, inboundWebhookUrl: v })}
              >
                <Label>Inbound Webhook URL</Label>
                <Input placeholder="http://192.168.29.50:3000/inbound" className="font-mono text-xs" />
              </TextField>
              <Button
                intent="outline"
                isDisabled={testing || !settings.inboundWebhookUrl.trim()}
                onPress={() => void handleTestWebhook()}
              >
                <BoltIcon className="size-4" />
                {testing ? 'Testing…' : 'Send Test Webhook'}
              </Button>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <NativeSelect>
                <Label>Inbound Webhook Payload Format</Label>
                <NativeSelectContent
                  value={settings.inboundWebhookFormat}
                  onChange={(e) =>
                    setSettings({ ...settings, inboundWebhookFormat: e.target.value as 'json' | 'twilio' })
                  }
                >
                  <option value="json">AirFiber JSON (accepts JSON or TwiML XML response)</option>
                  <option value="twilio">Twilio Form-Encoded (CallSid, From, To — accepts TwiML XML)</option>
                </NativeSelectContent>
              </NativeSelect>

              <NativeSelect>
                <Label>Fallback When Webhook Fails / Times Out</Label>
                <NativeSelectContent
                  value={settings.inboundFallback}
                  onChange={(e) =>
                    setSettings({ ...settings, inboundFallback: e.target.value as 'ring_browser' | 'reject' })
                  }
                >
                  <option value="ring_browser">Ring Browser Dialer</option>
                  <option value="reject">Reject Incoming Call</option>
                </NativeSelectContent>
              </NativeSelect>
            </div>

            <Separator />

            <div className="grid gap-4 sm:grid-cols-3">
              <TextField
                value={String(settings.defaultMaxDurationSeconds)}
                onChange={(v) => setSettings({ ...settings, defaultMaxDurationSeconds: Number(v) || 0 })}
              >
                <Label>Max Call Duration (sec)</Label>
                <Input type="number" min={0} className="tabular-nums" />
                <Description>0 disables the safety cap.</Description>
              </TextField>

              <TextField
                value={settings.webhookSecret}
                onChange={(v) => setSettings({ ...settings, webhookSecret: v })}
              >
                <Label>Webhook Signing Secret</Label>
                <Input placeholder="Optional HMAC secret" className="font-mono text-xs" />
                <Description>Sent as X-AirFiber-Signature.</Description>
              </TextField>

              <TextField
                value={settings.accountSid}
                onChange={(v) => setSettings({ ...settings, accountSid: v })}
              >
                <Label>Default Twilio Account SID</Label>
                <Input className="font-mono text-xs" />
              </TextField>
            </div>
          </CardContent>
          <CardFooter className="justify-end border-t border-border">
            <Button type="submit" isDisabled={saving}>
              {saving ? 'Saving…' : 'Save Settings'}
            </Button>
          </CardFooter>
        </Card>
      </form>

      {testResult ? (
        <Card>
          <CardHeader>
            <CardTitle>Webhook Test Result</CardTitle>
            <CardDescription>{testResult.contentType || 'No Content-Type header'}</CardDescription>
            <CardAction>
              <Badge intent={testResult.ok ? 'success' : 'danger'} className="tabular-nums">
                {testResult.ok
                  ? `HTTP ${testResult.status} · ${testResult.latencyMs}ms`
                  : testResult.error || `HTTP ${testResult.status}`}
              </Badge>
            </CardAction>
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            {testResult.parseError ? <Note intent="danger">Parse error: {testResult.parseError}</Note> : null}
            {testResult.parsedActions?.length ? (
              <div>
                <div className="mb-1 text-muted-foreground">Parsed Actions</div>
                <pre className="overflow-x-auto rounded-lg border border-border bg-muted/50 p-3 font-mono">
                  {JSON.stringify(testResult.parsedActions, null, 2)}
                </pre>
              </div>
            ) : null}
            {testResult.rawBody ? (
              <div>
                <div className="mb-1 text-muted-foreground">Raw Response</div>
                <pre className="overflow-x-auto rounded-lg border border-border bg-muted/50 p-3 font-mono">
                  {testResult.rawBody}
                </pre>
              </div>
            ) : null}
          </CardContent>
        </Card>
      ) : null}
    </div>
  )
}
