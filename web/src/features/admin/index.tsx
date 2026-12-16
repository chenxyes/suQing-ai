import { Diagnostics, ProfilePanel, Password } from './Detail'
import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { ResponsiveContainer, BarChart, Bar, XAxis, Tooltip } from 'recharts'
import { ChartColumn, Users, Activity, Settings, PanelLeft, LogOut } from 'lucide-react'
import { adminApi, token, tr } from '../../api'
import './style.css'
type Row = {
  key: string
  events: number
  tokens: number
  images: number
  failure_rate: number
  p95_latency_ms: number | null
  costs: Record<string, number>
  unpriced: number
}
type Stats = { daily: Row[]; total: Row; groups: Record<string, Row[]> }
type Account = { id: number; username: string; email: string; is_banned: boolean; today_tokens: number }
const key = 'xiyu_admin_token'
const post = (data: unknown) => ({ method: 'POST', body: JSON.stringify(data) })
function useAdmin<T>(path: string) {
  return useQuery({
    queryKey: ['admin', path],
    queryFn: ({ signal }) => adminApi<T>('/api/admin/' + path, { signal }),
    enabled: !!path,
  })
}
const money = (r: Row) =>
  Object.entries(r.costs)
    .map(([c, n]) => c + ' ' + n.toLocaleString(undefined, { maximumFractionDigits: 6 }))
    .join(' / ') || '—'
