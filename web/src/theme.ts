import { create } from 'zustand'

export const useTheme = create<{ theme: string; change: (theme: string) => void }>((set) => ({
  theme: localStorage.xiyu_theme || 'auto',
  change(theme) {
    localStorage.xiyu_theme = theme
    set({ theme })
  },
}))
