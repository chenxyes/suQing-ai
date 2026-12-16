import { lazy, Suspense, useState } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router'
import { useMutation } from '@tanstack/react-query'
import { tr } from '../../api'
import { Listen, useRead, write } from '../chat/common'

const Story = lazy(() => import('./story'))
type Props = { base: string }
const size = 15
interface Entry {
  id: number
  date_key: string
  kind: string
  mood: string
  content: string
  body: string
}
interface Memory {
  id: number
  content: string
  memory_layer: string
  memory_weight: number
  memory_status: string
  pinned: boolean
  locked: boolean
  do_not_mention: boolean
}
interface Capsule {
  id: number
  title: string
  body: string
  opened_at?: number
  unlock_at: number
  her_reaction: string
}

function useEditor(refresh: () => Promise<unknown>) {
  return useMutation({
    mutationFn: ({ url, data, method }: { url: string; data?: unknown; method?: string }) =>
      write(url, data, method),
    onSuccess: async () => {
      await refresh()
    },
    onError: (e) => alert(e.message),
  })
}
function Page({ page, total, go }: { page: number; total: number; go: (page: number) => void }) {
  if (!page && total <= size) return null
  return (
    <div className="sq-row">
      <button disabled={!page} onClick={() => go(page - 1)}>
        {tr('上一页', 'Previous')}
      </button>
      {page + 1} / {Math.ceil(total / size)}
      <button disabled={(page + 1) * size >= total} onClick={() => go(page + 1)}>
        {tr('下一页', 'Next')}
      </button>
    </div>
  )
}
function State({ loading, error, empty }: { loading: boolean; error: Error | null; empty: boolean }) {
  return error ? (
    <p role="alert">{error.message}</p>
  ) : loading ? (
    <p>{tr('正在读取…', 'Loading…')}</p>
  ) : empty ? (
    <p>{tr('还没有记录', 'No entries yet')}</p>
  ) : null
}
function Diary({ base, id }: { base: string; id: string }) {
  const [kind, setKind] = useState('')
  const [page, go] = useState(0)
  const rel = kind === 'relational'
  const path = base + '/relational-diary'
  const query = useRead<{ entries: Entry[]; total: number }>(
    rel ? path + '?limit=60' : base + '/diary?limit=' + size + '&offset=' + page * size + '&kind=' + kind,
  )
  const edit = useEditor(query.refetch)
  function generate(days: number) {
    const date_key = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Shanghai',
    }).format(new Date(Date.now() - days * 86400000))
    if (confirm(tr('生成会覆盖已有内容，继续吗？', 'Regenerate and overwrite this entry?')))
      edit.mutate({ url: path + '/regenerate', data: { date_key } })
  }
  return (
    <>
      <div className="sq-row">
        <select
          value={kind}
          aria-label={tr('日记类型', 'Diary type')}
          onChange={(e) => {
            setKind(e.target.value)
            go(0)
          }}
        >
          {Object.entries({
            '': tr('全部日记', 'All entries'),
            daily: tr('日记', 'Daily'),
            weekly: tr('周记', 'Weekly'),
            relational: tr('我们之间', 'Between us'),
          }).map(([k, v]) => (
            <option value={k} key={k}>
              {v}
            </option>
          ))}
        </select>
        {rel && (
          <>
            <button disabled={edit.isPending} onClick={() => generate(1)}>
              {tr('重写昨天', 'Rewrite yesterday')}
            </button>
            <button disabled={edit.isPending} onClick={() => generate(0)}>
              {tr('写今天', 'Write today')}
            </button>
          </>
        )}
      </div>
      <State loading={query.isPending} error={query.error} empty={!query.data?.entries.length} />
      {query.data?.entries.map((e, i) => {
        const text = rel ? e.body : e.content
        const url = path + '/' + e.id
        return (
          <details key={kind + '-' + e.id} open={i === 0}>
            <summary>
              {e.date_key}　{e.mood} {e.kind === 'weekly' && tr('周记', 'Weekly')}
            </summary>
            <p>{text}</p>
            <div className="sq-row">
              <Listen base={base} text={text} />
              <Link
                className="primary"
                to={'/app/playground.html?id=' + id}
                state={{
                  draft:
                    tr('读到你写的「', 'I just read “') +
                    text.slice(0, 52) +
                    tr('」，想和你聊聊。', '” in your journal. Can we talk about it?'),
                }}
              >
                {tr('聊聊这篇', 'Discuss')}
              </Link>
              {rel && (
                <>
                  <button
                    disabled={edit.isPending}
                    onClick={() => {
                      const body = prompt(tr('编辑日记', 'Edit diary'), text)
                      if (body?.trim()) edit.mutate({ url, data: { body }, method: 'PUT' })
                    }}
                  >
                    {tr('编辑', 'Edit')}
                  </button>
                  <a
                    download={'SuQing-' + e.date_key + '.txt'}
                    href={'data:text/plain;charset=utf-8,' + encodeURIComponent(e.date_key + '\n' + text)}
                  >
                    {tr('导出', 'Export')}
                  </a>
                  <button
                    disabled={edit.isPending}
                    onClick={() =>
                      confirm(tr('删除后不会自动重写，确认删除？', 'Delete permanently?')) &&
                      edit.mutate({ url, method: 'DELETE' })
                    }
                  >
                    {tr('删除', 'Delete')}
                  </button>
                </>
              )}
            </div>
          </details>
        )
      })}
      {!rel && <Page page={page} go={go} total={query.data?.total || 0} />}
    </>
  )
}

