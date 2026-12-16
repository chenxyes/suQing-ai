import { useEffect, useRef, useState } from 'react'
import { Mic, Square } from 'lucide-react'
import { tr } from '../../api'
import { write } from './common'

export function Voice({ base, append }: { base: string; append: (text: string) => void }) {
  const recorder = useRef<MediaRecorder | null>(null)
  const mounted = useRef(false)
  const [busy, setBusy] = useState(false)
  const [recording, setRecording] = useState(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      recorder.current?.stream.getTracks().forEach((t) => t.stop())
    }
  }, [])
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) return null
  async function record() {
    if (recorder.current?.state === 'recording') {
      recorder.current.stop()
      return
    }
    setBusy(true)
    let stream: MediaStream | undefined
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!mounted.current) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      const mic = new MediaRecorder(stream)
      recorder.current = mic
      const chunks: Blob[] = []
      mic.ondataavailable = (e) => chunks.push(e.data)
      const timer = setTimeout(() => {
        if (mic.state === 'recording') mic.stop()
      }, 60000)
      mic.onstop = async () => {
        clearTimeout(timer)
        mic.stream.getTracks().forEach((t) => t.stop())
        if (!mounted.current) return
        setBusy(true)
        setRecording(false)
        try {
          const blob = new Blob(chunks, { type: mic.mimeType })
          if (blob.size < 300 || blob.size > 1500000)
            throw Error(tr('录音过短或过长', 'Recording too short or too large'))
          const data = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => resolve(String(reader.result).split(',')[1])
            reader.onerror = () => reject(reader.error)
            reader.readAsDataURL(blob)
          })
          if (!mounted.current) return
          const result = await write<{ text: string }>(base + '/asr-transcribe', {
            audio_base64: data,
            mime: blob.type.split(';')[0],
          })
          if (mounted.current) append(result.text)
        } catch (err) {
          if (mounted.current) alert(String(err))
        } finally {
          setBusy(false)
        }
      }
      mic.start()
      setRecording(true)
    } catch (err) {
      stream?.getTracks().forEach((t) => t.stop())
      alert(String(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <button type="button" disabled={busy} onClick={record}>
      {recording ? <Square size={16} /> : <Mic size={16} />}
      {recording ? tr('停止', 'Stop') : tr('语音输入', 'Dictate')}
    </button>
  )
}
