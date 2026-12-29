// Playwright reads PWDEBUG at import time and the inspector overrides headless: true.
process.env.PWDEBUG = '0'
const { chromium } = await import('playwright-core')

export const launchHeadless = () => chromium.launch({ headless: true })