function Library({ base }: Props) {
  const path = base + '/memories'
  const [page, go] = useState(0)
  const [filters, set] = useState({ q: '', layer: '', status: 'active' })
  const [entry, setEntry] = useState<Partial<Memory>>()
  const query = useRead<{ memories: Memory[]; total: number }>(
    path +
      '?' +
      new URLSearchParams({
        ...filters,
        offset: String(page * size),
        limit: String(size),
      }),
  )
  const edit = useEditor(query.refetch)
  const layers: Record<string, string> = {
    event: tr('事件', 'Event'),
    preference: tr('偏好', 'Preference'),
    user_fact: tr('关于你', 'About you'),
    emotion: tr('情感', 'Emotion'),
    summary: tr('摘要', 'Summary'),
  }
  const options = Object.entries(layers).map(([k, v]) => (
    <option key={k} value={k}>
      {v}
    </option>
  ))
  return (
    <>
      <div className="sq-row">
        <input
          type="search"
          placeholder={tr('搜索记忆', 'Search memories')}
          value={filters.q}
          onChange={(e) => {
            set({ ...filters, q: e.target.value })
            go(0)
          }}
        />
        <select
          aria-label={tr('分类', 'Category')}
          value={filters.layer}
          onChange={(e) => {
            set({ ...filters, layer: e.target.value })
            go(0)
          }}
        >
          <option value="">{tr('全部分类', 'All categories')}</option>
          {options}
        </select>
        <select
          aria-label={tr('状态', 'Status')}
          value={filters.status}
          onChange={(e) => {
            set({ ...filters, status: e.target.value })
            go(0)
          }}
        >
          <option value="active">{tr('生效中', 'Active')}</option>
          <option value="archived">{tr('已归档', 'Archived')}</option>
          <option value="all">{tr('全部', 'All')}</option>
        </select>
        <button className="primary" onClick={() => setEntry({})}>
          {tr('新增', 'Add')}
        </button>
      </div>
      {entry && (
        <article>
          <form
            key={entry.id || 0}
            onSubmit={(e) => {
              e.preventDefault()
              const fd = new FormData(e.currentTarget)
              const data = {
                content: String(fd.get('content')).trim(),
                memory_layer: fd.get('layer'),
                memory_weight: Number(fd.get('weight')),
                memory_source: entry.id ? undefined : 'user',
              }
              edit.mutate(
                {
                  url: entry.id ? path + '/' + entry.id : path,
                  data,
                  method: entry.id ? 'PUT' : 'POST',
                },
                { onSuccess: () => setEntry(undefined) },
              )
            }}
          >
            <div className="sq-row">
              <textarea
                rows={4}
                name="content"
                required
                defaultValue={entry.content}
                placeholder={tr('想记住的事', 'What should stay in memory?')}
              />
            </div>
            <div className="sq-row">
              <select name="layer" defaultValue={entry.memory_layer} aria-label={tr('分类', 'Category')}>
                {options}
              </select>
              <input
                name="weight"
                type="range"
                aria-label={tr('重要性', 'Importance')}
                min="1"
                max="5"
                defaultValue={entry.memory_weight || 3}
              />
              <button disabled={edit.isPending} className="primary">
                {tr('保存', 'Save')}
              </button>
              <button type="button" onClick={() => setEntry(undefined)}>
                {tr('取消', 'Cancel')}
              </button>
            </div>
          </form>
        </article>
      )}
      <State loading={query.isPending} error={query.error} empty={!query.data?.memories.length} />
      {query.data?.memories.map((m) => {
        const url = path + '/' + m.id
        return (
          <article key={m.id}>
            <small>
              {layers[m.memory_layer]} · {m.memory_weight}/5
            </small>
            <p>{m.content}</p>
            <fieldset className="sq-row" disabled={edit.isPending}>
              <button
                onClick={() => {
                  setEntry(m)
                  window.scrollTo(0, 0)
                }}
              >
                {tr('编辑', 'Edit')}
              </button>
              <button onClick={() => edit.mutate({ url: url + (m.pinned ? '/unpin' : '/pin') })}>
                {m.pinned ? tr('取消置顶', 'Unpin') : tr('置顶', 'Pin')}
              </button>
              <button onClick={() => edit.mutate({ url: url + (m.locked ? '/unlock' : '/lock') })}>
                {m.locked ? tr('解锁', 'Unlock') : tr('锁定', 'Lock')}
              </button>
              <button
                onClick={() =>
                  edit.mutate({
                    url: url + '/do-not-mention',
                    data: { flag: !m.do_not_mention },
                  })
                }
              >
                {m.do_not_mention ? tr('可提及', 'Allow mention') : tr('不主动提及', 'Do not mention')}
              </button>
              {m.memory_status !== 'archived' && (
                <button onClick={() => edit.mutate({ url: url + '/archive' })}>
                  {tr('归档', 'Archive')}
                </button>
              )}
              <button
                onClick={() =>
                  confirm(tr('删除这条记忆？', 'Delete this memory?')) &&
                  edit.mutate({ url, method: 'DELETE' })
                }
              >
                {tr('删除', 'Delete')}
              </button>
            </fieldset>
          </article>
        )
      })}
      <Page page={page} go={go} total={query.data?.total || 0} />
    </>
  )
}

