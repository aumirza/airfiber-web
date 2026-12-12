import { createRootRoute, Link, Outlet } from '@tanstack/react-router'
import { MoonIcon, PhoneIcon, SunIcon } from '@heroicons/react/20/solid'
import { useCallback, useEffect, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Label } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Note } from '@/components/ui/note'
import { TextField } from '@/components/ui/text-field'
import { adminApi, type AdminSession, type OverviewResponse } from '../lib/api'

export const Route = createRootRoute({ component: RootLayout })

const navItems = [
  { to: '/', label: 'Overview', exact: true },
  { to: '/keys', label: 'API Keys', exact: false },
  { to: '/calls', label: 'Call Logs', exact: false },
  { to: '/playground', label: 'Playground', exact: false },
  { to: '/settings', label: 'Webhooks & Settings', exact: false },
] as const

function RootLayout() {
  const [session, setSession] = useState<AdminSession | null>(null)
  const [password, setPassword] = useState('')
  const [authError, setAuthError] = useState('')
  const [overview, setOverview] = useState<OverviewResponse | null>(null)
  const [dark, setDark] = useState(() => {
    if (typeof window === 'undefined') return false
    const stored = localStorage.getItem('afw-theme')
    if (stored) return stored === 'dark'
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  })

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
    localStorage.setItem('afw-theme', dark ? 'dark' : 'light')
  }, [dark])

  const checkSession = useCallback(async () => {
    try {
      const s = await adminApi<AdminSession>('/admin/session')
      setSession(s)
    } catch {
      setSession({ authRequired: false, authenticated: true })
    }
  }, [])

  useEffect(() => {
    void checkSession()
  }, [checkSession])

  useEffect(() => {
    if (!session?.authenticated) return
    let active = true
    const load = async () => {
      try {
        const data = await adminApi<OverviewResponse>('/admin/overview')
        if (active) setOverview(data)
      } catch {
        /* ignore transient poll failures */
      }
    }
    void load()
    const timer = setInterval(() => void load(), 3000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [session?.authenticated])

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault()
    setAuthError('')
    try {
      await adminApi('/admin/login', { method: 'POST', body: JSON.stringify({ password }) })
      setPassword('')
      await checkSession()
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Login failed')
    }
  }

  async function handleLogout() {
    await adminApi('/admin/logout', { method: 'POST' }).catch(() => {})
    await checkSession()
  }

  if (session && session.authRequired && !session.authenticated) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background p-6">
        <Card className="w-full max-w-sm">
          <CardHeader>
            <CardTitle>AirFiber Voice API</CardTitle>
            <CardDescription>Enter your admin password to manage API keys and webhooks.</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={(e) => void handleLogin(e)} className="space-y-4">
              <TextField value={password} onChange={setPassword} type="password" autoFocus>
                <Label>Admin password</Label>
                <Input placeholder="Enter password" />
              </TextField>
              {authError ? <Note intent="danger">{authError}</Note> : null}
              <Button type="submit" className="w-full">
                Unlock Console
              </Button>
            </form>
          </CardContent>
        </Card>
      </main>
    )
  }

  const sipReady = overview?.line.registered ?? false
  const busy = overview?.line.busy ?? false

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <header className="sticky top-0 z-20 border-b border-border bg-navbar/90 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-6">
            <Link to="/" className="flex shrink-0 items-center gap-2 font-semibold tracking-tight text-foreground">
              <span className="flex size-7 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-xs">
                <PhoneIcon className="size-4" />
              </span>
              <span className="text-sm">AirFiber Voice API</span>
            </Link>
            <nav className="hidden items-center gap-1 md:flex" aria-label="Console sections">
              {navItems.map((item) => (
                <Link
                  key={item.to}
                  to={item.to}
                  activeOptions={{ exact: item.exact }}
                  activeProps={{ className: 'bg-secondary text-secondary-foreground font-medium' }}
                  inactiveProps={{ className: 'text-muted-foreground hover:bg-muted hover:text-foreground' }}
                  className="rounded-lg px-3 py-1.5 text-sm transition-colors"
                >
                  {item.label}
                </Link>
              ))}
            </nav>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Badge intent={busy ? 'warning' : sipReady ? 'success' : 'danger'} className="tabular-nums">
              {busy
                ? `Busy (${overview?.line.ownerKind ?? 'active'})`
                : sipReady
                  ? `Line Ready · ${overview?.line.line || 'SIP'}`
                  : 'Line Offline'}
            </Badge>
            <Button
              intent="outline"
              size="sq-xs"
              aria-label="Toggle color theme"
              onPress={() => setDark((d) => !d)}
            >
              {dark ? <SunIcon className="size-4" /> : <MoonIcon className="size-4" />}
            </Button>
            {session?.authRequired ? (
              <Button intent="outline" size="xs" onPress={() => void handleLogout()}>
                Lock
              </Button>
            ) : null}
          </div>
        </div>
        <nav className="flex items-center gap-1 overflow-x-auto px-4 pb-2.5 md:hidden" aria-label="Mobile sections">
          {navItems.map((item) => (
            <Link
              key={item.to}
              to={item.to}
              activeOptions={{ exact: item.exact }}
              activeProps={{ className: 'bg-secondary text-secondary-foreground font-medium' }}
              inactiveProps={{ className: 'text-muted-foreground' }}
              className="whitespace-nowrap rounded-lg px-2.5 py-1 text-xs"
            >
              {item.label}
            </Link>
          ))}
        </nav>
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6">
        <Outlet />
      </main>
    </div>
  )
}
