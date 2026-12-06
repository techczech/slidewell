// Drive the real Auto sorting tab while controlling the read replies at the renderer bridge.
export async function checkRulesReads(page, url, check) {
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(url)
  await page.getByRole('tab', { name: /^Triage/ }).click()
  await page.evaluate(() => {
    window.__fake.rulesRead.mode = 'refuse'
    window.__fake.sorter.report = null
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
  check('rules read: refusals are handled in the section', errors.length === 0, errors.join(' | '))
}
