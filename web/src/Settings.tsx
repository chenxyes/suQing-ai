import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Person } from './main'
import { useTheme } from './theme'
import { api, token, tr } from './api'
import { asDataURL } from './features/wardrobe/model'

function read<T>(url: string) {
  return { queryKey: [url], queryFn: () => api<T>(url) }
}
const body = (payload: unknown, method = 'PUT') => ({ method, body: JSON.stringify(payload) })
function Models() {
  const status = useQuery(
    read<{
      chat_provider: string
      chat_model_override: string
      providers: Record<string, { name: string }>
    }>('/api/setup/provider-status'),
  )
  const save = useMutation({
    mutationFn: (data: FormData) =>
      api('/api/setup/provider-config', body(Object.fromEntries([...data].filter(([, v]) => v)), 'POST')),
    onSuccess: () => status.refetch(),
  })
  const data = status.data
  return (
    <details>
      <summary>
        {tr('模型设置', 'Models')} · {data?.chat_provider}
      </summary>
      {data && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            save.mutate(new FormData(e.currentTarget))
          }}
        >
          <label>
            {tr('对话服务', 'Chat provider')}
            <select name="chat_provider" defaultValue={data.chat_provider}>
              {Object.keys(data.providers).map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          </label>
          <label>
            Model
            <input name="model" placeholder={data.chat_model_override} />
          </label>
          <label>
            Base URL
            <input name="base_url" type="url" />
          </label>
          <label>
            API Key
            <input type="password" name="api_key" autoComplete="off" />
          </label>
          <button disabled={save.isPending}>{tr('保存', 'Save')}</button>
          {save.error?.message || status.error?.message || (save.isSuccess && tr('已保存', 'Saved'))}
        </form>
      )}
      <a href="/app/dashboard.html?legacy=1&tab=models#dash-workspace">
        {tr('全部服务和连接测试', 'All providers and tests')}
      </a>
    </details>
  )
}
export default function Settings({ id, person: p }: { id: string; person: Person }) {
  const { theme, change } = useTheme()
  const client = useQueryClient(),
    base = '/api/companions/' + id
  const setup = useQuery(read<{ hosted_mode: boolean; single_user: boolean }>('/api/setup/status'))
  const sleep = useQuery(read<{ enabled: boolean; bed_time: string; wake_time: string }>(base + '/sleep'))
  const plugins = useQuery(
    read<{ plugins: { id: string; name: string; enabled: boolean; description: string }[] }>(
      base + '/plugins',
    ),
  )
  const save = useMutation({
    mutationFn: ({ path = '', data }: { path?: string; data: unknown }) => api(base + path, body(data)),
    onSuccess: () => client.invalidateQueries(),
  })
  const avatar = useMutation({
    mutationFn: async (file: File) =>
      api(base + '/avatar', body({ image_base64: await asDataURL(file) }, 'POST')),
    onSuccess: () => client.invalidateQueries(),
  })
  const backup = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/me/export', {
        headers: { Authorization: 'Bearer ' + token() },
        cache: 'no-store',
      })
      if (!res.ok) throw Error(res.statusText)
      const a = document.createElement('a')
      a.href = URL.createObjectURL(await res.blob())
      a.download = 'SuQing-' + Date.now() + '.json'
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 5000)
    },
  })
  const attest = useMutation({
    mutationFn: (year: number) =>
      api<{ released: boolean }>(
        base + '/age-attestation',
        body({ birth_year: year, confirm_adult: true }, 'POST'),
      ),
    onSuccess: (r) => {
      if (!r.released) alert(tr('安全模式将保持开启', 'Safe mode remains enabled'))
      client.invalidateQueries({ queryKey: ['me'] })
    },
  })
  const remove = useMutation({
    mutationFn: () => api(base, { method: 'DELETE' }),
    onSuccess: () => {
      client.clear()
      localStorage.removeItem('xiyu_companion_id')
      location.replace('/app/create.html')
    },
  })
  const locale = useMutation({
    mutationFn: (locale: string) => api(base + '/locale', body({ locale }, 'POST')),
    onSuccess: (_, value) => {
      localStorage.xiyu_lang = value
      location.reload()
    },
  })
  const submit = <button disabled={save.isPending}>{tr('保存更改', 'Save changes')}</button>
  return (
    <main className="preferences">
      <h1>{tr('设置', 'Settings')}</h1>
      <section>
        <label>
          {tr('外观', 'Appearance')}
          <select value={theme} onChange={(e) => change(e.target.value)}>
            <option value="auto">{tr('跟随系统', 'System')}</option>
            <option value="light">{tr('浅色', 'Light')}</option>
            <option value="dark">{tr('深色', 'Dark')}</option>
          </select>
        </label>
        <label>
          {tr('语言', 'Language')}
          <select
            value={tr('zh', 'en')}
            onChange={(e) => {
              locale.mutate(e.target.value)
            }}
          >
            <option value="zh">简体中文</option>
            <option value="en">English</option>
          </select>
        </label>
      </section>
      {!!p.safe_mode && (
        <section>
          <button
            disabled={attest.isPending}
            onClick={() => {
              const y = prompt(
                tr(
                  '请输入四位出生年份，虚假声明需自行承担责任。',
                  'Enter your four-digit birth year. You are responsible for a false declaration.',
                ),
              )
              if (
                y &&
                /^\d{4}$/.test(y) &&
                confirm(tr('我郑重声明已满 18 岁。', 'I declare that I am at least 18 years old.'))
              )
                attest.mutate(+y)
            }}
          >
            {tr('安全模式 · 年龄声明', 'Safe mode · Age declaration')}
          </button>
        </section>
      )}
      <section>
        <details open>
          <summary>
            {p.name} · {tr('角色资料', 'Profile')}
          </summary>
          <label>
            {tr('更换头像', 'Avatar')}
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) avatar.mutate(f)
              }}
            />
          </label>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              const d = new FormData(e.currentTarget)
              save.mutate({
                data: {
                  name: d.get('name'),
                  persona_prompt: d.get('persona_prompt'),
                  proactive_enabled: d.has('active') ? 1 : 0,
                  proactive_daily_target: Number(d.get('daily')),
                },
              })
            }}
          >
            <label>
              {tr('名字', 'Name')}
              <input required name="name" defaultValue={p.name} />
            </label>
            <label>
              {tr('人设', 'Persona')}
              <textarea name="persona_prompt" rows={5} defaultValue={p.persona_prompt} />
            </label>
            <label>
              {tr('主动消息', 'Proactive messages')}
              <input type="checkbox" name="active" defaultChecked={p.proactive_enabled} />
            </label>
            <label>
              {tr('每日目标', 'Daily target')}
              <input
                name="daily"
                type="number"
                min="0"
                max="30"
                required
                defaultValue={p.proactive_daily_target}
              />
            </label>
            {submit}
          </form>
          <a href={'/app/create.html?edit=true&id=' + id}>
            {tr('完整角色设定与年龄声明', 'Full profile and age declaration')}
          </a>
        </details>
        <details>
          <summary>{tr('互动偏好', 'Interaction preferences')}</summary>
          <label>
            {tr('依恋风格', 'Attachment style')}
            <select
              disabled={save.isPending}
              value={p.attachment_style || 'secure'}
              onChange={(e) => save.mutate({ data: { attachment_style: e.target.value } })}
            >
              <option value="secure">{tr('安全型', 'Secure')}</option>
              <option value="anxious">{tr('焦虑型', 'Anxious')}</option>
              <option value="avoidant">{tr('回避型', 'Avoidant')}</option>
            </select>
          </label>
          {(
            [
              ['voice_reply_enabled', tr('语音回复', 'Voice replies')],
              ['sticker_reply_enabled', tr('表情回复', 'Stickers')],
              ['silent_mode', tr('沉默模式', 'Silent mode')],
              ['memory_enabled', tr('记忆', 'Memory')],
            ] as const
          ).map(([name, label]) => (
            <label key={name}>
              {label}
              <input
                type="checkbox"
                disabled={save.isPending}
                checked={!!p[name]}
                onChange={(e) => save.mutate({ data: { [name]: Number(e.target.checked) } })}
              />
            </label>
          ))}
        </details>
        <details>
          <summary>{tr('作息', 'Sleep schedule')}</summary>
          {sleep.data && (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                const d = new FormData(e.currentTarget)
                save.mutate({
                  path: '/sleep',
                  data: { ...Object.fromEntries(d), enabled: d.has('enabled') },
                })
              }}
            >
              <label>
                {tr('启用', 'Enabled')}
                <input name="enabled" type="checkbox" defaultChecked={sleep.data.enabled} />
              </label>
              <label>
                {tr('入睡', 'Bedtime')}
                <input type="time" name="bed_time" required defaultValue={sleep.data.bed_time} />
              </label>
              <label>
                {tr('起床', 'Wake up')}
                <input type="time" name="wake_time" required defaultValue={sleep.data.wake_time} />
              </label>
              {submit}
            </form>
          )}
          {sleep.error?.message}
        </details>
        <details>
          <summary>{tr('插件', 'Plugins')}</summary>
          {plugins.data?.plugins.map((v) => (
            <label key={v.id} title={v.description}>
              {v.name}
              <input
                type="checkbox"
                checked={v.enabled}
                disabled={save.isPending}
                onChange={(e) =>
                  save.mutate({
                    path: '/plugins/' + encodeURIComponent(v.id),
                    data: { enabled: e.target.checked },
                  })
                }
              />
            </label>
          ))}
          <a href={'/app/plugins.html?id=' + id}>{tr('插件配置', 'Configure plugins')}</a>
        </details>
        {setup.data && !setup.data.hosted_mode && <Models />}
      </section>
      <section>
        <a href={'/app/stickers.html?id=' + id}>{tr('表情包', 'Stickers')}</a>
        <a href={'/app/studio.html?id=' + id}>{tr('创作工作台', 'Studio')}</a>
        <a href="/app/dashboard.html?legacy=1#dash-workspace">
          {tr('行为、语音与高级设置', 'Behavior, voice and advanced settings')}
        </a>
        <button onClick={() => backup.mutate()} disabled={backup.isPending}>
          {tr('导出个人数据', 'Export my data')}
        </button>
        {setup.data && !setup.data.single_user && (
          <button
            onClick={() => {
              client.clear()
              for (const key of [
                'xiyu_token',
                'auth_token',
                'xiyu_user',
                'xiyu_pending_companion',
                'xiyu_companion_id',
                'xiyu_companion_summary',
                'xiyu_wechat_user_id',
                'xiyu_mt_cache',
              ]) {
                localStorage.removeItem(key)
                sessionStorage.removeItem(key)
              }
              location.replace('/app/auth.html')
            }}
          >
            {tr('退出登录', 'Sign out')}
          </button>
        )}
      </section>
      <section>
        <a href={'/app/debug-prompt.html?id=' + id}>{tr('提示词调试', 'Prompt debug')}</a>
        <button
          disabled={remove.isPending}
          onClick={() => {
            if (
              prompt(
                tr(
                  '永久删除角色及关联记录？请输入角色名确认',
                  'Permanently delete this companion and related records? Enter the name to confirm',
                ),
              ) === p.name &&
              confirm(tr('此操作无法撤销，确定删除？', 'This cannot be undone. Delete?'))
            )
              remove.mutate()
          }}
        >
          {tr('删除角色', 'Delete companion')}
        </button>
      </section>
      <output>
        {attest.error?.message ||
          locale.error?.message ||
          remove.error?.message ||
          avatar.error?.message ||
          backup.error?.message ||
          save.error?.message ||
          setup.error?.message ||
          ((save.isSuccess || avatar.isSuccess) && tr('已保存', 'Saved'))}
      </output>
    </main>
  )
}
