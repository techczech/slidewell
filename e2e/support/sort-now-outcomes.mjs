// Exercise both Sort now routes on the mounted Auto sorting page with the existing fake bridge.
export async function checkSortNowOutcomes(page, check) {
  const button = page.getByRole('button', { name: 'Sort now', exact: true })
  const periodSelect = page.getByRole('combobox', { name: 'Period to sort' })
  const result = page.locator('.as-sort .sorter-cloud-result')
  const confirmation = page.getByRole('dialog', { name: 'Send to Haiku' })
  for (const { namespace, method, period, refusal, refusalText, failureText, retryText } of [
    {
      namespace: 'sorter',
      method: 'sort',
      period: '7d',
      refusal: { ok: false, error: 'The sorter is already running.' },
      refusalText: 'The sorter is already running.',
      failureText: 'Sorting on this Mac could not finish. Press Sort now to try again.',
      retryText: 'Sorted 3 from the last 7 days: 1 keep, 1 throwaway, 1 need a look.'
    },
    {
      namespace: 'cloud',
      method: 'prepare',
      period: '90d',
      refusal: { blocked: 'offline', local: { ok: true, message: 'Sorted on this Mac.' }, message: 'The service is offline.' },
      refusalText: 'Sorted on this Mac. The service is offline.',
      failureText: 'Could not prepare screenshots for the service. Press Sort now to try again.',
      retryText: 'Last 90 days: ask Haiku about 58 screenshots?'
    }
  ]) {
    const route = `${namespace}.${method}`
    const marker = `Invented rejection from ${route}`
    await page.evaluate(({ namespace, method, refusal }) => {
      const fake = window.__fake
      const bridge = window.sw[namespace]
      fake.sortNowAttempt = { original: bridge[method], periods: [], sentBefore: fake.calls.send.length }
      fake.cloud.settings.enabled = namespace === 'cloud'
      fake.push()
      bridge[method] = async () => refusal
    }, { namespace, method, refusal })
    await button.click()
    await result.filter({ hasText: refusalText }).waitFor()
    check(`Sort now shows the structured ${route} refusal`, (await result.innerText()) === refusalText)

    await periodSelect.selectOption(period)
    await page.evaluate(({ namespace, method, marker }) => {
      const { sortNowAttempt: attempt, sorter } = window.__fake
      attempt.escaped = null
      attempt.observeRejection = (event) => {
        if (event.reason?.message !== marker) return
        attempt.escaped = marker
        event.preventDefault() // Record the injected rejection without hiding unrelated page errors.
      }
      window.addEventListener('unhandledrejection', attempt.observeRejection)
      window.sw[namespace][method] = () => {
        attempt.periods.push(sorter.period)
        return new Promise((_, reject) => { attempt.reject = () => reject(new Error(marker)) })
      }
    }, { namespace, method, marker })
    await button.click()
    await page.waitForFunction(() => Boolean(window.__fake.sortNowAttempt.reject))
    await page.locator('.as-working progress').waitFor()
    check(`Pending ${route} clears the previous result and takes Sort now out of action`, (await result.count()) === 0 && (await button.count()) === 0)
    await page.evaluate(() => { window.__fake.sortNowAttempt.reject() })
    await page.waitForFunction(({ marker, failureText }) =>
      window.__fake.sortNowAttempt.escaped === marker || document.querySelector('.as-sort .sorter-cloud-result')?.textContent === failureText,
    { marker, failureText }, { timeout: 3000 })
    const visible = (await result.allTextContents())[0]
    const escaped = await page.evaluate(() => window.__fake.sortNowAttempt.escaped)
    check(`Sort now shows feedback when ${route} rejects`, visible === failureText && escaped === null,
      `status: ${visible ?? '(absent)'} | unhandled rejection: ${escaped ?? '(none)'}`)

    const state = () => page.evaluate(() => {
      const { sortNowAttempt, calls } = window.__fake
      return { periods: sortNowAttempt.periods, sent: calls.send.length - sortNowAttempt.sentBefore }
    })
    await button.waitFor()
    const beforeRetry = await state()
    check(`Rejected ${route} leaves an explicit retry with no confirmation or send`,
      (await button.isEnabled()) && (await confirmation.count()) === 0 && beforeRetry.sent === 0 &&
      beforeRetry.periods.length === 1 && beforeRetry.periods[0] === period && (await periodSelect.inputValue()) === period,
      JSON.stringify(beforeRetry))

    await page.evaluate(({ namespace, method }) => {
      const { sortNowAttempt: attempt, sorter } = window.__fake
      window.sw[namespace][method] = async () => {
        const selected = sorter.period
        attempt.periods.push(selected)
        const { label } = sorter.periods.find((entry) => entry.id === selected)
        if (namespace === 'sorter') {
          return { ok: true, sorted: 3, counts: { keep: 1, throwaway: 1, doubtful: 1 }, periodPhrase: ` from the ${label.toLowerCase()}` }
        }
        const preview = await attempt.original()
        return {
          ...preview, period: selected, periodLabel: label, periodPrefix: `${label}: `,
          local: { ok: true, message: `Sorted on this Mac for the ${label.toLowerCase()}.` },
          message: `${label}: ask Haiku about ${preview.toSend} screenshots?`
        }
      }
    }, { namespace, method })
    await button.click()
    const retryOutcome = namespace === 'sorter' ? result : confirmation.getByRole('heading')
    await retryOutcome.filter({ hasText: retryText }).waitFor()
    const afterRetry = await state()
    check(`Retry of ${route} uses the selected period and shows its own outcome`,
      (await retryOutcome.innerText()) === retryText && afterRetry.sent === 0 &&
      afterRetry.periods.length === 2 && afterRetry.periods[1] === period &&
      (await (namespace === 'sorter' ? confirmation : result).count()) === 0,
      JSON.stringify(afterRetry))
    if (namespace === 'cloud') await confirmation.getByRole('button', { name: 'Not now' }).click()
    await page.evaluate(({ namespace, method }) => {
      const attempt = window.__fake.sortNowAttempt
      window.sw[namespace][method] = attempt.original
      window.removeEventListener('unhandledrejection', attempt.observeRejection)
    }, { namespace, method })
  }
  await periodSelect.selectOption('30d')
}
