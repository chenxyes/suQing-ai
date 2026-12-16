import { Voice } from './Voice'
import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router'
import { useMutation } from '@tanstack/react-query'
import { Send, Camera, Heart, Gift, MessageCircle, X } from 'lucide-react'
import { tr } from '../../api'
import { Listen, media, useRead, write } from './common'
import Bind from './bind'

interface Turn {
  role: string
  content: string
  image?: string
}
interface DateInfo {
  activeSession?: { id: number; title: string }
  hasUserPortrait: boolean
}
interface Reply {
  sleeping?: boolean
  segments?: { text: string; stickers?: { url?: string; tag: string }[] }[]
  wardrobeAction?: {
    item?: { id: number }
    shouldSendTryonPhoto: boolean
    poseId?: string
    expressionId?: string
    preferFullBody?: boolean
  }
  shouldTriggerCyberPhoto?: boolean
  shouldTriggerDatePhoto?: boolean
  settledDate?: unknown
}
function Photo({ src }: { src: string }) {
  const [url, set] = useState('')
  useEffect(() => {
    if (!src.startsWith('/api/')) return
    const c = new AbortController()
    let blob = ''
    media(src, c.signal)
      .then((v) => {
        if (c.signal.aborted) URL.revokeObjectURL(v)
        else set((blob = v))
      })
      .catch(() => set(''))
    return () => {
      c.abort()
      if (blob) URL.revokeObjectURL(blob)
    }
  }, [src])
  const href = src.startsWith('/api/') ? url : src
  return href ? (
    <a href={href} rel="noreferrer" target="_blank">
      <img src={href} alt={tr('照片', 'Photo')} />
    </a>
  ) : (
    <small>{tr('暂时无法显示图片', 'Image unavailable')}</small>
  )
}
async function shrink(file: File) {
  const bmp = await createImageBitmap(file)
  const scale = Math.min(1, 1280 / Math.max(bmp.width, bmp.height))
  const canvas = document.createElement('canvas')
  canvas.width = bmp.width * scale
  canvas.height = bmp.height * scale
  canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height)
  bmp.close()
  return canvas.toDataURL('image/jpeg', 0.88)
}
export default function Chat({ id }: { id: string }) {
  const loc = useLocation()
  return loc.pathname.endsWith('bind.html') ? <Bind id={id} /> : <Thread key={id + loc.key} id={id} />
}
function Thread({ id }: { id: string }) {
  const base = '/api/companions/' + id
  const loc = useLocation()
  const [params] = useSearchParams()
  const [draft, setDraft] = useState<string>(loc.state?.draft || '')
  const [date, toggle] = useState(params.get('date') === '1')
  const [pose, setPose] = useState('')
  const [title, setTitle] = useState('')
  const [attachment, attach] = useState<{ image: string; purpose: string }>()
  const [turns, setTurns] = useState<Turn[]>([])
  const messages = useRef<HTMLDivElement>(null)
  const me = useRead<{
    name: string
    current_mood: string
    presence_mode: string
    avatar_url: string
    wechat_user_id: string
  }>(base)
  const history = useRead<Turn[] | { turns: Turn[] }>(base + '/context?limit=20', !turns.length)
  const dating = useRead<DateInfo>(base + '/date-mode')
  const catalog = useRead<{ couplePoses: { id: string; label: string }[] }>('/api/wardrobe/catalog', date)
  const session = dating.data?.activeSession
  const past = Array.isArray(history.data) ? history.data : history.data?.turns || []
  function add(content: string, image?: string, role = 'assistant') {
    setTurns((old) => [...old, { role, content, image }])
  }
  async function photo(image?: string, note?: string) {
    const data = await write<{ image_url: string }>(
      base + '/date-mode/' + (image ? 'cyber-photo' : 'photo'),
      { image, note, include_user: true, pose_id: pose || undefined },
    )
    add('', data.image_url)
  }
  const action = useMutation({
    mutationFn: (fn: () => Promise<void>) => fn(),
    onSuccess: () => {
      void dating.refetch()
      void me.refetch()
    },
  })
  useEffect(() => {
    const el = messages.current
    if (el) el.scrollTop = el.scrollHeight
  }, [turns, history.data, action.isPending, date])
  function send() {
    if (action.isPending || (!draft.trim() && !attachment)) return
    const text =
      draft.trim() ||
      (attachment?.purpose === 'gift'
        ? tr('送你这个试试看', 'Try this gift')
        : tr('一起拍张合影吧', 'Take a photo together'))
    const image = attachment?.image
    setDraft('')
    attach(undefined)
    toggle(false)
    action.mutate(async () => {
      let res: Reply
      try {
        res = await write<Reply>(base + '/playground-chat', {
          text,
          image,
          image_purpose: attachment?.purpose,
        })
      } catch (e) {
        setDraft(draft)
        attach(attachment)
        throw e
      }
      add(text, image, 'user')
      if (res.sleeping)
        add(
          tr('消息已送达，醒来后会回复。', 'Delivered. Expect a reply after sleep.'),
          undefined,
          'notice',
        )
      for (const seg of res.segments || []) {
        if (seg.text) add(seg.text)
        for (const sticker of seg.stickers || []) add(sticker.url ? '' : sticker.tag, sticker.url)
      }
      if (res.settledDate)
        add(tr('约会已写入共同记忆', 'Date added to shared memories'), undefined, 'notice')
      const w = res.wardrobeAction
      if (w?.item && w.shouldSendTryonPhoto) {
        const out = await write<{ tryon_image_url: string }>(base + '/wardrobe/' + w.item.id + '/tryon', {
          compose_with_wearing: true,
          pose_id: w.poseId,
          expression_id: w.expressionId,
          prefer_full_body: !!w.preferFullBody,
        })
        if (out.tryon_image_url) add('', out.tryon_image_url)
      } else if (res.shouldTriggerCyberPhoto && image) await photo(image, text)
      else if (res.shouldTriggerDatePhoto) await photo(undefined, text)
    })
  }
  function upload(purpose: string, label: string) {
    return (
      <label>
        {purpose === 'gift' ? <Gift size={16} /> : <Camera size={16} />}
        {label}
        <input
          className="sr-only"
          disabled={action.isPending}
          type="file"
          accept="image/*"
          onChange={(e) => {
            const f = e.target.files?.[0]
            e.target.value = ''
            if (f)
              action.mutate(async () => {
                const image = await shrink(f)
                if (purpose === 'portrait') await write(base + '/user-visual-reference', { image })
                else attach({ image, purpose })
              })
          }}
        />
      </label>
    )
  }
  return (
    <section className="sq-journal sq-chat">
      <div className="sq-row">
        <img className="sq-face" src={me.data?.avatar_url || '/default-avatar.webp'} alt="" />
        <strong>{me.data?.name}</strong>
        <small>{session?.title || me.data?.current_mood}</small>
        <Link
          style={{ marginInlineStart: 'auto' }}
          to={'/app/bind.html?id=' + id + (me.data?.wechat_user_id ? '&rebind=true' : '')}
        >
          <MessageCircle size={16} />
          {tr('微信', 'WeChat')}
        </Link>
      </div>
      <div ref={messages} className="sq-log" role="log">
        {history.isPending ? (
          <p>{tr('读取对话中…', 'Loading…')}</p>
        ) : (
          !past.length &&
          !turns.length && <p>{tr('今天有什么想分享的吗？', 'Anything to share today?')}</p>
        )}
        {[...past, ...turns]
          .filter((t) => ['assistant', 'user', 'notice'].includes(t.role))
          .map((t, i) => (
            <div key={i} className={'sq-msg ' + t.role}>
              {t.image && <Photo src={t.image} />}
              {t.role === 'assistant' ? t.content?.replace(/\|\||｜｜/g, '\n') : t.content}
              {t.role === 'assistant' && t.content && <Listen base={base} text={t.content} />}
            </div>
          ))}
        {action.isPending && <small role="status">{tr('请稍候…', 'One moment…')}</small>}
      </div>
      {(action.error || me.error || dating.error || history.error) && (
        <p role="alert">{(action.error || me.error || dating.error || history.error)?.message}</p>
      )}
      <fieldset disabled={action.isPending}>
        {date && (
          <div className="sq-sheet">
            <div className="sq-row">
              <select
                value={me.data?.presence_mode || ''}
                aria-label={tr('相处模式', 'Presence')}
                onChange={(e) => {
                  const presence_mode = e.target.value
                  action.mutate(async () => {
                    await write(base + '/presence-mode', { presence_mode }, 'PUT')
                  })
                }}
              >
                <option value="ldr">{tr('异地恋', 'Long distance')}</option>
                <option value="local">{tr('同城', 'Same city')}</option>
                <option value="digital">{tr('跨次元', 'Digital')}</option>
              </select>
              {upload(
                'portrait',
                dating.data?.hasUserPortrait
                  ? tr('更新本人照片', 'Update portrait')
                  : tr('上传本人照片', 'Add portrait'),
              )}
              <select
                value={pose}
                aria-label={tr('合影姿势', 'Pose')}
                onChange={(e) => setPose(e.target.value)}
              >
                <option value="">{tr('自动姿势', 'Auto pose')}</option>
                {catalog.data?.couplePoses?.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>
            {session ? (
              <div className="sq-row">
                <button onClick={() => action.mutate(() => photo())}>
                  {tr('拍摄合影', 'Take photo')}
                </button>
                <button
                  onClick={() =>
                    confirm(tr('结束约会并写入记忆？', 'End date and save memory?')) &&
                    action.mutate(async () => {
                      await write(base + '/date-mode/end', {
                        session_id: session.id,
                      })
                      toggle(false)
                    })
                  }
                >
                  {tr('结束约会', 'End date')}
                </button>
              </div>
            ) : (
              <div className="sq-row">
                {Object.entries({
                  shopping: tr('逛街', 'Shopping'),
                  movie: tr('电影', 'Movie'),
                  walk: tr('散步', 'Walk'),
                  dining: tr('晚餐', 'Dinner'),
                }).map(([activity_type, label]) => (
                  <button
                    key={activity_type}
                    onClick={() =>
                      action.mutate(async () => {
                        await write(base + '/date-mode/start', {
                          activity_type,
                        })
                        toggle(false)
                      })
                    }
                  >
                    {label}
                  </button>
                ))}
                <input
                  placeholder={tr('或自定义约会', 'Custom date')}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
                <button
                  disabled={!title.trim()}
                  onClick={() =>
                    action.mutate(async () => {
                      await write(base + '/date-mode/start', {
                        activity_type: 'custom',
                        title,
                        scene: title,
                      })
                      toggle(false)
                    })
                  }
                >
                  {tr('邀请', 'Invite')}
                </button>
              </div>
            )}
          </div>
        )}
        <div className="sq-row">
          <button aria-expanded={date} onClick={() => toggle(!date)}>
            <Heart size={16} />
            {tr('约会', 'Date')}
          </button>
          {upload('gift', tr('礼物', 'Gift'))}
          {upload('couple_photo', tr('背景合影', 'Backdrop'))}
          <Voice base={base} append={(text) => setDraft((prev) => prev + text)} />
        </div>
        {attachment && (
          <button onClick={() => attach(undefined)}>
            <img width="42" src={attachment.image} alt="" />
            <X size={16} />
          </button>
        )}
        <form
          className="sq-row"
          onSubmit={(e) => {
            e.preventDefault()
            send()
          }}
        >
          <textarea
            rows={2}
            value={draft}
            placeholder={tr('写一条消息…', 'Write a message…')}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                send()
              }
            }}
          />
          <button
            className="primary"
            disabled={!draft.trim() && !attachment}
            aria-label={tr('发送', 'Send')}
          >
            <Send size={19} />
          </button>
        </form>
      </fieldset>
    </section>
  )
}
