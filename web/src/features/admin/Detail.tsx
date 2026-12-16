import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { adminApi, tr } from '../../api'

function useData<T>(path: string) {
  return useQuery({
    queryKey: ['admin', path],
    enabled: !!path,
    queryFn: ({ signal }) => adminApi<T>('/api/admin/' + path, { signal }),
  })
}
const post = (data: unknown) => ({ method: 'POST', body: JSON.stringify(data) })
type Profile = {
  account: { username: string }
  sql: {
    messages: { total: number; daily_avg: number; span_days: number }
    usage_pattern: { active_days: number }
    initiation: { ratio: number }
  }
}
export function ProfilePanel({ id, companion }: { id: number; companion?: number }) {
  const profile = useData<Profile>('user-profile/' + id)
  const infer = useMutation({
    mutationFn: () => adminApi<Profile>('/api/admin/user-profile/' + id + '?with_llm=1'),
  })
  const history = useMutation({
    mutationFn: () =>
      adminApi(
        '/api/companions/' + companion + '/backfill-history',
        post({ confirm_synthetic: true, force: false, tier: 'thin', days_back: 30, event_count: 8 }),
      ),
  })
  const d = profile.data?.sql
  return (
    <article>
      <h3>{tr('用户画像', 'Profile')}</h3>
      {d && (
        <div className="metrics">
          <span>
            {tr('消息', 'Messages')} <strong>{d.messages.total}</strong>
          </span>
          <span>
            {tr('活跃天数', 'Active days')}
            <strong>{d.usage_pattern.active_days}</strong>
          </span>
          <span>
            {tr('主动发起', 'Initiated')}
            <strong>{(d.initiation.ratio * 100).toFixed(1)}%</strong>
          </span>
        </div>
      )}
      <button
        disabled={infer.isPending}
        onClick={() =>
          confirm(
            tr('使用模型分析此账号的互动记录？', 'Run model analysis of this account’s interactions?'),
          ) && infer.mutate()
        }
      >
        {tr('模型分析', 'Model analysis')}
      </button>
      <a href={'/app/admin-user-profile.html?legacy=1&account_id=' + id}>
        {tr('查看所有指标', 'All metrics')}
      </a>
      {companion && (
        <button
          disabled={history.isPending || history.isSuccess}
          onClick={() =>
            confirm(
              tr(
                '给角色 #' + companion + ' 追加 8 条虚构互动设定？这些内容不会作为真实记忆使用。',
                'Append 8 fictional interactions to #' +
                  companion +
                  '? These will not be used as real memories.',
              ),
            ) && history.mutate()
          }
        >
          {tr('追加虚构互动设定', 'Append fictional interactions')}
        </button>
      )}
      {profile.error?.message ||
        infer.error?.message ||
        history.error?.message ||
        (history.isSuccess && tr('处理完成', 'Completed'))}
      {infer.data && <pre>{JSON.stringify(infer.data, null, 2)}</pre>}
    </article>
  )
}
type Sample = {
  id: number
  companion_id: number
  companion_name: string
  content: string
  context: { role: string; content: string }[]
  annotation?: { note: string; tags: string; label: string }
}
function SampleCard({ row, tags }: { row: Sample; tags: string[] }) {
  const [note, set] = useState(row.annotation?.note || '')
  const [selected, choose] = useState<string[]>(() => JSON.parse(row.annotation?.tags || '[]'))
  const save = useMutation({
    mutationFn: (label: string) =>
      adminApi(
        '/api/admin/annotate',
        post({ turn_id: row.id, companion_id: row.companion_id, label, tags: selected, note }),
      ),
  })
  return (
    <article>
      <small>
        #{row.id} · {row.companion_name}
      </small>
      <details>
        <summary>{tr('上下文', 'Context')}</summary>
        {row.context?.map((c, i) => (
          <p key={i}>
            {c.role} · {c.content}
          </p>
        ))}
      </details>
      <p>{row.content}</p>
      {tags.map((t) => (
        <button
          key={t}
          aria-pressed={selected.includes(t)}
          onClick={() =>
            choose(selected.includes(t) ? selected.filter((s) => s !== t) : [...selected, t])
          }
        >
          {t}
        </button>
      ))}
      <input aria-label={tr('备注', 'Notes')} value={note} onChange={(e) => set(e.target.value)} />
      {['good', 'bad'].map((label) => (
        <button
          key={label}
          disabled={save.isPending}
          aria-pressed={(save.isSuccess ? save.variables : row.annotation?.label) === label}
          onClick={() => save.mutate(label)}
        >
          {label === 'good' ? tr('好', 'Good') : tr('差', 'Bad')}
        </button>
      ))}
      {save.error?.message || (save.isSuccess && tr('已标注', 'Saved'))}
    </article>
  )
}
function Samples({ id }: { id: number }) {
  const turns = useData<Sample[]>('annotate/turns?limit=100&companion=' + (id || ''))
  const tags = useData<{ tags: string[] }>('annotate/tags')
  return (
    <>
      {turns.error?.message || tags.error?.message}
      {turns.data?.length === 0 && tr('暂无样本', 'No samples')}
      {turns.data?.map((t) => (
        <SampleCard row={t} key={t.id} tags={tags.data?.tags || []} />
      ))}
    </>
  )
}
type Status = {
  accounts: Record<string, Record<string, { ok: boolean; errmsg: string; httpStatus: number }>>
}
export function Diagnostics() {
  const [tab, select] = useState(
    location.pathname.includes('annotate') ? 1 : location.pathname.includes('emotion') ? 2 : 0,
  )
  const q = new URLSearchParams(location.search)
  const [id, set] = useState(Number(q.get('companion') || q.get('id')) || 0)
  const status = useData<Status>(tab === 0 ? 'ilink-status' : '')
  const arc = useData<{
    companion: { name: string }
    arc_state: string
    events: unknown[]
    emotion_trend: unknown[]
    signal_log: unknown[]
  }>(tab === 2 && id ? 'companions/' + id + '/arc-debug' : '')
  return (
    <section className="admin-card">
      {[tr('微信连接', 'WeChat'), tr('样本标注', 'Annotation'), tr('情绪调试', 'Emotion')].map((t, i) => (
        <button aria-pressed={tab === i} key={t} onClick={() => select(i)}>
          {t}
        </button>
      ))}
      {tab !== 0 && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            set(Number(new FormData(e.currentTarget).get('id')))
          }}
        >
          <input
            name="id"
            placeholder={tr('角色 ID', 'Companion ID')}
            type="number"
            min={1}
            defaultValue={id || ''}
          />
          <button>{tr('查询', 'Search')}</button>
        </form>
      )}
      {tab === 0 && status.data && (
        <>
          {!Object.keys(status.data.accounts).length && <p>{tr('暂无连接', 'No connections')}</p>}
          {Object.entries(status.data.accounts).map(([bot, events]) => (
            <article key={bot}>
              <h3>{bot}</h3>
              {Object.entries(events).map(([name, v]) => (
                <p key={name}>
                  {name} · {v.ok ? 'OK' : v.errmsg || v.httpStatus}
                </p>
              ))}
            </article>
          ))}
        </>
      )}
      {tab === 1 && <Samples id={id} />}
      {tab === 2 && arc.data && (
        <>
          <h2>
            {arc.data.companion.name} · {arc.data.arc_state}
          </h2>
          {Object.entries(arc.data).map(([name, v]) => (
            <details key={name}>
              <summary>{name}</summary>
              <pre>{JSON.stringify(v, null, 2)}</pre>
            </details>
          ))}
        </>
      )}
      {status.error?.message || arc.error?.message}
    </section>
  )
}
export function Password() {
  const reset = useMutation({
    mutationFn: () => adminApi<{ new_password: string }>('/api/admin/regenerate-password', post({})),
    onSuccess: (r) => alert(r.new_password),
  })
  return (
    <>
      <button
        disabled={reset.isPending}
        onClick={() =>
          confirm(
            tr(
              '重置管理员密码？新密码只显示一次。',
              'Reset administrator password? The new password appears once.',
            ),
          ) && reset.mutate()
        }
      >
        {tr('重置管理员密码', 'Reset admin password')}
      </button>
      {reset.error?.message}
    </>
  )
}
