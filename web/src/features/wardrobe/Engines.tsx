import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api, tr } from '../../api'

interface Profile {
  id: string
  name: string
  provider: string
  model: string
  base_url: string
  edit_mode: string
  is_builtin: boolean
  style_hint: string
}

export function Engines({ id, onChoose }: { id: string; onChoose: (id: string) => void }) {
  const [editing, setEditing] = useState('')
  const client = useQueryClient()
  const path = '/api/image-profiles'
  const query = useQuery({
    queryKey: ['image-profiles', id],
    queryFn: ({ signal }) => api<{ providers: string[]; profiles: Profile[] }>(path, { signal }),
  })
  const selected = query.data?.profiles.find((p) => p.id === editing)
  const update = useMutation({
    gcTime: 0,
    mutationFn: ({
      suffix = '',
      method = 'POST',
      body,
    }: {
      suffix?: string
      method?: string
      body?: FormData
    }) =>
      api<{ profile?: Profile; latency_ms?: number }>(path + suffix, {
        method,
        body: body ? JSON.stringify(Object.fromEntries(body)) : undefined,
      }),
    onSuccess: async (response) => {
      if (response.latency_ms != null) return
      setEditing('')
      onChoose(response.profile?.id || '')
      await Promise.all([query.refetch(), client.invalidateQueries({ queryKey: ['fitting', id] })])
    },
  })
  if (!query.data) return <p>{query.error?.message || tr('加载中', 'Loading')}</p>
  return (
    <details>
      <summary>{tr('管理生图引擎', 'Manage image engines')}</summary>
      <fieldset disabled={update.isPending}>
        <select
          aria-label={tr('编辑配置', 'Edit profile')}
          value={editing}
          onChange={(e) => setEditing(e.target.value)}
        >
          <option value="">{tr('新增引擎', 'New engine')}</option>
          {query.data.profiles
            .filter((p) => !p.is_builtin)
            .map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
        </select>
        <form
          key={editing}
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault()
            const body = new FormData(e.currentTarget)
            e.currentTarget.reset()
            update.mutate({ body })
          }}
        >
          <input type="hidden" name="id" value={editing} />
          <input
            name="name"
            placeholder={tr('引擎名', 'Engine name')}
            defaultValue={selected?.name}
            required
          />
          <select name="provider" aria-label={tr('供应商', 'Provider')} defaultValue={selected?.provider}>
            {query.data.providers.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
          <input name="base_url" type="url" placeholder="Base URL" defaultValue={selected?.base_url} />
          <input name="model" placeholder="Model ID" defaultValue={selected?.model} required />
          <input
            name="api_key"
            placeholder={editing ? tr('留空保留密钥', 'Leave blank to keep key') : 'API key'}
            type="password"
            autoComplete="new-password"
          />
          <select
            name="edit_mode"
            aria-label={tr('编辑模式', 'Edit mode')}
            defaultValue={selected?.edit_mode}
          >
            <option value="multi">{tr('多图', 'Multiple')}</option>
            <option value="single">{tr('单图', 'Single')}</option>
            <option value="none">{tr('关闭', 'None')}</option>
          </select>
          <input
            name="style_hint"
            placeholder={tr('风格提示', 'Style')}
            defaultValue={selected?.style_hint}
          />
          <button>{tr('保存', 'Save')}</button>
        </form>
        {editing && (
          <div className="wr-row">
            <button
              onClick={() => {
                if (
                  confirm(
                    tr(
                      '测试将生成一张图片，可能产生费用。继续？',
                      'Generate a test image? Charges may apply.',
                    ),
                  )
                )
                  update.mutate({ suffix: '/' + editing + '/test' })
              }}
            >
              {tr('测试', 'Test')}
            </button>
            <button
              onClick={() => {
                if (confirm(tr('永久删除该引擎配置？', 'Delete this engine permanently?')))
                  update.mutate({ suffix: '/' + editing, method: 'DELETE' })
              }}
            >
              {tr('删除', 'Delete')}
            </button>
          </div>
        )}
        <p role="status">
          {update.error?.message ||
            (update.isPending
              ? tr('请稍候', 'Please wait')
              : update.data?.latency_ms != null
                ? update.data.latency_ms + ' ms'
                : update.isSuccess
                  ? tr('已更新', 'Updated')
                  : '')}
        </p>
      </fieldset>
    </details>
  )
}