function Overview() {
  const [days, set] = useState(7),
    [group, choose] = useState('provider')
  const query = useAdmin<Stats>('stats/cost?view=daily&days=' + days)
  const data = query.data
  const groups = {
    provider: tr('供应商', 'Provider'),
    model: tr('模型', 'Model'),
    capability: tr('功能', 'Capability'),
    account: tr('账号', 'Account'),
  }
  const metrics = (r: Row) => [
    money(r),
    r.events,
    r.tokens.toLocaleString(),
    r.images,
    r.unpriced,
    (100 * r.failure_rate).toFixed(1) + '%',
    r.p95_latency_ms == null ? '—' : r.p95_latency_ms + ' ms',
  ]
  const labels = [
    tr('费用', 'Cost'),
    tr('调用', 'Events'),
    'Tokens',
    tr('图片', 'Images'),
    tr('未计价', 'Unpriced'),
    tr('失败率', 'Failure rate'),
    'P95',
  ]
  return (
    <>
      <div className="admin-line">
        <h2>{tr('用量与成本', 'Usage and cost')} · UTC</h2>
        <select aria-label="UTC" value={days} onChange={(e) => set(+e.target.value)}>
          {[1, 7, 30].map((n) => (
            <option key={n} value={n}>
              {n === 1 ? tr('今天', 'Today') : tr('近 ' + n + ' 天', n + ' days')}
            </option>
          ))}
        </select>
      </div>
      {data ? (
        <>
          <section className="admin-card metrics">
            {metrics(data.total).map((v, i) => (
              <div key={i}>
                <small>{labels[i]}</small>
                <strong>{v}</strong>
              </div>
            ))}
          </section>
          <section className="admin-card">
            {[...Object.keys(data.total.costs), 'events'].map((currency) => (
              <div key={currency}>
                <h3>{currency === 'events' ? labels[1] : currency}</h3>
                <ResponsiveContainer width="100%" height={164}>
                  <BarChart
                    data={data.daily.map((r) => ({
                      date: r.key.slice(5),
                      value: currency === 'events' ? r.events : r.costs[currency] || 0,
                    }))}
                  >
                    <XAxis dataKey="date" tickLine={false} axisLine={false} />
                    <Tooltip contentStyle={{ background: 'var(--surface)' }} />
                    <Bar name={currency} dataKey="value" fill="#4f8bea" radius={[6, 6, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            ))}
          </section>
          <section className="admin-card">
            <select
              aria-label={tr('分组', 'Group')}
              value={group}
              onChange={(e) => choose(e.target.value)}
            >
              {Object.entries(groups).map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
            <table>
              <thead>
                <tr>
                  <th>{groups[group as keyof typeof groups]}</th>
                  {labels.map((l) => (
                    <th key={l}>{l}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.groups[group].map((r) => (
                  <tr key={r.key}>
                    <td>{r.key}</td>
                    {metrics(r).map((v, i) => (
                      <td key={i}>{v}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </>
      ) : (
        query.error?.message || '…'
      )}
    </>
  )
}
function Accounts() {
  const [offset, page] = useState(0),
    [search, find] = useState(''),
    [id, select] = useState(Number(new URLSearchParams(location.search).get('account_id')) || 0)
  const list = useAdmin<{ accounts: Account[]; total: number }>(
    'accounts?limit=20&offset=' + offset + '&search=' + encodeURIComponent(search),
  )
  const detail = useAdmin<{
    account: Account
    companion?: { name: string; id: number }
    binding?: { is_active: boolean }
  }>(id ? 'accounts/' + id : '')
  const change = useMutation({
    mutationFn: (action: string) =>
      adminApi<{ new_password?: string }>('/api/admin/accounts/' + id + '/' + action, post({})),
    onSuccess: (r) => {
      if (r.new_password) alert(r.new_password)
      detail.refetch()
      list.refetch()
    },
  })
  const d = detail.data
  return (
    <>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          page(0)
          find(String(new FormData(e.currentTarget).get('q')))
        }}
      >
        <input name="q" type="search" placeholder={tr('用户名或邮箱', 'Name or email')} />
        <button>{tr('搜索', 'Search')}</button>
      </form>
      {d && (
        <section className="admin-card">
          <h2>
            {d.account.username} · #{id}
          </h2>
          <p>
            {d.account.email}　{d.companion?.name}　{d.binding?.is_active ? tr('已绑定', 'Bound') : ''}
          </p>
          <ProfilePanel key={id} id={id} companion={d.companion?.id} />
          {[d.account.is_banned ? 'unban' : 'ban', 'reset-password'].map((action, i) => {
            const label = i
              ? tr('重置密码', 'Reset password')
              : d.account.is_banned
                ? tr('解封', 'Unban')
                : tr('封禁', 'Ban')
            return (
              <button
                disabled={change.isPending}
                key={action}
                onClick={() => {
                  if (confirm(label + ' · ' + d.account.username + '?')) change.mutate(action)
                }}
              >
                {label}
              </button>
            )
          })}
        </section>
      )}
      {change.error?.message || list.error?.message || detail.error?.message}
      <section className="admin-card">
        {list.data?.accounts.map((a) => (
          <button
            className="admin-line"
            style={{ width: '100%' }}
            key={a.id}
            onClick={() => select(a.id)}
          >
            <span>
              #{a.id}　{a.username} {a.is_banned ? '×' : ''}
            </span>
            <small>{a.today_tokens} tokens</small>
          </button>
        ))}
        <button disabled={!offset} onClick={() => page(offset - 20)}>
          ←
        </button>
        {offset / 20 + 1} / {Math.max(1, Math.ceil((list.data?.total || 0) / 20))}
        <button disabled={offset + 20 >= (list.data?.total || 0)} onClick={() => page(offset + 20)}>
          →
        </button>
      </section>
    </>
  )
}
export default function Admin() {
  const [active, set] = useState(
    location.pathname.includes('profile') ? 1 : location.pathname.endsWith('/admin.html') ? 0 : 2,
  )
  const [mini, collapse] = useState(false),
    [auth, sign] = useState(!!token(true))
  const client = useQueryClient()
  const login = useMutation({
    mutationFn: (data: FormData) =>
      adminApi<{ token: string }>('/api/admin/login', post(Object.fromEntries(data))),
    onSuccess: (r) => {
      localStorage.setItem(key, r.token)
      sign(true)
    },
  })
  function logout() {
    localStorage.removeItem(key)
    client.clear()
    sign(false)
  }
  const labels = [
    tr('总览', 'Overview'),
    tr('账号', 'Accounts'),
    tr('诊断', 'Diagnostics'),
    tr('设置', 'Settings'),
  ]
  if (!auth)
    return (
      <main className="admin preferences">
        <form
          className="admin-card"
          onSubmit={(e) => {
            e.preventDefault()
            login.mutate(new FormData(e.currentTarget))
          }}
        >
          <h1>SuQing · {tr('管理员', 'Admin')}</h1>
          <label>
            {tr('用户名', 'Username')}
            <input required name="username" />
          </label>
          <label>
            {tr('密码', 'Password')}
            <input required type="password" name="password" />
          </label>
          <button disabled={login.isPending}>{tr('登录', 'Sign in')}</button>
          {login.error?.message}
        </form>
      </main>
    )
  return (
    <div className="admin admin-shell">
      <aside>
        <button aria-label={tr('收起', 'Collapse')} onClick={() => collapse(!mini)}>
          <PanelLeft />
          {!mini && 'SuQing'}
        </button>
        {[ChartColumn, Users, Activity, Settings].map((Icon, i) => (
          <button
            key={i}
            aria-label={labels[i]}
            aria-current={i === active ? 'page' : undefined}
            onClick={() => set(i)}
          >
            <Icon />
            {!mini && labels[i]}
          </button>
        ))}
        <button onClick={logout} aria-label={tr('退出', 'Sign out')}>
          <LogOut />
        </button>
      </aside>
      <main>
        <h1>{labels[active]}</h1>
        {active === 0 ? (
          <Overview />
        ) : active === 1 ? (
          <Accounts />
        ) : active === 2 ? (
          <Diagnostics />
        ) : (
          <section className="admin-card">
            <Password />
            <button onClick={logout}>{tr('退出登录', 'Sign out')}</button>
          </section>
        )}
      </main>
    </div>
  )
}
