import { useEffect, useRef, useState, type CSSProperties, type ElementType, type ReactNode } from 'react'

export interface MaskedHeadingProps {
  text: string
  tag?: ElementType
  mediaType?: 'image' | 'video'
  src: string
  poster?: string
  fillScale?: number
  parallax?: number
  drift?: number
  brightness?: number
  saturation?: number
  grayscale?: boolean
  reveal?: 'rise' | 'wipe' | 'fade' | 'none'
  trigger?: 'view' | 'mount' | 'hover'
  duration?: number
  stagger?: number
  align?: 'left' | 'center' | 'right'
  weight?: number
  tracking?: string
  lineHeight?: number
  textScale?: number
  className?: string
  style?: CSSProperties
}

/**
 * ReactBits Masked Heading — SVG text mask with parallax + drift media.
 * 参考：https://reactbits.dev/text-animations/masked-heading
 */
export function MaskedHeading({
  text,
  tag: Tag = 'h1',
  mediaType = 'image',
  src,
  poster = '',
  fillScale = 1.25,
  parallax = 26,
  drift = 18,
  brightness = 1,
  saturation = 1,
  grayscale = false,
  reveal = 'rise',
  trigger = 'view',
  duration = 1.1,
  stagger = 0.09,
  align = 'center',
  weight = 700,
  tracking = '-0.03em',
  lineHeight = 1.06,
  textScale = 0.115,
  className = '',
  style,
}: MaskedHeadingProps) {
  const svgRef = useRef<SVGSVGElement>(null)
  const mediaRef = useRef<SVGGElement | null>(null)
  const wordsRef = useRef<SVGTextElement[]>([])
  // 真实词宽居中排版：按每个词的实际 getBBox 宽度排布并居中，避免一长一短的词（如 RASGO AI）
  // 在旧版「等宽槽位」算法下中间拉出过宽的空洞；字体未就绪前先按字符数比例估算防首帧跳动。
  const [wordCenters, setWordCenters] = useState<number[] | null>(null)

  const words = text.split(' ')

  useEffect(() => {
    const container = svgRef.current
    const media = mediaRef.current
    if (!container || !media) return

    // ── Parallax（跟随鼠标）+ Drift（纯 rAF 正弦缓动，移除 gsap 依赖并在后台隐藏时暂停） ──
    let pointerX = 0
    let pointerY = 0
    let currentX = 0
    let currentY = 0
    let isVisible = true
    let startTime = performance.now()
    let revealRafIds: number[] = []
    let webAnims: Animation[] = []

    const onMove = (e: PointerEvent) => {
      const rect = container.getBoundingClientRect()
      const cx = rect.left + rect.width / 2
      const cy = rect.top + rect.height / 2
      pointerX = ((e.clientX - cx) / rect.width) * 2
      pointerY = ((e.clientY - cy) / rect.height) * 2
    }
    container.addEventListener('pointermove', onMove, { passive: true })

    let rafId = 0
    const tick = (now: number) => {
      if (!document.hidden && isVisible) {
        const elapsed = (now - startTime) / 1000
        // 等价于 yoyo sine.inOut 4s / 5.5s
        const idleX = (0.5 - 0.5 * Math.cos((elapsed / 4) * Math.PI)) * drift
        const idleY = (0.5 - 0.5 * Math.cos((elapsed / 5.5) * Math.PI)) * drift * 0.6
        currentX += (pointerX * parallax + idleX - currentX) * 0.08
        currentY += (pointerY * parallax + idleY - currentY) * 0.08
        media.setAttribute('transform', `translate(${-currentX} ${-currentY})`)
      }
      rafId = requestAnimationFrame(tick)
    }
    rafId = requestAnimationFrame(tick)

    const visObserver = new IntersectionObserver(
      (entries) => {
        isVisible = entries.some((entry) => entry.isIntersecting)
      },
      { threshold: 0.01 },
    )
    visObserver.observe(container)

    // ── Reveal 入场（原生 rAF / WAAPI，保持 power4.out 曲线） ──
    let observer: IntersectionObserver | null = null
    const wordEls = wordsRef.current.filter(Boolean)
    const run = () => {
      if (!wordEls.length) return
      if (reveal === 'rise') {
        const durMs = Math.max(1, duration * 1000)
        wordEls.forEach((el, i) => {
          const finalY = parseFloat(el.getAttribute('y') || '0')
          const delayMs = i * stagger * 1000
          const t0 = performance.now() + delayMs
          el.setAttribute('y', String(finalY + 40))
          el.style.opacity = '0'
          const step = (now: number) => {
            if (now < t0) {
              revealRafIds.push(requestAnimationFrame(step))
              return
            }
            const p = Math.min(1, (now - t0) / durMs)
            const eased = 1 - Math.pow(1 - p, 4) // power4.out
            el.setAttribute('y', String(finalY + 40 * (1 - eased)))
            el.style.opacity = String(eased)
            if (p < 1) revealRafIds.push(requestAnimationFrame(step))
          }
          revealRafIds.push(requestAnimationFrame(step))
        })
      } else if (reveal === 'wipe' && typeof container.animate === 'function') {
        webAnims.push(
          container.animate(
            [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0% 0 0)' }],
            { duration: duration * 1000, easing: 'cubic-bezier(0.45, 0, 0.55, 1)', fill: 'both' },
          ),
        )
      } else if (reveal === 'fade' && typeof container.animate === 'function') {
        webAnims.push(
          container.animate(
            [{ opacity: 0 }, { opacity: 1 }],
            { duration: duration * 1000, easing: 'cubic-bezier(0.25, 0.46, 0.45, 0.94)', fill: 'both' },
          ),
        )
      }
    }

    if (trigger === 'mount') {
      run()
    } else if (trigger === 'view') {
      observer = new IntersectionObserver(
        (entries) => {
          entries.forEach((e) => {
            if (e.isIntersecting) {
              run()
              observer?.disconnect()
            }
          })
        },
        { threshold: 0.3 },
      )
      observer.observe(container)
    }

    return () => {
      cancelAnimationFrame(rafId)
      revealRafIds.forEach((id) => cancelAnimationFrame(id))
      revealRafIds = []
      webAnims.forEach((anim) => anim.cancel())
      webAnims = []
      container.removeEventListener('pointermove', onMove)
      observer?.disconnect()
      visObserver.disconnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parallax, drift, reveal, trigger, duration, stagger])

  // 墨迹居中测量：等 webfont 就绪后读各词真实 getBBox().width，按自然词间距整体居中排布
  useEffect(() => {
    let cancelled = false
    const measure = () => {
      const els = wordsRef.current.slice(0, words.length)
      if (els.length !== words.length || els.some((el) => !el)) return
      const widths = els.map((el) => el.getBBox().width)
      if (widths.some((w) => !w)) return // 字体未就绪，bbox 为 0，等下次
      const wordGap = svgHeight * 0.14
      const total = widths.reduce((sum, w) => sum + w, 0) + wordGap * Math.max(0, widths.length - 1)
      const startX = align === 'left' ? 20 : align === 'right' ? svgWidth - 20 - total : (svgWidth - total) / 2
      let cursor = startX
      const nextCenters = widths.map((w) => {
        const center = cursor + w / 2
        cursor += w + wordGap
        return Math.round(center * 10) / 10
      })
      setWordCenters((prev) =>
        prev && prev.length === nextCenters.length && prev.every((v, idx) => v === nextCenters[idx])
          ? prev
          : nextCenters,
      )
    }
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready.then(() => { if (!cancelled) measure() })
    } else {
      measure()
    }
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, align, weight, tracking])

  const containerStyle: CSSProperties = {
    position: 'relative',
    width: '100%',
    lineHeight,
    fontWeight: weight,
    letterSpacing: tracking,
    textAlign: align,
    ...style,
  }

  const svgWidth = 1000
  const svgHeight = 300
  const fontSize = svgHeight * 0.40
  const fallbackGap = svgHeight * 0.14
  const estWidths = words.map((w) => Math.max(fontSize * 0.55, w.length * fontSize * 0.68))
  const estTotal = estWidths.reduce((sum, w) => sum + w, 0) + fallbackGap * Math.max(0, words.length - 1)
  const fallbackStart = align === 'left' ? 20 : align === 'right' ? svgWidth - 20 - estTotal : (svgWidth - estTotal) / 2
  const fallbackCenters: number[] = []
  {
    let cursor = fallbackStart
    for (const w of estWidths) {
      fallbackCenters.push(cursor + w / 2)
      cursor += w + fallbackGap
    }
  }

  const svgContent: ReactNode = (
    <>
      <defs>
        <mask id="mh-mask">
          <rect width={svgWidth} height={svgHeight} fill="black" />
          {words.map((w, i) => {
            const xCenter = wordCenters?.[i] ?? fallbackCenters[i]
            return (
              <text
                key={i}
                ref={(el) => { if (el) wordsRef.current[i] = el }}
                x={xCenter}
                y={svgHeight * 0.68}
                textAnchor="middle"
                fontSize={fontSize}
                fontWeight={weight}
                fontFamily="inherit"
                fill="white"
              >
                {w}
              </text>
            )
          })}
        </mask>
      </defs>
      <g mask="url(#mh-mask)" style={{ filter: `brightness(${brightness}) saturate(${saturation}) ${grayscale ? 'grayscale(1)' : ''}` }}>
        <g ref={mediaRef}>
          <image
            href={src}
            x={-svgWidth * (fillScale - 1) / 2}
            y={-svgHeight * (fillScale - 1) / 2}
            width={svgWidth * fillScale}
            height={svgHeight * fillScale}
            preserveAspectRatio="xMidYMid slice"
          />
        </g>
      </g>
    </>
  )

  return (
    <Tag className={className} style={containerStyle}>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${svgWidth} ${svgHeight}`}
        preserveAspectRatio="xMidYMid meet"
        style={{ width: '100%', height: `${textScale * 100}vw`, maxHeight: '320px', display: 'block' }}
      >
        {svgContent}
      </svg>
    </Tag>
  )
}