function Capsules({ base }: Props) {
  const url = base + '/time-capsules'
  const query = useRead<{ capsules: Capsule[] }>(url + '?status=all')
  const edit = useEditor(query.refetch)
  return (
    <>
      <article>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            const form = e.currentTarget,
              fd = new FormData(form)
            const data = {
              title: fd.get('title'),
              body: fd.get('body'),
              unlock_at: Math.floor(new Date(String(fd.get('date'))).getTime() / 1000),
            }
            edit.mutate({ url, data }, { onSuccess: () => form.reset() })
          }}
        >
          <div className="sq-row">
            <input name="title" placeholder={tr('胶囊标题', 'Title')} />
            <input required name="date" aria-label={tr('解封时间', 'Open on')} type="datetime-local" />
          </div>
          <div className="sq-row">
            <textarea
              name="body"
              required
              minLength={5}
              placeholder={tr('留给未来的我们', 'For our future selves')}
            />
            <button className="primary" disabled={edit.isPending}>
              {tr('封存', 'Seal')}
            </button>
          </div>
        </form>
      </article>
      <State loading={query.isPending} error={query.error} empty={!query.data?.capsules.length} />
      {query.data?.capsules.map((c) => (
        <article key={c.id}>
          <strong>{c.title}</strong>{' '}
          <time>{new Date((c.opened_at || c.unlock_at) * 1000).toLocaleString()}</time>
          <p>{c.body}</p>
          {c.opened_at ? (
            <p>{c.her_reaction}</p>
          ) : (
            <fieldset className="sq-row" disabled={edit.isPending}>
              {c.unlock_at * 1000 <= Date.now() && (
                <button
                  onClick={() =>
                    confirm(tr('立即解封？', 'Open now?')) &&
                    edit.mutate({ url: url + '/' + c.id + '/open-now' })
                  }
                >
                  {tr('立即解封', 'Open now')}
                </button>
              )}
              <button
                onClick={() =>
                  confirm(tr('删除这枚胶囊？', 'Delete capsule?')) &&
                  edit.mutate({ url: url + '/' + c.id, method: 'DELETE' })
                }
              >
                {tr('删除', 'Delete')}
              </button>
            </fieldset>
          )}
        </article>
      ))}
    </>
  )
}
export default function Memories({ id }: { id: string }) {
  const base = '/api/companions/' + id
  const [params, set] = useSearchParams()
  const loc = useLocation()
  const tab = params.get('tab') || (loc.pathname.endsWith('diary.html') ? 'diary' : 'memory')
  return (
    <section key={id} className="sq-journal">
      <div className="sq-row">
        {Object.entries({
          diary: tr('日记', 'Diary'),
          memory: tr('记忆', 'Memory'),
          story: tr('共同故事', 'Our story'),
          capsules: tr('时光胶囊', 'Capsules'),
        }).map(([k, v]) => (
          <button key={k} aria-pressed={tab === k} onClick={() => set({ id, tab: k })}>
            {v}
          </button>
        ))}
      </div>
      <Suspense fallback={tr('加载中…', 'Loading…')}>
        {tab === 'diary' ? (
          <Diary base={base} id={id} />
        ) : tab === 'story' ? (
          <Story base={base} />
        ) : tab === 'capsules' ? (
          <Capsules base={base} />
        ) : (
          <Library base={base} />
        )}
      </Suspense>
    </section>
  )
}
