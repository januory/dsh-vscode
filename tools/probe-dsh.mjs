/**
 * Exploration pass over a booted dsh page: reveal the right Sidebar and report what
 * a VS Code tab renders there. Re-run after UI changes.
 */

/** Run an expression in the page and hand back a JSON-serialisable value. */
const probe = async (evalJs, expression) => {
  try {
    return await evalJs(expression)
  } catch (error) {
    return `ERROR: ${error.message}`
  }
}

export default async ({ evalJs, wait, send }) => {
  console.log('--- controls along the top edge ---')
  console.log(await probe(evalJs, `JSON.stringify([...document.querySelectorAll('button,[role="button"]')]
    .map(e => { const r = e.getBoundingClientRect(); return {
      x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width),
      label: e.getAttribute('aria-label') || e.getAttribute('title') || (e.innerText || '').trim().slice(0, 24),
    } }).filter(c => c.y < 60 && c.w > 0).slice(0, 20))`))

  console.log('\n--- clicking the right-most top control (sidebar toggle) ---')
  console.log(await probe(evalJs, `(() => {
    const controls = [...document.querySelectorAll('button,[role="button"]')]
      .map(e => ({ e, r: e.getBoundingClientRect() }))
      .filter(c => c.r.y < 60 && c.r.width > 0)
    if (controls.length === 0) return 'no top control'
    const target = controls.reduce((a, b) => (b.r.x > a.r.x ? b : a))
    target.e.click()
    return 'clicked at x=' + Math.round(target.r.x) + ' label=' + (target.e.getAttribute('aria-label') || target.e.getAttribute('title') || '')
  })()`))
  await wait(6000)

  console.log('\n--- right sidebar columns ---')
  console.log(await probe(evalJs, `JSON.stringify([...document.querySelectorAll('[class*="rightbar"]')]
    .map(e => ({ cls: (e.className || '').toString().slice(0, 60), w: Math.round(e.getBoundingClientRect().width) })))`))

  // Capture the guide before opening anything, so the capsule glyphs are visible.
  const guideShot = await send('Page.captureScreenshot', { format: 'png' })
  const { writeFile } = await import('node:fs/promises')
  await writeFile('/tmp/dsh-guide.png', Buffer.from(guideShot.data, 'base64'))
  console.log('guide screenshot: /tmp/dsh-guide.png')

  console.log('\n--- guide / tab labels now visible ---')
  console.log(await probe(evalJs, `JSON.stringify([...document.querySelectorAll('[class*="rightbar"] *')]
    .filter(e => e.children.length === 0 && (e.textContent || '').trim())
    .map(e => (e.textContent || '').trim().slice(0, 40)).slice(0, 30))`))

  console.log('\n--- iframes ---')
  console.log(await probe(evalJs, `JSON.stringify([...document.querySelectorAll('iframe')].map(f => ({ src: (f.src || '').slice(0, 110), title: f.title })))`))

  console.log('\n--- VS Code mentions outside SCRIPT/STYLE ---')
  console.log(await probe(evalJs, `JSON.stringify([...document.querySelectorAll('*')]
    .filter(e => e.children.length === 0 && !['SCRIPT', 'STYLE'].includes(e.tagName) && /vs ?code/i.test(e.textContent || ''))
    .map(e => ({ tag: e.tagName, text: (e.textContent || '').trim().slice(0, 50) })).slice(0, 12))`))

  console.log('\n--- opening the VS Code guide entry ---')
  console.log(await probe(evalJs, `(() => {
    const leaf = [...document.querySelectorAll('*')]
      .filter(e => e.children.length === 0 && (e.textContent || '').trim() === 'VS Code')
    if (leaf.length === 0) return 'no VS Code entry'
    let node = leaf[0]
    for (let hop = 0; hop < 6 && node; hop += 1) {
      if (node.getAttribute?.('role') === 'button' || node.tagName === 'BUTTON') break
      node = node.parentElement
    }
    if (!node) return 'no clickable ancestor'
    node.click()
    return 'clicked ' + node.tagName + ' role=' + (node.getAttribute('role') || '')
  })()`))
  await wait(20_000)

  console.log('\n--- iframes after opening ---')
  console.log(await probe(evalJs, `JSON.stringify([...document.querySelectorAll('iframe')].map(f => {
    const r = f.getBoundingClientRect()
    return { src: (f.src || '').slice(0, 120), title: f.title, w: Math.round(r.width), h: Math.round(r.height) }
  }))`))

  console.log('\n--- body state text, if any ---')
  console.log(await probe(evalJs, `JSON.stringify([...document.querySelectorAll('[data-dsh-vscode-state] *')]
    .map(e => (e.textContent || '').trim().slice(0, 120)).filter(Boolean).slice(0, 8))`))
}