import { useEffect, useMemo, useRef, useState } from 'react'
import { buildReaderDocument } from '../lib/emailHtml'
import { assessLink, describeRisk, type LinkAssessment } from '../../../../shared/linkSafety'
import { confirmDialog } from './DialogHost'
import { useT } from '../lib/i18n'

interface Props {
  /** Already sanitized body HTML. */
  html: string
  theme: 'light' | 'dark'
  /** The reader chose "Show images": let the frame's policy load remote content. */
  allowRemote?: boolean
}

/**
 * Renders a message inside a sandboxed iframe.
 *
 * Previously the body went straight into the application document via
 * dangerouslySetInnerHTML. DOMPurify kept scripts out, but inline CSS could
 * still position content over the app's own chrome — which is all a convincing
 * in-app phishing prompt needs.
 *
 * The sandbox withholds `allow-scripts`, and that alone is the guarantee: no
 * script in this document runs, whatever survived the sanitizer. The two
 * capabilities it does grant are `allow-popups` (so `target="_blank"` links
 * open in the real browser) and `allow-same-origin` (so the parent can measure
 * the content and not clip long messages). See the note on the iframe below for
 * why that second one is safe here.
 */
export function ReaderFrame({ html, theme, allowRemote = false }: Props) {
  const frameRef = useRef<HTMLIFrameElement>(null)
  const [height, setHeight] = useState(320)
  const t = useT()
  // The destination of the link under the pointer or keyboard focus, shown
  // the way a browser's status bar would: the frame has no status bar.
  const [hovered, setHovered] = useState<{ href: string; assessment: LinkAssessment } | null>(null)
  const tRef = useRef(t)
  tRef.current = t

  const srcDoc = useMemo(() => buildReaderDocument(html, theme, allowRemote), [html, theme, allowRemote])

  // Measured from the parent, which is why the sandbox grants
  // `allow-same-origin` — see the note on the iframe below.
  useEffect(() => {
    const frame = frameRef.current
    if (!frame) return

    let cancelled = false

    const measure = () => {
      if (cancelled) return
      try {
        const doc = frame.contentDocument
        if (!doc?.body) return
        const next = Math.max(
          doc.body.scrollHeight,
          doc.documentElement?.scrollHeight || 0,
        )
        if (next > 0) setHeight(Math.min(next + 16, 20000))
      } catch {
        // Leave the last known height in place rather than collapsing.
      }
    }

    // Images and webfonts settle after load — on a slow connection, long after
    // any fixed delay — so the body is observed and re-measured whenever it
    // changes size. The timers stay as a fallback where ResizeObserver cannot
    // reach into the frame.
    let observer: ResizeObserver | null = null
    const observe = () => {
      measure()
      try {
        const body = frame.contentDocument?.body
        if (!body || typeof ResizeObserver === 'undefined') return
        observer?.disconnect()
        observer = new ResizeObserver(measure)
        observer.observe(body)
      } catch { /* the timers below still run */ }
    }

    // Links: show where each one really goes, and stop before opening one
    // whose text or address is built to mislead. The listeners run in this
    // (parent) document's context; the frame itself still runs no script.
    let linkDoc: Document | null = null
    const anchorOf = (target: EventTarget | null) => {
      const el = target as Element | null
      return el && typeof el.closest === 'function' ? el.closest('a[href]') as HTMLAnchorElement | null : null
    }
    const onOver = (event: Event) => {
      const a = anchorOf(event.target)
      if (!a) return
      const href = a.getAttribute('href') || ''
      setHovered({ href, assessment: assessLink(href, a.textContent || '') })
    }
    const onOut = (event: Event) => {
      if (anchorOf(event.target)) setHovered(null)
    }
    const onClick = (event: MouseEvent) => {
      const a = anchorOf(event.target)
      if (!a) return
      const href = a.getAttribute('href') || ''
      const assessment = assessLink(href, a.textContent || '')
      if (!assessment.risks.length) return
      event.preventDefault()
      event.stopPropagation()
      const tr = tRef.current
      const reasons = assessment.risks.map(risk => describeRisk(risk, assessment, tr)).join('\n\n')
      void confirmDialog({
        title: tr('This link may not go where it says'),
        body: `${reasons}\n\n${tr('It opens:')} ${href}`,
        confirmLabel: tr('Open anyway'),
        danger: true,
      }).then(ok => {
        // Through the shell's window-open handler, which hands it to the
        // system browser after its own scheme check.
        if (ok) window.open(href, '_blank', 'noopener,noreferrer')
      })
    }
    const attachLinks = () => {
      try {
        const doc = frame.contentDocument
        if (!doc || doc === linkDoc) return
        linkDoc = doc
        doc.addEventListener('mouseover', onOver)
        doc.addEventListener('focusin', onOver)
        doc.addEventListener('mouseout', onOut)
        doc.addEventListener('focusout', onOut)
        doc.addEventListener('click', onClick, true)
      } catch { /* links still open; only the warning is lost */ }
    }
    frame.addEventListener('load', attachLinks)

    frame.addEventListener('load', observe)
    const timers = [80, 300, 900, 2000].map(delay => window.setTimeout(() => { attachLinks(); measure() }, delay))

    return () => {
      cancelled = true
      frame.removeEventListener('load', observe)
      frame.removeEventListener('load', attachLinks)
      if (linkDoc) {
        linkDoc.removeEventListener('mouseover', onOver)
        linkDoc.removeEventListener('focusin', onOver)
        linkDoc.removeEventListener('mouseout', onOut)
        linkDoc.removeEventListener('focusout', onOut)
        linkDoc.removeEventListener('click', onClick, true)
      }
      setHovered(null)
      observer?.disconnect()
      timers.forEach(window.clearTimeout)
    }
  }, [srcDoc])

  const risky = !!hovered?.assessment.risks.length
  return (
    <div className="relative">
      <iframe
        ref={frameRef}
        title="Message"
        // `allow-scripts` is deliberately absent, and that is the whole guarantee:
        // the browser then refuses to run any script in this document — inline,
        // external, event handlers, javascript: URLs — regardless of what
        // survived the sanitizer. `allow-same-origin` is safe precisely because
        // of that (the dangerous combination is the two together, which would let
        // the frame remove its own sandbox), and it is what lets the parent
        // measure the content so a long message is not clipped.
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        srcDoc={srcDoc}
        className="w-full border-0 bg-transparent"
        style={{ height }}
      />
      {hovered && (
        // Sticky inside the reader's scroll area, so it sits at the bottom of
        // what is visible however far down the message the link is.
        <div className="sticky bottom-2 h-0 pointer-events-none" aria-live="polite">
          <div
            className={`absolute bottom-0 left-2 max-w-[calc(100%-1rem)] truncate rounded-lg border px-2.5 py-1 text-[11.5px] shadow-sm glass-elevated ${risky ? 'border-danger/40 text-danger' : 'border-line text-ink-2'}`}
            data-testid="link-destination"
          >
            {risky && <span className="font-semibold mr-1.5">{t('Check this link')} ·</span>}
            {hovered.assessment.host
              ? <><span className="font-medium text-ink">{hovered.assessment.host}</span>{hovered.assessment.asciiHost && <span className="ml-1">({hovered.assessment.asciiHost})</span>}<span className="ml-1.5 opacity-70">{hovered.href}</span></>
              : hovered.href}
          </div>
        </div>
      )}
    </div>
  )
}
