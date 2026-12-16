import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, tr } from './api'
import { asDataURL } from './features/wardrobe/model'
import type { Person } from './main'
function useData<T>(path: string) {
  return useQuery({ queryKey: ['tools', path], queryFn: ({ signal }) => api<T>(path, { signal }) })
}
function useAction() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ path, data, method = 'POST' }: { path: string; data?: unknown; method?: string }) =>
      api(path, { method, body: JSON.stringify(data) }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['tools'] }),
  })
}
export function Create({ person }: { person?: Person }) {
  const edit = new URLSearchParams(location.search).get('edit') === 'true'
  const save = useMutation({
    mutationFn: (d: FormData) =>
      api<Person>('/api/companions' + (edit && person ? '/' + person.id : ''), {
        method: edit && person ? 'PUT' : 'POST',
        body: JSON.stringify(Object.fromEntries([...d].filter(([name]) => name !== 'bind'))),
      }),
    onSuccess: (c, d) => {
      localStorage.xiyu_companion_id = String(c.id)
      localStorage.removeItem('xiyu_pending_companion')
      location.replace('/app/' + (d.has('bind') ? 'bind' : 'dashboard') + '.html?id=' + c.id)
    },
  })
  if (localStorage.xiyu_pending_companion && !edit && !person)
    return <a href={fallback()}>{tr('继续编辑已有草稿', 'Resume existing draft')}</a>
  if (person && !edit)
    return (
      <main className="preferences">
        <a href="/app/dashboard.html">
          {person.name} · {tr('返回首页', 'Home')}
        </a>
      </main>
    )
  if (edit && !person) return <a href="/app/create.html">{tr('创建角色', 'Create companion')}</a>
  return (
    <main className="preferences">
      <h1>{person ? person.name : tr('初次见面', 'First meeting')}</h1>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          save.mutate(new FormData(e.currentTarget))
        }}
      >
        <section>
          <label>
            {tr('名字', 'Name')}
            <input required name="name" maxLength={32} defaultValue={person?.name || '苏晴'} />
          </label>
          <label>
            {tr('年龄', 'Age')}
            <input type="number" required min="16" name="age" defaultValue={person?.age || 22} />
          </label>
          <label>
            {tr('身份', 'Role')}
            <input name="role_title" defaultValue={person?.role_title} />
          </label>
          <label>
            {tr('性格与经历', 'Persona')}
            <textarea name="persona_prompt" rows={6} defaultValue={person?.persona_prompt} />
          </label>
          <label>
            {tr('如何相识', 'How you met')}
            <textarea name="how_met" defaultValue={person?.how_met} />
          </label>
          <label>
            {tr('共同经历', 'Shared history')}
            <textarea name="shared_memory" defaultValue={person?.shared_memory} />
          </label>
          {!edit && (
            <label>
              {tr('完成后绑定微信', 'Set up WeChat next')}
              <input type="checkbox" name="bind" />
            </label>
          )}
          <button disabled={save.isPending}>{tr('保存', 'Save')}</button>
          <output>{save.error?.message}</output>
        </section>
      </form>
      <a href={fallback()}>{tr('更多人设选项', 'Advanced persona editor')}</a>
    </main>
  )
}
function fallback() {
  const url = new URL(location.href)
  url.searchParams.set('legacy', '1')
  return url.href
}
function Stickers() {
  const [tag, filter] = useState('')
  const state = useData<{
    stickers: { id: string; url: string; description: string; disabled: boolean; tags: string[] }[]
  }>('/api/stickers')
  const setup = useData<{ hosted_mode: boolean }>('/api/setup/status')
  const action = useAction()
  const editable = setup.data && !setup.data.hosted_mode
  return (
    <>
      <label>
        {tr('筛选', 'Filter')}
        <input type="search" value={tag} onChange={(e) => filter(e.target.value)} />
      </label>
      {editable && (
        <label>
          {tr('上传', 'Upload')}
          <input
            type="file"
            accept="image/*"
            disabled={action.isPending}
            onChange={async (e) => {
              const f = e.target.files?.[0]
              if (f)
                action.mutate({
                  path: '/api/stickers/upload',
                  data: { filename: f.name, image_base64: await asDataURL(f) },
                })
            }}
          />
        </label>
      )}
      <p>{state.error?.message || action.error?.message}</p>
      <div className="stickers">
        {state.data?.stickers
          .filter((s) => (s.description + s.tags.join(' ')).includes(tag))
          .map((s) => (
            <article key={s.id}>
              <img loading="lazy" src={s.url} alt={s.description} />
              <small>{s.tags.join(' · ')}</small>
              {editable && (
                <label>
                  {tr('启用', 'Enabled')}
                  <input
                    type="checkbox"
                    checked={!s.disabled}
                    disabled={action.isPending}
                    onChange={() =>
                      action.mutate({
                        path: '/api/stickers/' + encodeURIComponent(s.id),
                        method: 'PATCH',
                        data: { disabled: !s.disabled },
                      })
                    }
                  />
                </label>
              )}
            </article>
          ))}
      </div>
    </>
  )
}
function Feeds({ base }: { base: string }) {
  const feed = useData<{ items: { id: number; title: string; summary: string }[] }>(base + '/feeds')
  const plugins = useData<{
    plugins: { id: string; name: string; description: string; enabled: boolean }[]
  }>(base + '/plugins')
  const action = useAction()
  return (
    <>
      {plugins.data?.plugins.map((p) => (
        <label key={p.id}>
          <span>
            {p.name}
            <br />
            <small>{p.description}</small>
          </span>
          <input
            type="checkbox"
            checked={p.enabled}
            disabled={action.isPending}
            onChange={() =>
              action.mutate({
                path: base + '/plugins/' + encodeURIComponent(p.id),
                method: 'PUT',
                data: { enabled: !p.enabled },
              })
            }
          />
        </label>
      ))}
      <button
        disabled={action.isPending}
        onClick={() => action.mutate({ path: base + '/feeds/refresh', data: {} })}
      >
        {tr('更新动态', 'Refresh feed')}
      </button>
      {feed.error?.message || plugins.error?.message || action.error?.message}
      {feed.data?.items.map((i) => (
        <article key={i.id}>
          <h3>{i.title}</h3>
          <p>{i.summary}</p>
          <a href={'/app/studio.html?feedId=' + i.id}>{tr('用作创作灵感', 'Use in studio')}</a>
        </article>
      ))}
    </>
  )
}
function Studio({ base }: { base: string }) {
  const drafts = useData<{
    studio_allowed: boolean
    studio_lock_reason: string
    drafts: { id: number; title: string; caption: string; status: string }[]
  }>(base + '/social/drafts')
  const action = useAction(),
    feedId = new URLSearchParams(location.search).get('feedId')
  const path = base + '/social/drafts/'
  return (
    <>
      {drafts.data?.studio_allowed ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            action.mutate({
              path: path + 'generate',
              data: { ...Object.fromEntries(new FormData(e.currentTarget)), source_feed_id: feedId },
            })
          }}
        >
          <label>
            {tr('主题', 'Topic')} {feedId && '#' + feedId}
            <input name="topic_hint" maxLength={120} />
          </label>
          <label>
            {tr('形式', 'Format')}
            <select name="format">
              <option value="image_post">{tr('图文', 'Photo post')}</option>
              <option value="voice_video">{tr('语音视频', 'Voice video')}</option>
            </select>
          </label>
          <button disabled={action.isPending}>{tr('生成草稿', 'Generate draft')}</button>
        </form>
      ) : (
        drafts.data?.studio_lock_reason
      )}
      <p>{action.error?.message || drafts.error?.message}</p>
      {drafts.data?.drafts.map((d) => (
        <article key={d.id}>
          <small>
            #{d.id} · {d.status}
          </small>
          <h3>{d.title}</h3>
          <p>{d.caption}</p>
          <button onClick={() => navigator.clipboard.writeText(d.title + '\n' + d.caption)}>
            {tr('复制', 'Copy')}
          </button>
          {drafts.data.studio_allowed && !['published', 'discarded'].includes(d.status) && (
            <>
              <button
                disabled={action.isPending}
                onClick={() => action.mutate({ path: path + d.id + '/render', data: {} })}
              >
                {tr('渲染素材', 'Render')}
              </button>
              <button
                disabled={action.isPending}
                onClick={() =>
                  confirm(tr('丢弃草稿？', 'Discard draft?')) &&
                  action.mutate({ path: path + d.id + '/discard', data: {} })
                }
              >
                {tr('丢弃', 'Discard')}
              </button>
            </>
          )}
        </article>
      ))}
    </>
  )
}
function Prompt({ base }: { base: string }) {
  const [tab, set] = useState('prompt-debug')
  const data = useData<unknown>(base + '/' + tab)
  return (
    <>
      <select aria-label="Debug" onChange={(e) => set(e.target.value)}>
        <option>prompt-debug</option>
        <option>reasoning-debug</option>
      </select>
      <pre>{data.error?.message || JSON.stringify(data.data, null, 2)}</pre>
    </>
  )
}
export default function Tools({ id }: { id: string }) {
  const page = location.pathname.split('/').pop()!.split('.')[0]
  const [label, Tool] = (
    {
      studio: [tr('创作工作台', 'Studio'), Studio],
      plugins: [tr('插件与动态', 'Plugins and feeds'), Feeds],
      stickers: [tr('表情包', 'Stickers'), Stickers],
      'debug-prompt': [tr('调试', 'Debug'), Prompt],
    } as const
  )[page as 'studio' | 'plugins' | 'stickers' | 'debug-prompt']
  return (
    <main className="preferences">
      <h1>{label}</h1>
      <section>
        <a href={fallback()}>{tr('高级工具', 'Advanced tools')}</a>
        <Tool base={'/api/companions/' + id} />
      </section>
    </main>
  )
}
