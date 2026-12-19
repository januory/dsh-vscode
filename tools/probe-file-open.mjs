/**
 * Open the VS Code tab, then reach into the same-origin frame and try to open a
 * file. The frame is same-origin with dsh, so `contentDocument` is reachable
 * directly and no per-frame execution context is needed.
 */

/** Run an expression in the top document and hand back a JSON-serialisable value. */
const probe = async (evalJs, expression) => {
  try {
    return await evalJs(expression)
  } catch (error) {
    return `ERROR: ${error.message}`
  }
}

/** An expression evaluated inside the VS Code frame. */
const IN_FRAME = `(function(){ var f = document.querySelector('iframe[title="VS Code"]'); if (!f) return 'NO FRAME'; var d = f.contentDocument; if (!d) return 'NO contentDocument (cross-origin?)'; return d })()`

export default async ({ evalJs, wait, consoleLines, exceptions }) => {
  console.log('--- opening a Session ---')
  console.log(await probe(evalJs, `(() => {
    const target = [...document.querySelectorAll('button,a,[role="button"],li,div,span')]
      .filter(e => e.getBoundingClientRect().height > 8)
      .find(e => (e.innerText || e.textContent || '').trim().startsWith('新会话'))
    if (!target) return 'no new-session control'
    target.click(); return 'opened a session'
  })()`))
  await wait(9000)

  console.log('\n--- revealing the right sidebar ---')
  console.log(await probe(evalJs, `(() => {
    const controls = [...document.querySelectorAll('button,[role="button"]')]
      .map(e => ({ e, r: e.getBoundingClientRect() })).filter(c => c.r.y < 60 && c.r.width > 0)
    if (!controls.length) return 'no top control'
    controls.reduce((a, b) => (b.r.x > a.r.x ? b : a)).e.click()
    return 'revealed'
  })()`))
  await wait(4000)

  console.log('\n--- opening the VS Code tab ---')
  console.log(await probe(evalJs, `(() => {
    const leaf = [...document.querySelectorAll('*')].find(e => e.children.length === 0 && (e.textContent || '').trim() === 'VS Code')
    if (!leaf) return 'no VS Code entry'
    let node = leaf
    for (let hop = 0; hop < 6 && node; hop += 1) {
      if (node.tagName === 'BUTTON' || node.getAttribute?.('role') === 'button') break
      node = node.parentElement
    }
    if (!node) return 'no clickable ancestor'
    node.click(); return 'clicked'
  })()`))
  await wait(25000)

  console.log('\n--- frame reachable? ---')
  console.log(await probe(evalJs, `(() => {
    const f = document.querySelector('iframe[title="VS Code"]')
    if (!f) return 'NO FRAME'
    const d = f.contentDocument
    if (!d) return 'contentDocument is null (cross-origin)'
    return 'reachable, readyState=' + d.readyState
  })()`))

  console.log('\n--- explorer rows in the frame ---')
  console.log(await probe(evalJs, `(() => {
    const d = document.querySelector('iframe[title="VS Code"]')?.contentDocument
    if (!d) return 'no frame document'
    const rows = [...d.querySelectorAll('.monaco-list-row')]
    return JSON.stringify(rows.map(r => ({
      label: (r.getAttribute('aria-label') || r.textContent || '').trim().slice(0, 40),
    })).slice(0, 20))
  })()`))

  console.log('\n--- opening the first file the explorer lists ---')
  console.log(await probe(evalJs, `(() => {
    const d = document.querySelector('iframe[title="VS Code"]')?.contentDocument
    if (!d) return 'no frame document'
    const rows = [...d.querySelectorAll('.monaco-list-row')]
    if (!rows.length) return 'no explorer rows'
    const row = rows[0]
    const label = row.querySelector('.label-name') || row
    label.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    label.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    label.click()
    return 'clicked ' + (row.getAttribute('aria-label') || row.textContent || '').trim().slice(0, 40)
  })()`))
  await wait(9000)

  console.log('\n--- editor state ---')
  console.log(await probe(evalJs, `(() => {
    const d = document.querySelector('iframe[title="VS Code"]')?.contentDocument
    if (!d) return 'no frame document'
    const openTabs = [...d.querySelectorAll('.tabs-container .tab')].map(t => (t.getAttribute('aria-label') || t.textContent || '').trim().slice(0, 30))
    const lines = [...d.querySelectorAll('.view-lines .view-line')].map(l => (l.textContent || '').slice(0, 60))
    const dialogs = [...d.querySelectorAll('.monaco-dialog-box, .quick-input-widget .confirm-progress, [role="dialog"]')]
      .map(x => (x.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 200))
    return JSON.stringify({ openTabs, editorLines: lines, dialogs }, null, 1)
  })()`))

  console.log('\n--- resources that did not load ---')
  console.log(await probe(evalJs, `(() => {
    // The console says "Failed to load resource: 404" without naming the URL.
    // PerformanceResourceTiming carries responseStatus, which is the only place
    // in the page that pairs a status with the request that produced it.
    const out = []
    for (const [label, win] of [['top', window], ['frame', document.querySelector('iframe[title="VS Code"]')?.contentWindow]]) {
      if (!win?.performance) continue
      const entries = win.performance.getEntriesByType('resource')
      const bad = entries.filter(e => e.responseStatus >= 400)
      out.push({
        where: label,
        total: entries.length,
        failed: bad.map(e => ({ status: e.responseStatus, url: e.name.slice(0, 200) })),
      })
    }
    return JSON.stringify(out, null, 1)
  })()`))

  console.log('\n--- frame URL and remote authority ---')
  console.log(await probe(evalJs, `(() => {
    const f = document.querySelector('iframe[title="VS Code"]')
    if (!f) return 'NO FRAME'
    const d = f.contentDocument
    if (!d) return 'no contentDocument'
    // Every vscode-remote:// URI the workbench mints names the authority reh
    // derived from the request headers; this is where a wrong one shows up.
    const text = (d.body?.innerText || '')
    return JSON.stringify({ src: f.contentWindow.location.href.slice(0, 120) })
  })()`))

  // cdp-drive dumps every console line and page exception after this returns;
  // grep its output for `CSP` and `violates` rather than filtering twice here.
}