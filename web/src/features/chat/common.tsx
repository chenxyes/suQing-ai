import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Volume2 } from 'lucide-react'
import { api, tr, token } from '../../api'
import './journal.css'

export function useRead<T>(path: string, enabled = true) {
  return useQuery({
    queryKey: ['journal', path],
    queryFn: ({ signal }) => api<T>(path, { signal }),
    enabled,
  })
}

export const write = <T,>(path: string, data?: unknown, method = 'POST') =>
  api<T>(path, { method, body: JSON.stringify(data) })

export async function media(path: string, signal: AbortSignal, text?: string) {
  const url = new URL(path, location.origin)
  if (url.origin !== location.origin) throw Error(tr('图片来源无效', 'Invalid media origin'))
  const response = await fetch(url, {
    signal,
    method: text ? 'POST' : 'GET',
    headers: {
      Authorization: 'Bearer ' + token(),
      'Content-Type': 'application/json',
    },
    body: text ? JSON.stringify({ text }) : undefined,
  })
  if (!response.ok) throw Error(tr('媒体加载失败', 'Could not load media'))
  return URL.createObjectURL(await response.blob())
}

export function Listen({ base, text }: { base: string; text: string }) {
  const caps = useRead<{ tts: boolean }>('/api/me/capabilities')
  const cancel = useRef<() => void>(() => {})
  const [playing, set] = useState(false)
  useEffect(() => () => cancel.current(), [text])
  async function play() {
    if (playing) {
      cancel.current()
      return
    }
    const controller = new AbortController()
    const player = new Audio()
    cancel.current = () => {
      controller.abort()
      player.pause()
      if (player.src) URL.revokeObjectURL(player.src)
      set(false)
    }
    player.onended = cancel.current
    set(true)
    try {
      const url = await media(base + '/tts-preview', controller.signal, text.slice(0, 100))
      if (controller.signal.aborted) {
        URL.revokeObjectURL(url)
        return
      }
      player.src = url
      await player.play()
    } catch (e) {
      if (!controller.signal.aborted) {
        cancel.current()
        alert(String(e))
      }
    }
  }
  return caps.data?.tts ? (
    <button type="button" aria-pressed={playing} aria-label={tr('朗读', 'Read aloud')} onClick={play}>
      <Volume2 size={16} />
    </button>
  ) : null
}
