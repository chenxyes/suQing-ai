import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { useMutation, useQuery } from '@tanstack/react-query'
import { api, tr } from '../../api'
import { write } from './common'

interface QR {
  session_id: string
  qr_base64: string
  qr_url: string
  bind_code?: string
}
interface Status {
  status: string
  companion_id?: number
  wechat_user_id?: string
  expires_in: number
}

export default function Bind({ id }: { id: string }) {
  const [params] = useSearchParams()
  const rebind = params.get('rebind') === 'true'
  const [legacy] = useState(
    () =>
      !id ||
      Boolean(
        localStorage.getItem('xiyu_pending_companion') ||
          sessionStorage.getItem('xiyu_pending_companion'),
      ),
  )
  useEffect(() => {
    if (legacy) {
      const url = new URL(location.href)
      url.searchParams.set('legacy', '1')
      location.replace(url)
    }
  }, [legacy])
  const path = '/api/wechat/bind-session'
  const qr = useMutation({
    mutationFn: async () =>
      write<QR>(path, {
        user_id: (await api<{ user: { id: number } }>('/api/auth/me')).user.id,
        rebind,
      }),
  })
  const session = qr.data?.session_id
  const check = useQuery({
    queryKey: ['journal', 'binding', session],
    enabled: !!session,
    queryFn: ({ signal }) =>
      api<Status>(path + '/' + encodeURIComponent(session!) + (rebind ? '?rebind=true' : ''), {
        signal,
        cache: 'no-store',
      }),
    refetchInterval: (q) =>
      q.state.error ||
      ['expired', 'success', 'failed'].includes(q.state.data?.status || '') ||
      q.state.data?.expires_in === 0
        ? false
        : 3000,
    gcTime: 0,
  })
  const result = check.data
  useEffect(() => {
    if (result?.status !== 'success') return
    for (const storage of [localStorage, sessionStorage]) {
      if (result.wechat_user_id) storage.setItem('xiyu_wechat_user_id', result.wechat_user_id)
      if (result.companion_id) storage.setItem('xiyu_companion_id', String(result.companion_id))
      storage.removeItem('xiyu_companion_summary')
    }
  }, [result])
  if (legacy) return null
  return (
    <section className="sq-journal sq-bind">
      <h2>{tr('微信绑定', 'Connect WeChat')}</h2>
      {result?.status === 'success' ? (
        <a href={'/app/dashboard.html?id=' + (result.companion_id || id)}>
          {tr('绑定成功，返回首页', 'Connected. Return home')}
        </a>
      ) : (
        <>
          <p>
            {rebind
              ? tr(
                  '生成二维码会停用此前的微信连接。',
                  'Generating a QR code will disconnect your existing account.',
                )
              : tr(
                  '用微信扫码添加好友，然后发送一条消息。',
                  'Scan in WeChat, add the contact and send a message.',
                )}
          </p>
          {result?.status === 'expired' || result?.expires_in === 0 ? (
            <p>{tr('已过期', 'Expired')}</p>
          ) : (
            qr.data && (
              <>
                <img
                  width="240"
                  src={qr.data.qr_base64 || qr.data.qr_url}
                  alt={tr('绑定二维码', 'Pairing QR code')}
                />
                <p>{qr.data.bind_code}</p>
              </>
            )
          )}
          <p role="alert">{(qr.error || check.error)?.message}</p>
          <button disabled={qr.isPending} className="primary" onClick={() => qr.mutate()}>
            {qr.isPending
              ? tr('生成中', 'Generating')
              : qr.data
                ? tr('刷新二维码', 'Refresh code')
                : tr('生成二维码', 'Generate QR code')}
          </button>
          <Link to={'/app/playground.html?id=' + id}>{tr('返回聊天', 'Back to chat')}</Link>
        </>
      )}
    </section>
  )
}
