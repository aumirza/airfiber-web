import { createFileRoute } from '@tanstack/react-router'
import { PhoneArrowUpRightIcon } from '@heroicons/react/20/solid'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox, CheckboxField } from '@/components/ui/checkbox'
import { Description, Label } from '@/components/ui/field'
import { Heading } from '@/components/ui/heading'
import { Input } from '@/components/ui/input'
import { Note } from '@/components/ui/note'
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/tabs'
import { TextField } from '@/components/ui/text-field'
import { Textarea } from '@/components/ui/textarea'
import { adminApi } from '../lib/api'

export const Route = createFileRoute('/playground')({ component: PlaygroundPage })

const DEFAULT_TWIML = `<Response>
  <Connect>
    <Stream url="ws://127.0.0.1:3000/stream" encoding="pcm_16000">
      <Parameter name="source" value="playground" />
    </Stream>
  </Connect>
</Response>`

const DEFAULT_ACTIONS = JSON.stringify(
  [
    {
      action: 'stream',
      url: 'ws://127.0.0.1:3000/stream',
      encoding: 'pcm_16000',
      parameters: { source: 'playground' },
    },
  ],
  null,
  2,
)

function PlaygroundPage() {
  const [to, setTo] = useState('')
  const [mode, setMode] = useState<'twiml' | 'actions' | 'webhook'>('twiml')
  const [twiml, setTwiml] = useState(DEFAULT_TWIML)
  const [actionsJson, setActionsJson] = useState(DEFAULT_ACTIONS)
  const [webhookUrl, setWebhookUrl] = useState('')
  const [record, setRecord] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; body: unknown } | null>(null)

  async function handleDial(e: React.FormEvent) {
    e.preventDefault()
    setSubmitting(true)
    setResult(null)
    try {
      const payload: Record<string, unknown> = { to, mode, record }
      if (mode === 'twiml') payload.twiml = twiml
      else if (mode === 'actions') payload.actions = JSON.parse(actionsJson)
      else payload.webhookUrl = webhookUrl

      const call = await adminApi('/admin/calls', { method: 'POST', body: JSON.stringify(payload) })
      setResult({ ok: true, body: call })
    } catch (err) {
      setResult({ ok: false, body: { error: err instanceof Error ? err.message : 'Dial failed' } })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <Heading level={1}>Test Call Playground</Heading>
        <p className="mt-1 text-sm text-muted-foreground">
          Place a live outbound call on the Jio line using TwiML XML, JSON actions, or an answer webhook. Fails fast with{' '}
          <span className="font-mono">409 LINE_BUSY</span> if a browser or API call is already live.
        </p>
      </div>

      <form onSubmit={(e) => void handleDial(e)}>
        <Card>
          <CardHeader>
            <CardTitle>Outbound Call Request</CardTitle>
            <CardDescription>Include the full area code (starting with 0) for domestic landlines.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="grid items-end gap-4 sm:grid-cols-[1fr_auto]">
              <TextField value={to} onChange={setTo} isRequired>
                <Label>Destination Number</Label>
                <Input placeholder="+91 98765 43210" className="tabular-nums" />
              </TextField>
              <div className="pb-2">
                <CheckboxField isSelected={record} onChange={setRecord}>
                  <Checkbox>Record stereo WAV</Checkbox>
                </CheckboxField>
              </div>
            </div>

            <Tabs
              selectedKey={mode}
              onSelectionChange={(key) => setMode(String(key) as 'twiml' | 'actions' | 'webhook')}
              className="w-full"
            >
              <TabList aria-label="Call payload format">
                <Tab id="twiml">TwiML XML</Tab>
                <Tab id="actions">JSON Actions</Tab>
                <Tab id="webhook">Webhook URL</Tab>
              </TabList>

              <TabPanel id="twiml">
                <TextField value={twiml} onChange={setTwiml}>
                  <Label>TwiML XML</Label>
                  <Textarea rows={7} className="font-mono text-xs" />
                  <Description>
                    Supports &lt;Connect&gt;&lt;Stream&gt;, &lt;Play&gt;, &lt;Gather&gt;, &lt;Pause&gt;, and &lt;Hangup&gt;.
                  </Description>
                </TextField>
              </TabPanel>

              <TabPanel id="actions">
                <TextField value={actionsJson} onChange={setActionsJson}>
                  <Label>JSON Actions Array</Label>
                  <Textarea rows={8} className="font-mono text-xs" />
                </TextField>
              </TabPanel>

              <TabPanel id="webhook">
                <TextField value={webhookUrl} onChange={setWebhookUrl}>
                  <Label>Answer Webhook URL</Label>
                  <Input placeholder="http://192.168.29.50:3000/outbound" className="font-mono text-xs" />
                  <Description>Called on answer; may return JSON CallAction[] or TwiML XML.</Description>
                </TextField>
              </TabPanel>
            </Tabs>
          </CardContent>
          <CardFooter className="justify-end border-t border-border">
            <Button type="submit" isDisabled={submitting || !to.trim()}>
              <PhoneArrowUpRightIcon className="size-4" />
              {submitting ? 'Dialing…' : 'Place Outbound Call'}
            </Button>
          </CardFooter>
        </Card>
      </form>

      {result ? (
        <Note intent={result.ok ? 'success' : 'danger'} indicator={false} className="block space-y-2">
          <div className="text-xs font-semibold uppercase tracking-wider">
            {result.ok ? 'Call Initiated' : 'Request Rejected'}
          </div>
          <pre className="overflow-x-auto rounded-lg border border-border bg-card p-3 font-mono text-xs text-foreground">
            {JSON.stringify(result.body, null, 2)}
          </pre>
        </Note>
      ) : null}
    </div>
  )
}
