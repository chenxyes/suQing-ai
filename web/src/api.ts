import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'

const lang = localStorage.getItem('xiyu_lang') || 'zh'
void i18n
  .use(initReactI18next)
  .init({ lng: lang.startsWith('en') ? 'en' : 'zh', resources: {}, fallbackLng: 'zh' })
document.documentElement.lang = i18n.language
export const tr = (zh: string, en: string) => (i18n.language === 'en' ? en : zh)

export function token(admin = false) {
  return admin
    ? localStorage.getItem('xiyu_admin_token')
    : localStorage.getItem('xiyu_token') || localStorage.getItem('auth_token')
}
function client(admin: boolean) {
  return async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (!path.startsWith('/api/') || new URL(path, location.origin).origin !== location.origin)
      throw Error('Invalid endpoint')
    const headers = new Headers(init.headers)
    const auth = token(admin)
    if (auth) headers.set('Authorization', 'Bearer ' + auth)
    if (typeof init.body === 'string' && !headers.has('Content-Type'))
      headers.set('Content-Type', 'application/json')
    const res = await fetch(path, { ...init, headers, cache: 'no-store' })
    if (res.status === 401 && auth && auth === token(admin) && path !== '/api/admin/login') {
      localStorage.removeItem(admin ? 'xiyu_admin_token' : 'xiyu_token')
      if (!admin) localStorage.removeItem('auth_token')
      location.replace(admin ? '/app/admin.html' : '/app/auth.html')
    }
    const body = await res.json().catch(() => ({ ok: false, message: res.statusText }))
    if (!res.ok || !body.ok)
      throw Object.assign(Error(body.message || body.error || res.statusText), { status: res.status })
    return body.data
  }
}
export const api = client(false)
export const adminApi = client(true)
