import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { Shirt } from 'lucide-react'
import { tr, token as userToken } from '../../api'

async function load(url: string, signal: AbortSignal) {
  const token = userToken()
  const response = await fetch(url, {
    signal,
    headers: token ? { Authorization: 'Bearer ' + token } : {},
    mode: 'same-origin',
    cache: 'no-store',
  })
  if (!response.ok) throw Error(response.statusText)
  return response.blob()
}

// Keep the decoded frame visible until its successor is ready. Each frame owns
// its blob URL, so late downloads cannot replace a newer outfit.
export function Photo({ src, alt, stage = false }: { src?: string; alt: string; stage?: boolean }) {
  const [ready, setReady] = useState('')
  const [failed, setFailed] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!src) {
      setReady('')
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    let objectUrl = ''
    async function prepare() {
      try {
        setFailed(false)
        let url = src!
        if (url.startsWith('/api/')) {
          const body = await load(url, signal)
          if (signal.aborted) return
          url = objectUrl = URL.createObjectURL(body)
        }
        const image = new Image()
        image.src = url
        await image.decode()
        if (!signal.aborted) setReady(url)
      } catch {
        if (!signal.aborted) {
          setReady('')
          setFailed(true)
        }
      }
    }
    const observer =
      !stage && typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver(
            (entries) => {
              if (entries.some((e) => e.isIntersecting)) {
                observer?.disconnect()
                void prepare()
              }
            },
            { rootMargin: '160px' },
          )
        : null
    if (observer) observer.observe(ref.current!)
    else void prepare()
    return () => {
      controller.abort()
      observer?.disconnect()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [src, stage])
  return (
    <div ref={ref} className="wr-frame">
      <AnimatePresence>
        {ready ? (
          <motion.img
            key={ready}
            src={ready}
            alt={alt}
            exit={{ opacity: 0 }}
            initial={{ opacity: 0, scale: stage ? 1.025 : 1 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: stage ? 0.35 : 0.16 }}
          />
        ) : (
          <>
            <Shirt size={stage ? 52 : 27} strokeWidth={1.1} />
            {stage && (
              <span>
                {failed
                  ? tr('暂无预览，请上传定妆照或试穿', 'Add a portrait or try on an outfit')
                  : tr('准备中…', 'Preparing…')}
              </span>
            )}
          </>
        )}
      </AnimatePresence>
    </div>
  )
}

interface Viewer {
  destroy: () => void
  resetCamera: () => void
  setAutoRotate: (value: boolean) => void
}
export function Media({ url, model, splat }: { url: string; model: boolean; splat: boolean }) {
  const target = useRef<HTMLDivElement>(null)
  const [phase, setPhase] = useState('loading')
  const reduced = useReducedMotion()
  const [rotate, setRotate] = useState(!reduced)
  const viewer = useRef<Viewer | null>(null)
  useEffect(() => {
    const node = target.current!
    const controller = new AbortController()
    const { signal } = controller
    let objectUrl = ''
    let video: HTMLVideoElement | undefined
    const fail = () => {
      if (!signal.aborted) setPhase('failed')
    }
    const ready = () => {
      if (!signal.aborted) setPhase('ready')
    }
    async function mount() {
      const blob = await load(url, signal)
      if (signal.aborted) return
      if (model) {
        if (!document.createElement('canvas').getContext('webgl2')) throw Error('WebGL2')
        const modulePath = splat ? '/app/splat-viewer.js' : '/vendor/model-viewer.min.js'
        const module = await import(/* @vite-ignore */ modulePath)
        if (signal.aborted) return
        if (splat) {
          const buffer = await blob.arrayBuffer()
          if (signal.aborted) return
          viewer.current = module.mountSplatViewer(node, buffer, { autoRotate: !reduced })
          ready()
        } else {
          const element = document.createElement('model-viewer')
          element.setAttribute('camera-controls', '')
          if (!reduced) element.setAttribute('auto-rotate', '')
          element.addEventListener('error', fail, { signal })
          element.addEventListener('load', ready, { signal })
          element.setAttribute('src', (objectUrl = URL.createObjectURL(blob)))
          node.append(element)
        }
      } else {
        video = document.createElement('video')
        video.controls = true
        video.loop = true
        video.muted = true
        video.playsInline = true
        video.autoplay = !reduced
        video.addEventListener('error', fail, { signal })
        video.addEventListener('loadeddata', ready, { signal })
        video.src = objectUrl = URL.createObjectURL(blob)
        node.append(video)
      }
    }
    mount().catch(fail)
    return () => {
      controller.abort()
      viewer.current?.destroy()
      viewer.current = null
      if (video) {
        video.pause()
        video.removeAttribute('src')
        video.load()
      }
      node.replaceChildren()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [url, model, splat, reduced])
  return (
    <>
      <div ref={target} className="wr-media" />
      {phase !== 'ready' && (
        <span role="status">
          {phase === 'failed'
            ? tr('素材无法展示，请切换到 2D', 'Unavailable. Switch to 2D.')
            : tr('加载中…', 'Loading…')}
        </span>
      )}
      {phase === 'ready' && model && splat && (
        <div className="wr-rotation">
          <button onClick={() => viewer.current?.resetCamera()}>{tr('复位', 'Reset')}</button>
          <button
            onClick={() => {
              viewer.current?.setAutoRotate(!rotate)
              setRotate(!rotate)
            }}
          >
            {rotate ? tr('暂停', 'Pause') : tr('旋转', 'Rotate')}
          </button>
        </div>
      )}
    </>
  )
}
