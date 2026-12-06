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

  const setBrightloom = (changes) => page.evaluate((patch) => {
    Object.assign(window.__fake.apps.find((a) => a.app === 'Brightloom'), patch)
  }, changes)
  const callLog = () => page.evaluate(() => ({
    reads: window.__fake.rulesRead.calls,
    writes: window.__fake.calls.setAppRule.length,
    actions: JSON.stringify(window.__fake.calls)
  }))
  const releaseRead = () => page.evaluate(() => window.__fake.rulesRead.held.shift().resolve())
  const holdWrite = async (mode, choice) => {
    await page.evaluate((nextMode) => {
      Object.assign(window.__fake.rulesWrite, { mode: nextMode, hold: true })
    }, mode)
    await choice.click()
    await page.waitForFunction(() => window.__fake.rulesWrite.release !== null)
  }
  const releaseWrite = () => page.evaluate(() => window.__fake.rulesWrite.release())
  const refreshStatus = 'Refreshing the sorter rules…'
  const saveRefusal = 'The rule was not saved.'
  const savedBanner = section.getByText(/^Rule saved\./)

  // Start the recovery checks from a settled table even when the ordering probe fails.
  await reload('normal')
  const beforeRefresh = await rulesState()
  await setBrightloom({ rule: 'keep', kept: 57, thrownAway: 19, undecided: 400 })
  await reload('hold')
  const pending = await rulesState()
  const expectedPending = { ...beforeRefresh, readStatus: [refreshStatus] }
  check('rules refresh after a thrown save: shows progress alongside the retained table',
    JSON.stringify(pending) === JSON.stringify(expectedPending), JSON.stringify(pending))
  await releaseRead()
  await section.getByText(refreshStatus, { exact: true }).waitFor({ state: 'hidden' })
  const refreshed = await rulesState()
  const expectedRefresh = { rule: 'Usually keep', counts: ['57 75%', '19', '400'], readStatus: [], saveError: saveRefusal }
  check('rules refresh after a thrown save: the current reply updates the rule and counts and ends progress',
    JSON.stringify(refreshed) === JSON.stringify(expectedRefresh), JSON.stringify(refreshed))

  await reload('refuse')
  await setBrightloom({ kept: 60, thrownAway: 20, undecided: 399 })
  await page.evaluate(() => { window.__fake.rulesRead.mode = 'normal' })
  const beforeRecovery = await callLog()
  await retry.click()
  await retry.waitFor({ state: 'hidden' })
  const recovered = await rulesState()
  const expectedRecovery = { ...expectedRefresh, counts: ['60 75%', '20', '399'] }
  const recoveryCalls = await callLog()
  check('rules Retry after a thrown save: reads once and clears the read warning',
    recoveryCalls.reads === beforeRecovery.reads + 1 &&
    recoveryCalls.actions === beforeRecovery.actions &&
    JSON.stringify(recovered) === JSON.stringify(expectedRecovery), JSON.stringify(recovered))

  for (const outcome of ['refuse', 'normal']) {
    await reload('refuse')
    const refused = outcome === 'refuse'
    const beforeWrite = await callLog()
    await holdWrite(outcome, throwAway)
    await reload('hold')
    await setBrightloom(refused ? { kept: 63, thrownAway: 21, undecided: 398 } : { kept: 66, thrownAway: 22, undecided: 397 })
    await releaseWrite()
    if (refused) await section.getByText('Generated rule save refused.', { exact: true }).waitFor()
    else await savedBanner.waitFor()
    const reply = await rulesState()
    const writeCalls = await callLog()
    const expectedReply = refused
      ? { rule: 'Usually keep', counts: ['63 75%', '21', '398'], readStatus: [], saveError: 'Generated rule save refused.' }
      : { rule: 'Usually throw away', counts: ['66 75%', '22', '397'], readStatus: [], saveError: undefined }
    const label = refused ? 'structured refusal' : 'successful save'
    check('rules write: ' + label + ' uses the returned table without another read',
      writeCalls.writes === beforeWrite.writes + 1 &&
      writeCalls.reads === beforeWrite.reads + 1 &&
      JSON.stringify(reply) === JSON.stringify(expectedReply) &&
      (await savedBanner.isVisible()) === !refused, JSON.stringify(reply))
    await releaseRead()
    await settle()
    const afterLateRead = await rulesState()
    check('rules write: read started during the save cannot replace the ' + label + ' table',
      JSON.stringify(afterLateRead) === JSON.stringify(expectedReply) &&
      (await savedBanner.isVisible()) === !refused, JSON.stringify(afterLateRead))
  }

  await savedBanner.waitFor()
  const beforeHeldSave = await rulesState()
  await holdWrite('throw', keep)
  check('rules save: a pending save hides the previous success banner', !(await savedBanner.isVisible()))

  await setBrightloom({ kept: 69, thrownAway: 23, undecided: 396 })
  await reload('hold')
  await releaseWrite()
  await saveError.waitFor()
  const pendingRead = await rulesState()
  const expectedPendingRead = { ...beforeHeldSave, readStatus: [refreshStatus], saveError: saveRefusal }
  check('rules save throw: refresh started during save still shows progress',
    JSON.stringify(pendingRead) === JSON.stringify(expectedPendingRead), JSON.stringify(pendingRead))
  await releaseRead()
  await settle()
  const newerRead = await rulesState()
  const expectedNewerRead = { ...expectedPendingRead, counts: ['69 75%', '23', '396'], readStatus: [] }
  check('rules save throw: refresh started during save updates the table',
    JSON.stringify(newerRead) === JSON.stringify(expectedNewerRead) &&
    !(await savedBanner.isVisible()), JSON.stringify(newerRead))

  await reload('normal')
  await reload('refuse')
  const beforeThrownRetry = await rulesState()
  await page.evaluate(() => { window.__fake.rulesRead.mode = 'hold' })
  await retry.click()
  await page.waitForFunction(() => window.__fake.rulesRead.held.length === 1)
  check('rules save throw during Retry: Retry is disabled while its read is pending', await retry.isDisabled())
  await holdWrite('throw', keep)
  await releaseWrite()
  await saveError.waitFor()
  const interruptedRetry = await rulesState()
  const expectedInterruptedRetry = { ...beforeThrownRetry, saveError: saveRefusal }
  check('rules save throw during Retry: Retry is enabled and the read warning stays',
    await retry.isVisible() && await retry.isEnabled() &&
    JSON.stringify(interruptedRetry) === JSON.stringify(expectedInterruptedRetry), JSON.stringify(interruptedRetry))
  await releaseRead()
  await settle()
  check('rules save throw during Retry: the retired reply leaves the warning and Retry available',
    await retry.isVisible() && await retry.isEnabled() &&
    JSON.stringify(await rulesState()) === JSON.stringify(expectedInterruptedRetry))

  await setBrightloom({ kept: 72, thrownAway: 24, undecided: 395 })
  await page.evaluate(() => { window.__fake.rulesRead.mode = 'normal' })
  const beforeSecondRetry = await callLog()
  await retry.click()
  await retry.waitFor({ state: 'hidden' })
  const afterSecondRetry = await callLog()
  const retried = await rulesState()
  const expectedRetried = { ...expectedInterruptedRetry, counts: ['72 75%', '24', '395'], readStatus: [] }
  check('rules save throw during Retry: another Retry sends one read and preserves the save warning',
    afterSecondRetry.reads === beforeSecondRetry.reads + 1 &&
    afterSecondRetry.actions === beforeSecondRetry.actions &&
    JSON.stringify(retried) === JSON.stringify(expectedRetried) &&
    !(await savedBanner.isVisible()), JSON.stringify(retried))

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
