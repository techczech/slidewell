// Exercise confirmation on the mounted Auto sorting page. The fake holds the reply
// without pushing a busy status, as IPC can still be pending while main reports idle.
export async function checkSendOutcomes(page, check) {
  const sort = page.getByRole('button', { name: 'Sort now', exact: true })
  const period = page.getByRole('combobox', { name: 'Period to sort' })
  const confirm = page.getByRole('dialog', { name: 'Send to Haiku' })
  const send = confirm.getByRole('button', { name: 'Send 58 to Haiku' })
  const result = page.locator('.as-sort .sorter-cloud-result')
  const refused = 'The batch expired before it was sent. Press Sort now again.'
  const marker = 'Invented lost send reply'
  const unknown = 'Could not confirm whether the screenshots were sent. To try again, press Sort now and review the new batch.'
  const lostReply = { level: 'warning', text: '[sorter-cloud] Confirmed send reply unavailable.', args: 1 }
  const diagnostics = []
  const recordDiagnostic = (entry) => {
    const level = entry.type()
    if (level === 'warning' || level === 'error') {
      diagnostics.push({ level, text: entry.text(), args: entry.args().length })
    }
  }
  const takeDiagnostics = () => diagnostics.splice(0)

  await page.evaluate(({ refused, marker }) => {
    const { cloud } = window.sw
    const attempt = window.__fake.sendAttempt = {
      prepare: cloud.prepare, send: cloud.send, batches: [], sent: [], escaped: null, outcome: 'refused'
    }
    attempt.observeRejection = (event) => {
      if (event.reason?.message !== marker) return
      attempt.escaped = marker
      event.preventDefault() // Record only the injected rejection, separately from unrelated page errors.
    }
    window.addEventListener('unhandledrejection', attempt.observeRejection)
    cloud.prepare = async () => {
      const preview = await attempt.prepare()
      const { period, periods } = window.__fake.sorter
      const { label } = periods.find((entry) => entry.id === period)
      const token = `send-test-${attempt.batches.length + 1}`
      attempt.batches.push({ token, period })
      return { ...preview, token, period, periodLabel: label, periodPrefix: `${label}: `, message: `${label}: ask Haiku about 58 screenshots?` }
    }
    cloud.send = async (token) => {
      attempt.sent.push(token)
      if (attempt.outcome === 'refused') return { message: refused, error: refused, sent: 0 }
      if (attempt.outcome === 'resolved') return attempt.send(token)
      return new Promise((_, reject) => { attempt.reject = () => reject(new Error(marker)) })
    }
  }, { refused, marker })

  page.on('console', recordDiagnostic)
  await sort.click()
  await send.click()
  await result.filter({ hasText: refused }).waitFor()
  check('A resolved send refusal shows the service summary', (await result.innerText()) === refused && (await confirm.count()) === 0)
  const refusalDiagnostics = takeDiagnostics()
  check('A resolved send refusal emits no warning or error', refusalDiagnostics.length === 0, JSON.stringify(refusalDiagnostics))

  await period.selectOption('7d')
  await page.evaluate(() => { window.__fake.sendAttempt.outcome = 'held' })
  await sort.click()
  await send.evaluate((button) => {
    button.click()
    button.click()
  })
  await page.waitForFunction(() => Boolean(window.__fake.sendAttempt.reject))
  await confirm.waitFor({ state: 'hidden' })
  const state = () => page.evaluate(() => {
    const { batches, sent, escaped } = window.__fake.sendAttempt
    return { batches, sent, escaped }
  })
  const held = await state()
  check('Confirming a held send calls the bridge only once', JSON.stringify(held.sent) === '["send-test-1","send-test-2"]', JSON.stringify(held))

  const canSort = async () => (await sort.count()) > 0 && await sort.isEnabled()
  async function trySortWhileHeld(label) {
    const enabled = await canSort()
    if (enabled) {
      await sort.click()
      await confirm.getByRole('button', { name: 'Not now' }).click()
    }
    const pending = await state()
    check(`A held send prevents another Sort now ${label}`, !enabled && pending.batches.length === held.batches.length,
      `Sort now enabled: ${enabled} | previews prepared: ${pending.batches.length} (started with ${held.batches.length})`)
  }
  await trySortWhileHeld('on the same page')
  const triageTabs = page.locator('.triage-controls .scope-tab')
  await triageTabs.first().click()
  await page.waitForSelector('.as-tab', { state: 'detached' })
  await triageTabs.filter({ hasText: 'Auto sorting' }).click()
  await page.waitForSelector('.as-tab h2')
  await trySortWhileHeld('after returning to Auto sorting')

  await page.evaluate(() => { window.__fake.sendAttempt.reject() })
  await page.waitForFunction(({ marker, unknown }) =>
    window.__fake.sendAttempt.escaped === marker || document.querySelector('.as-sort .sorter-cloud-result')?.textContent === unknown,
  { marker, unknown }, { timeout: 5000 })
  const visible = (await result.allTextContents())[0]
  const afterFailure = await state()
  check('A rejected send shows that its outcome could not be confirmed', visible === unknown && afterFailure.escaped === null,
    `status: ${visible ?? '(absent)'} | unhandled rejection: ${afterFailure.escaped ?? '(none)'}`)
  check('A rejected send leaves Sort now available without sending again', await canSort() && (await confirm.count()) === 0 &&
    JSON.stringify(afterFailure.sent) === JSON.stringify(held.sent), JSON.stringify(afterFailure))
  const rejectionDiagnostics = takeDiagnostics()
  check('A rejected send emits one local warning with no payload',
    JSON.stringify(rejectionDiagnostics) === JSON.stringify([lostReply]), JSON.stringify(rejectionDiagnostics))

  await period.selectOption('90d')
  await page.evaluate(() => { window.__fake.sendAttempt.outcome = 'resolved' })
  await sort.click()
  await confirm.getByRole('heading', { name: 'Last 90 days: ask Haiku about 58 screenshots?' }).waitFor()
  const beforeConfirm = await state()
  const batch = beforeConfirm.batches.at(-1)
  check('Trying again prepares a fresh preview for the selected period and waits for confirmation',
    beforeConfirm.batches.length === afterFailure.batches.length + 1 && batch.period === '90d' &&
    batch.token !== held.batches.at(-1).token && JSON.stringify(beforeConfirm.sent) === JSON.stringify(afterFailure.sent),
    JSON.stringify(beforeConfirm))
  await send.click()
  await result.filter({ hasText: 'Asked Haiku about 58 screenshots' }).waitFor()
  const afterConfirm = await state()
  check('The new confirmation sends only the fresh token and shows its summary',
    JSON.stringify(afterConfirm.sent) === JSON.stringify([...beforeConfirm.sent, batch.token]), JSON.stringify(afterConfirm))
  const successDiagnostics = takeDiagnostics()
  check('A successful send emits no warning or error', successDiagnostics.length === 0, JSON.stringify(successDiagnostics))
  page.off('console', recordDiagnostic)

  await period.selectOption('30d')
  await page.evaluate(() => {
    const attempt = window.__fake.sendAttempt
    window.sw.cloud.prepare = attempt.prepare
    window.sw.cloud.send = attempt.send
    window.removeEventListener('unhandledrejection', attempt.observeRejection)
  })
}
