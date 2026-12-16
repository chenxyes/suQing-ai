import { useEffect, useState, type CSSProperties } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate } from 'react-router'
import * as Dialog from '@radix-ui/react-dialog'
import { motion } from 'motion/react'
import {
  Maximize2,
  Sun,
  MessageCircle,
  CalendarHeart,
  ChevronRight,
  Shirt,
  BookOpenText,
  Clock3,
  Sunset,
  X,
} from 'lucide-react'
import { api, token, tr } from './api'
import type { Person } from './main'
import { source, type Piece } from './features/wardrobe/model'
import leaf from './leaf.svg'

type Activity = { time: string; activity: string }
type Wardrobe = {
  today_outfit_photo?: { url: string; created_at: number }
  active_outfit_slots: Record<string, Piece[]>
  current_weather?: { city: string; tempC: number }
}
const zone = 'Asia/Shanghai'
const time = (ms: number) =>
  new Date(ms).toLocaleTimeString('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit' })
const day = (ms: number) => new Date(ms).toLocaleDateString('sv-SE', { timeZone: zone })
function usePhoto(url?: string) {
  const [photo, set] = useState<{ url: string; src: string }>()
  useEffect(() => {
    if (!url) return
    const controller = new AbortController()
    let local = ''
    const image = new Image()
    image.onload = () => {
      if (!controller.signal.aborted) set({ url, src: image.src })
    }
    if (url.startsWith('/api/')) {
      fetch(url, {
        headers: { Authorization: 'Bearer ' + token() },
        signal: controller.signal,
        mode: 'same-origin',
        cache: 'no-store',
      })
        .then((r) => (r.ok ? r.blob() : Promise.reject()))
        .then((blob) => {
          if (!controller.signal.aborted) image.src = local = URL.createObjectURL(blob)
        })
        .catch(() => set((p) => (p?.url === url ? undefined : p)))
    } else if (/^https:\/\//.test(url)) image.src = url
    return () => {
      controller.abort()
      image.onload = null
      if (local) URL.revokeObjectURL(local)
    }
  }, [url])
  return photo?.url === url ? photo?.src : undefined
}
function PieceView({ item, base }: { item: Piece; base: string }) {
  const url = usePhoto(source(base, item))
  return (
    <span className="piece">
      <span className="pic">{url ? <img src={url} alt="" /> : <Shirt />}</span>
      {item.name}
    </span>
  )
}
function useToday<T>(path: string, date: string) {
  return useQuery({
    queryKey: ['moment', path, date],
    queryFn: ({ signal }) => api<T>(path, { signal }),
    refetchInterval: 60000,
    gcTime: 0,
  })
}
export default function Moment({ id, person }: { id: string; person: Person }) {
  const [now, tick] = useState(Date.now)
  useEffect(() => {
    const update = () => tick(Date.now()),
      timer = setInterval(
        () =>
          tick((old) => (Math.floor(old / 60000) === Math.floor(Date.now() / 60000) ? old : Date.now())),
        1000,
      )
    window.addEventListener('focus', update)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', update)
    }
  }, [])
  const date = day(now),
    base = '/api/companions/' + id + '/'
  const schedule = useToday<{ items: Activity[]; current_activity?: Activity }>(
    base + 'today?readonly=1',
    date,
  )
  const closet = useToday<Wardrobe>(base + 'wardrobe', date)
  const note = useToday<{ thought?: { content: string } }>(base + 'daily-thought?readonly=1', date)
  const diary = useToday<{ entries: { content: string; date_key: string; mood: string }[] }>(
    base + 'diary?limit=1',
    date,
  )
  const entry = diary.data?.entries?.[0],
    items = schedule.data?.items || [],
    current = schedule.data?.current_activity
  const start = Math.max(
    0,
    Math.min(items.length - 4, items.findIndex((i) => i.time === current?.time) - 2),
  )
  const look = closet.data?.today_outfit_photo,
    weather = closet.data?.current_weather
  const shot = usePhoto(!closet.isError && look && day(look.created_at) === date ? look.url : undefined)
  const pieces = Object.values(closet.data?.active_outfit_slots || {}).flat()
  const stamp = new Date(now).toLocaleDateString(tr('zh-CN', 'en-US'), {
    timeZone: zone,
    month: 'short',
    day: 'numeric',
    weekday: 'short',
  })
  const [panel, open] = useState('')
  const nav = useNavigate()
  const go = (page: string, extra = '') => nav('/app/' + page + '.html?id=' + id + extra)
  const caption = shot && look ? tr('穿搭照', 'Outfit') + ' · ' + time(look.created_at) : person.name
  const img = shot || person.avatar_url || '/default-avatar.webp'
  const piece = (item: Piece) => <PieceView key={item.id} item={item} base={base + 'wardrobe'} />
  return (
    <main className="sq-home">
      <section className="panel">
        <div className="scene">
          <button
            className="look"
            style={{ '--shot': 'url(' + JSON.stringify(img) + ')' } as CSSProperties}
            onClick={() => open('photo')}
          >
            <span className={shot ? 'frame' : 'frame fallback'}>
              <motion.img layoutId="outfit-photo" alt={person.name} src={img} />
            </span>
            <span className="photo-info">
              <Maximize2 />
              {caption}
            </span>
          </button>
          <div className="copy">
            <div className="moment-date">
              {stamp}　{time(now)}
              {weather && (
                <>
                  <span className="vline" />
                  <span className="weather">
                    <Sun />
                    {weather.city} {weather.tempC}°C
                  </span>
                </>
              )}
            </div>
            <h1 className="serif scene-title">
              {person.name}
              {current && ' ' + current.activity}
            </h1>
            <p className="thought">
              {note.data?.thought?.content
                ? '“' + note.data.thought.content + '”'
                : items.find((i) => i.time > time(now))?.activity ||
                  tr('今天还没有新留言。', 'No message yet today.')}
            </p>
            <div className="actions">
              <button className="pill primary" onClick={() => go('playground')}>
                <MessageCircle />
                {tr('找她聊聊', 'Chat')}
              </button>
              <button className="pill secondary" onClick={() => go('playground', '&date=1')}>
                <CalendarHeart />
                {tr('邀她约会', 'Go on a date')}
              </button>
            </div>
          </div>
        </div>
        <div className="schedule">
          <button className="day" onClick={() => open('day')}>
            <strong>{tr('她的一天', 'Her day')}</strong>
            <small>{stamp}</small>
          </button>
          <span className="vline" />
          <div className="track">
            {items.slice(start, start + 4).map((i, k) => {
              const active = current?.time === i.time
              return (
                <button className={'point' + (active ? ' now' : '')} key={k} onClick={() => open('day')}>
                  <span className="symbol">{active ? <Sunset /> : <Clock3 />}</span>
                  <span>
                    <time>{active ? tr('此刻', 'Now') : i.time}</time>
                    <strong>{i.activity}</strong>
                  </span>
                </button>
              )
            })}
            {!items.length && tr('暂无日程', 'No plans yet')}
          </div>
          <button className="go" aria-label={tr('完整日程', 'Full day')} onClick={() => open('day')}>
            <ChevronRight />
          </button>
        </div>
      </section>
      <div className="extras">
        <button className="panel feature" onClick={() => go('wardrobe')}>
          <span className="head">
            <Shirt />
            {tr('今日穿搭', 'Today’s look')}
            <span className="chev">
              {tr('进试衣间', 'Try on')}
              <ChevronRight />
            </span>
          </span>
          <span className="pieces">
            {pieces.slice(0, 3).map(piece)}
            {!pieces.length && tr('去挑一套穿搭', 'Choose an outfit')}
          </span>
        </button>
        <button className="panel feature note" onClick={() => go('diary')}>
          <span className="head">
            <BookOpenText />
            {tr('她的日记', 'Journal')}
            <span className="chev">
              {tr('读全文', 'Read')}
              <ChevronRight />
            </span>
          </span>
          <span className="excerpt">
            <strong className="serif">
              {entry?.mood || entry?.content?.split(/[。！？.!?\n]/)[0].slice(0, 16)}
            </strong>
            <span className="body">{entry?.content || tr('还没有日记', 'No entries yet')}</span>
          </span>
          <time>{entry?.date_key}</time>
          <span className="art">
            <img src={leaf} alt="" />
          </span>
        </button>
      </div>
      {[schedule, closet, diary, note].some((x) => x.isError) && (
        <button onClick={() => [schedule, closet, diary, note].forEach((q) => q.isError && q.refetch())}>
          {tr('部分内容加载失败，重试', 'Retry missing content')}
        </button>
      )}
      <Dialog.Root open={!!panel} onOpenChange={() => open('')}>
        <Dialog.Portal>
          <Dialog.Overlay className="sheet-bg" />
          <Dialog.Content className="sq-modal" aria-describedby={undefined}>
            <Dialog.Close style={{ float: 'right' }} aria-label={tr('关闭', 'Close')}>
              <X />
            </Dialog.Close>
            <Dialog.Title>{panel === 'photo' ? caption : stamp}</Dialog.Title>
            {panel === 'photo' ? (
              <>
                <img src={img} alt={caption} />
                {pieces.map((i) => (
                  <button key={i.id} onClick={() => go('wardrobe', '&item=' + i.id)}>
                    {i.name}
                  </button>
                ))}
                <button onClick={() => go('wardrobe')}>
                  {tr('进试衣间', 'Try on')}
                  <ChevronRight />
                </button>
              </>
            ) : (
              items.map((i, k) => (
                <p key={k}>
                  {i.time}　{i.activity}
                </p>
              ))
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </main>
  )
}
