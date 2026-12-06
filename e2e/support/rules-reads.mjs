// Drive the real Auto sorting tab while controlling the read replies at the renderer bridge.
export async function checkRulesReads(page, url, check) {
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(url)
  await page.getByRole('tab', { name: /^Triage/ }).click()
  const trainedReport = await page.evaluate(() => {
    const { rulesRead, sorter } = window.__fake
    rulesRead.mode = 'refuse'
    const report = sorter.report
    sorter.report = null
    return report
  })
  await page.getByRole('tab', { name: 'Auto sorting', exact: true }).click()
  await page.locator('.as-untrained').waitFor()
  await page.locator('.sp').waitFor()

  const section = page.getByRole('region', { name: 'What the sorter goes by' })
  const unavailable = section.getByText('Could not read the sorter rules.', { exact: true })
  const stale = section.getByText('Could not refresh the sorter rules. Showing the counts and rules from the last successful read.', { exact: true })
  const empty = section.getByText('No screenshot has an app name yet.')
  const row = section.locator('[data-app="Brightloom"]')
  const keep = row.getByRole('radio', { name: 'Usually keep' })
  const saveError = section.locator('.gb-table-block .pic-error')
  const rulesState = () => section.evaluate((el) => {
    const row = el.querySelector('[data-app="Brightloom"]')
    return {
      rule: row?.querySelector('input:checked')?.labels[0].textContent.trim(),
      counts: Array.from(row?.querySelectorAll('td.n') ?? [], (cell) => cell.textContent.trim()),
      readStatus: Array.from(el.querySelectorAll('[role="status"]:not(.gb-saved)'), (status) => status.textContent.trim()),
      saveError: el.querySelector('.gb-table-block .pic-error')?.textContent
    }
  })
  const settle = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  // Changing the fake last-sort time runs the normal reloadKey path without running a sort.
  const reload = async (mode) => {
    const before = await page.evaluate((nextMode) => {
      const { rulesRead, sorter, push } = window.__fake
      rulesRead.mode = nextMode
      sorter.pending.lastProposedAt = new Date(Date.parse(sorter.pending.lastProposedAt) + 1000).toISOString()
      push()
      return rulesRead.calls
    }, mode)
    await page.waitForFunction((count) => window.__fake.rulesRead.calls > count, before)
    await settle()
  }

  await settle()
  check('rules read: first refusal keeps the untrained section visible with an explanation', await unavailable.isVisible() && !(await empty.isVisible()))

  await reload('empty')
  check('rules read: a successful empty table is distinct from a refusal', await empty.isVisible() && !(await unavailable.isVisible()) && !(await stale.isVisible()))

  await reload('normal')
  const lastGoodRow = await row.innerText()
  await reload('refuse')
  check('rules read: refused refresh labels the retained counts and rules', await stale.isVisible() && (await row.innerText()) === lastGoodRow)

  await reload('hold')
  await keep.check()
  await section.getByText(/^Rule saved\./).waitFor()
  await page.evaluate(() => window.__fake.rulesRead.held.shift().resolve())
  await settle()
  check('rules read: older success cannot replace an acknowledged rule', await keep.isChecked())
  const retry = section.getByRole('button', { name: 'Retry', exact: true })
  await reload('refuse')
  const canRetry = await retry.isVisible()
  check('rules Retry: a refused refresh offers Retry', canRetry)
  if (!canRetry) {
    check('rules read: refusals are handled in the section', errors.length === 0, errors.join(' | '))
    return
  }

  const train = page.getByRole('button', { name: 'Train on my past choices and test', exact: true })
  await train.click()
  check('rules Retry: training remains usable during a refused read', await page.evaluate(() => window.__fake.calls.train === 1) && await stale.isVisible())

  const beforeRetry = await page.evaluate(() => {
    const { apps, rulesRead, calls } = window.__fake
    apps.find((a) => a.app === 'Brightloom').kept = 41
    rulesRead.mode = 'hold'
    return { reads: rulesRead.calls, other: JSON.stringify(calls) }
  })
  await retry.click()
  await page.waitForFunction(() => window.__fake.rulesRead.held.length === 1)
  check('rules Retry: the notice stays while Retry is pending', await stale.isVisible() && await retry.isDisabled())
  await page.evaluate(() => window.__fake.rulesRead.held.shift().resolve())
  await retry.waitFor({ state: 'hidden' })
  const retryCalls = await page.evaluate(() => {
    const { rulesRead, calls } = window.__fake
    return { reads: rulesRead.calls, other: JSON.stringify(calls) }
  })
  check('rules Retry: one read and no other recorded actions', retryCalls.reads === beforeRetry.reads + 1 && retryCalls.other === beforeRetry.other)
  check('rules Retry: a clean reply clears the notice and refreshes the counts', !(await stale.isVisible()) && (await row.locator('td').nth(1).innerText()).startsWith('41') && await keep.isChecked())

  await reload('hold')
  const throwAway = row.getByRole('radio', { name: 'Usually throw away' })
  await throwAway.check()
  await page.evaluate(() => window.__fake.rulesRead.held.shift().reject(new Error('Generated obsolete rules read refused')))
  await settle()
  check('rules Retry: a late refusal cannot change the acknowledged rule or read status', await throwAway.isChecked() && !(await stale.isVisible()))

  await page.evaluate(() => { window.__fake.apps.find((a) => a.app === 'Brightloom').kept = 42 })
  await reload('normal')
  const writes = await page.evaluate(() => window.__fake.calls.setAppRule)
  check('rules Retry: a valid rule saves once and persists in the next read', JSON.stringify(writes) === '[["Brightloom","keep"],["Brightloom","throwaway"]]' && await throwAway.isChecked() && (await row.locator('td').nth(1).innerText()).startsWith('42'))

  for (const outcome of ['success', 'refusal']) {
    await reload('normal')
    const accepted = await rulesState()
    await page.evaluate(() => {
      const { apps, rulesWrite } = window.__fake
      Object.assign(apps.find((a) => a.app === 'Brightloom'), { rule: 'keep', kept: 63, thrownAway: 21, undecided: 306 })
      rulesWrite.mode = 'throw'
    })
    await reload('hold')
    await page.evaluate(() => {
      // The pending read already captured a different table.
      Object.assign(window.__fake.apps.find((a) => a.app === 'Brightloom'), { rule: 'throwaway', kept: 42, thrownAway: 11, undecided: 412 })
    })
    await keep.click()
    await saveError.waitFor()
    const expected = { ...accepted, saveError: 'The rule was not saved.' }
    const refused = await rulesState()
    check('rules save throw before late ' + outcome + ': keeps the accepted table and shows the save refusal', JSON.stringify(refused) === JSON.stringify(expected), JSON.stringify({ expected, actual: refused }))

    await page.evaluate((result) => {
      const reply = window.__fake.rulesRead.held.shift()
      if (result === 'success') reply.resolve()
      else reply.reject(new Error('Generated obsolete rules read refused'))
    }, outcome)
    await settle()
    const settled = await rulesState()
    check('rules save throw: late refresh ' + outcome + ' cannot change the rules state', JSON.stringify(settled) === JSON.stringify(expected), JSON.stringify({ expected, actual: settled }))
  }

  await page.evaluate((report) => {
    const { rulesRead, sorter, push } = window.__fake
    rulesRead.mode = 'refuse'
    sorter.report = report
    push()
  }, trainedReport)
  const accuracy = page.locator('.as-accuracy-toggle')
  await accuracy.click()
  await settle()
  check('rules Retry: the trained section also reports first refusal and leaves accuracy usable', await unavailable.isVisible() && await retry.isEnabled() && await page.locator('.sorter-table').isVisible())
  check('rules read: refusals are handled in the section', errors.length === 0, errors.join(' | '))
}
