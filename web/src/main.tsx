import { lazy, Suspense, useEffect, Component, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, useLocation, useNavigate } from 'react-router'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { MotionConfig, motion } from 'motion/react'
import { BookHeart, MessageCircle, Moon, Settings2, Shirt, Sun, SunMedium } from 'lucide-react'
import { useTheme } from './theme'
import { api, token, tr } from './api'
import './style.css'
import logo from './sunset.svg'
class PageBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    if (!this.state.failed) return this.props.children
    const url = new URL(location.href)
    url.searchParams.set('legacy', '1')
    if (url.pathname.endsWith('/settings.html')) url.pathname = '/app/dashboard.html'
    return (
      <main className="preferences">
        <h1>{tr('页面无法打开', 'Could not open this page')}</h1>
        <button onClick={() => location.reload()}>{tr('重新加载', 'Reload')}</button>
        <a href={url.href}>{tr('打开兼容版', 'Open compatibility view')}</a>
      </main>
    )
  }
}
const Moment = lazy(() => import('./Moment'))
const Tools = lazy(() => import('./Tools'))
const Create = lazy(() => import('./Tools').then((m) => ({ default: m.Create })))
const Admin = lazy(() => import('./features/admin'))
const Wardrobe = lazy(() => import('./features/wardrobe'))
const Chat = lazy(() => import('./features/chat'))
const Memories = lazy(() => import('./features/memories'))
const Settings = lazy(() => import('./Settings'))
const names = ['dashboard', 'playground', 'wardrobe', 'memories', 'settings']
const labels = [
  tr('此刻', 'Now'),
  tr('相处', 'Together'),
  tr('衣橱', 'Closet'),
  tr('回忆', 'Memories'),
  tr('设置', 'Settings'),
]
const icons = [SunMedium, MessageCircle, Shirt, BookHeart, Settings2]
export type Person = {
  id: number
  attachment_style?: string
  age?: number
  role_title?: string
  how_met?: string
  shared_memory?: string
  voice_reply_enabled: boolean
  sticker_reply_enabled: boolean
  silent_mode: boolean
  memory_enabled: boolean
  name: string
  avatar_url?: string
  safe_mode: number
  proactive_enabled: boolean
  proactive_daily_target: number
  persona_prompt: string
}
const media = matchMedia('(prefers-color-scheme:dark)')
function User({ page }: { page: string }) {
  const requested = new URLSearchParams(useLocation().search).get('id')
  const tools = ['plugins', 'studio', 'stickers', 'debug-prompt'].includes(page)
  const index =
    tools || page === 'create'
      ? 4
      : page === 'bind'
        ? 1
        : page === 'diary'
          ? 3
          : Math.max(0, names.indexOf(page))
  const nav = useNavigate()
  const change = useTheme((s) => s.change)
  const me = useQuery<{ companion: Person } | null>({
    queryKey: ['me', requested],
    placeholderData: (previous) =>
      previous && String(previous.companion.id) === requested ? previous : undefined,
    queryFn: async ({ signal }) => {
      const current = await api<{ companion: Person } | null>('/api/me/companion', { signal })
      if (current && requested && /^\d+$/.test(requested) && Number(requested) !== current.companion.id) {
        return { companion: await api<Person>('/api/companions/' + requested, { signal }) }
      }
      return current
    },
    enabled: !!token(),
  })
  useEffect(() => {
    if (!token() || (me.error as { status?: number })?.status === 401) {
      localStorage.removeItem('xiyu_token')
      localStorage.removeItem('auth_token')
      location.replace('/app/auth.html')
    } else if (me.data === null && page !== 'bind' && page !== 'create')
      location.replace('/app/create.html')
  }, [me.data, me.error, page])
  useEffect(() => {
    document.title = labels[index] + ' · SuQing'
    scrollTo(0, 0)
  }, [page, index])
  if (me.error)
    return (
      <main className="preferences">
        <a href="/app/dashboard.html">SuQing</a>
        <button onClick={() => me.refetch()}>
          {me.error.message} · {tr('重试', 'Retry')}
        </button>
      </main>
    )
  if (page === 'create' && me.data !== undefined) return <Create person={me.data?.companion} />
  if (!me.data) return page === 'bind' && me.data === null ? <Chat id="" /> : null
  const person = me.data.companion,
    id = String(person.id)
  const go = (i: number) => nav('/app/' + names[i] + '.html?id=' + id)
  const Feature = tools ? Tools : [Moment, Chat, Wardrobe, Memories, Settings][index]
  return (
    <>
      <header className="sq-top">
        <button className="logo" onClick={() => go(0)}>
          <img width="34" src={logo} alt="" />
          SuQing
        </button>
        <nav className="sq-nav">
          {icons.map((Icon, i) => (
            <button key={names[i]} aria-current={index === i ? 'page' : undefined} onClick={() => go(i)}>
              <Icon />
              {labels[i]}
            </button>
          ))}
        </nav>
        <div className="options">
          <button
            className="round"
            id="mode"
            aria-label={tr('切换外观', 'Toggle theme')}
            onClick={() => change(document.documentElement.classList.contains('dark') ? 'light' : 'dark')}
          >
            <Moon />
            <Sun />
          </button>
          <button id="profile" aria-label={person.name} onClick={() => go(4)}>
            <img alt="" src={person.avatar_url || '/default-avatar.webp'} />
          </button>
        </div>
      </header>
      {!!person.safe_mode && (
        <div className="notice">
          <button onClick={() => go(4)}>
            {tr('安全模式已开启 · 年龄声明', 'Safe mode · Age declaration')}
          </button>
        </div>
      )}
      <motion.div
        key={page + id}
        initial={{ opacity: 0, y: 5 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2 }}
      >
        <Feature id={id} person={person} />
      </motion.div>
    </>
  )
}
if ('serviceWorker' in navigator && import.meta.env.PROD)
  navigator.serviceWorker.register('/sw.js').catch(() => {})
const clients = [0, 1].map(
  () =>
    new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: 'always' } } }),
)
function App() {
  const page = useLocation().pathname.split('/').pop()!.split('.')[0]
  const admin = ['admin', 'admin-user-profile', 'annotate', 'emotion-debug'].includes(page)
  const theme = useTheme((s) => s.theme)
  useEffect(() => {
    if (admin) document.title = tr('管理中心', 'Admin') + ' · SuQing'
    document.body.classList.toggle('user', !admin)
    const update = () =>
      document.documentElement.classList.toggle(
        'dark',
        theme === 'dark' || (theme === 'auto' && media.matches),
      )
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [theme, admin])
  return (
    <QueryClientProvider client={clients[Number(admin)]}>
      <PageBoundary key={page}>
        <Suspense fallback={<div className="notice">SuQing …</div>}>
          {admin ? <Admin /> : <User page={page} />}
        </Suspense>
      </PageBoundary>
    </QueryClientProvider>
  )
}
window.addEventListener('storage', (e) => {
  if (!e.key || e.key.endsWith('_token')) location.reload()
})
createRoot(document.getElementById('root')!).render(
  <BrowserRouter>
    <MotionConfig reducedMotion="user">
      <App />
    </MotionConfig>
  </BrowserRouter>,
)
