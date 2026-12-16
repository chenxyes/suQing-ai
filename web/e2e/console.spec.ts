import { test, expect } from '@playwright/test'

test('real account, deep links, production assets and isolated admin', async ({ page, request }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const login = await request.post('/api/auth/login', {
    data: { account: 'consoletest', password: 'fixture-password' },
  })
  const { token } = await login.json()
  expect(token).toBeTruthy()
  await page.addInitScript((t) => {
    localStorage.xiyu_token = t
  }, token)
  await page.goto('/app/dashboard.html')
  await expect(page.locator('h1')).toContainText('测试角色')
  await expect(page.locator('.photo-info')).toContainText('穿搭照')
  const photo = '/api/companions/1/wardrobe/outfit-image/look.webp'
  expect((await request.get(photo)).status()).toBe(401)
  expect(
    (
      await request.get('/api/admin/stats/cost?view=daily', {
        headers: { Authorization: 'Bearer ' + token },
      })
    ).ok(),
  ).toBe(false)
  for (const route of [
    'playground',
    'wardrobe',
    'diary',
    'memories',
    'settings',
    'plugins',
    'stickers',
    'studio',
    'debug-prompt',
  ]) {
    await page.goto('/app/' + route + '.html?id=1')
    await expect(page.locator('.sq-top')).toBeVisible()
    await page.waitForLoadState('networkidle')
    expect(errors).toEqual([])
    expect(await page.locator('#root').innerText()).not.toContain('not found')
    if (route === 'memories') {
      await page.getByRole('button', { name: '共同故事' }).click()
      await page.waitForLoadState('networkidle')
      await page.getByRole('button', { name: '时光胶囊' }).click()
    }
    if (route === 'wardrobe') {
      await page.getByRole('button', { name: '360°', exact: true }).click()
      await expect(page.getByText(/暂无对应素材/)).toBeVisible()
      await page.getByRole('button', { name: '3D', exact: true }).click()
      await expect(page.getByText(/暂无对应素材/)).toBeVisible()
    }
  }
  await page.goto('/app/admin.html')
  await expect(page.locator('input[type=password]')).toBeVisible()
  await page.locator('input[name=username]').fill('admin')
  await page.locator('input[type=password]').fill('fixture-password')
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.locator('table')).toBeVisible()
  await page.getByRole('button', { name: '账号' }).click()
  await page.getByRole('button', { name: /consoletest/ }).click()
  await expect(page.getByText('用户画像', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '退出', exact: true }).click()
  expect(await page.evaluate(() => localStorage.xiyu_token)).toBe(token)
  expect(errors).toEqual([])
})
test('daily look and responsive schedule', async ({ page }, info) => {
  await page.addInitScript(() => {
    localStorage.xiyu_token = 'user'
  })
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url()),
      path = url.pathname
    const items = ['散步', '读书', '在窗边看日落', '做晚餐'].map((activity, i) => ({
      activity,
      time: ['08:00', '11:00', '16:00', '19:00'][i],
    }))
    const data = path.endsWith('/companion')
      ? { companion: { id: 8, name: '小雨' } }
      : path.endsWith('/today')
        ? { items, current_activity: items[2] }
        : path.endsWith('daily-thought')
          ? { thought: { content: '今天的晚霞真好看。' } }
          : path.endsWith('/diary')
            ? { entries: [{ date_key: '2026-12-06', content: '窗外的银杏叶落了一地。' }] }
            : path.endsWith('/wardrobe')
              ? {
                  today_outfit_photo: { url: '/api/photo', created_at: Date.now() },
                  active_outfit_slots: { top: [{ id: 9, name: '毛衣', source_image_path: 'test' }] },
                  current_weather: { tempC: 12, city: '杭州' },
                }
              : null
    if (data) return route.fulfill({ json: { ok: true, data } })
    return route.fulfill({ contentType: 'image/webp', path: '../public/default-avatar.webp' })
  })
  await page.goto('/app/dashboard.html')
  await expect(page.locator('.photo-info')).toContainText('穿搭照')
  for (const width of [375, 545, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: width === 545 ? 665 : 900 })
    await page.emulateMedia({ colorScheme: width === 768 ? 'dark' : 'light', reducedMotion: 'reduce' })
    await expect(page.locator('.scene-title')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    await expect
      .poll(async () =>
        page.locator('.frame').evaluate((el) => {
          const frame = el.getBoundingClientRect()
          const scene = el.parentElement!.getBoundingClientRect()
          return (
            frame.left >= scene.left &&
            frame.right <= scene.right &&
            Math.abs(frame.left + frame.width / 2 - scene.left - scene.width / 2) < scene.width * 0.05
          )
        }),
      )
      .toBe(true)
    await page.screenshot({ path: info.outputPath(width + '.png') })
  }
  await page.locator('.look').click()
  await expect(page.getByRole('dialog')).toContainText('毛衣')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
})
test('English hosted settings, dark mode and mobile navigation', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.xiyu_token = 'fixture'
    localStorage.xiyu_lang = 'en'
    localStorage.xiyu_theme = 'dark'
  })
  await page.setViewportSize({ width: 375, height: 812 })
  const calls: string[] = []
  await page.route('**/api/**', (route) => {
    const uri = new URL(route.request().url()).pathname
    calls.push(uri)
    const data = uri.endsWith('/companion')
      ? { companion: { id: 1, name: 'Mia', safe_mode: 1 } }
      : uri.endsWith('/status')
        ? { hosted_mode: true, single_user: true }
        : uri.endsWith('/plugins')
          ? { plugins: [] }
          : uri.endsWith('/wardrobe')
            ? { active_outfit_slots: {} }
            : {}
    return route.fulfill({ json: { ok: true, data } })
  })
  await page.goto('/app/settings.html')
  await expect(page.getByText('Appearance')).toBeVisible()
  await expect(page.locator('html')).toHaveClass(/dark/)
  await expect(page.getByText('Sign out')).toHaveCount(0)
  await expect(page.getByText('Models')).toHaveCount(0)
  expect(calls).not.toContain('/api/setup/provider-status')
  await page.getByRole('button', { name: 'Now', exact: true }).click()
  await expect(page.locator('.scene-title')).toContainText('Mia')
  await expect(page.locator('.fallback')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375)
})
