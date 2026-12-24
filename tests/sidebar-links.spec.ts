import { test, expect } from '@playwright/test'
import { adminHeaders } from './helpers'

/** Sidebar items are real links: they can be opened in a new tab, and still navigate in the app. */
test.describe('Sidebar links', () => {
  test.beforeEach(async ({ context, baseURL }) => {
    const { cookie } = await adminHeaders()
    const [name, ...value] = cookie.split('=')
    await context.addCookies([{ name, value: value.join('='), url: baseURL!, secure: name.startsWith('__Host-') }])
    await context.addInitScript(() => localStorage.setItem('mc-sidebar-expanded', 'true'))
  })

  test('a plain click stays in the page; a modified or middle click opens a tab', async ({ page, context }) => {
    await page.goto('/')
    // The first-run welcome covers the page on a new install.
    const skip = page.getByRole('button', { name: 'Skip setup' })
    await skip.click({ timeout: 30_000 })
    await expect(skip).toBeHidden()
    const sidebar = page.getByRole('navigation', { name: 'Main navigation' })
    const tasks = sidebar.getByRole('link', { name: 'Tasks', exact: true })
    await expect(tasks).toHaveAttribute('href', '/tasks')

    await page.evaluate(() => { (window as unknown as { samePage: boolean }).samePage = true })
    await tasks.click()
    await expect(page).toHaveURL(/\/tasks$/)
    await expect(tasks).toHaveAttribute('aria-current', 'page')
    expect(await page.evaluate(() => (window as unknown as { samePage?: boolean }).samePage)).toBe(true)
    expect(context.pages()).toHaveLength(1)

    const activity = sidebar.getByRole('link', { name: 'Activity', exact: true })
    for (const options of [{ modifiers: ['ControlOrMeta' as const] }, { button: 'middle' as const }]) {
      const opened = context.waitForEvent('page')
      await activity.click(options)
      const tab = await opened
      await expect(tab).toHaveURL(/\/activity$/)
      await expect(
        tab.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Activity', exact: true }),
      ).toHaveAttribute('aria-current', 'page')
      await expect(page).toHaveURL(/\/tasks$/)
      await tab.close()
    }
  })
})
