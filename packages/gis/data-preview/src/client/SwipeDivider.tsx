/** Swipe control for comparing raster images or map layers. */
import { createContext, useContext, useEffect, useRef } from 'react'
import { clampSwipePosition, swipePositionRange } from './view-state.ts'
import css from './GisPreview.module.css'

const keyboardStep = 5

/** Receives released drags and keyboard changes from either preview panel. */
export const SwipePositionCommitContext = createContext<((position: number) => void) | undefined>(undefined)

interface SwipeDividerProps {
  position: number
  onPositionChange?: ((position: number) => void) | undefined
  label: string
}

/**
 * Render a focusable divider with live drag updates and release or keyboard commits.
 * @param props Current percentage, change callback, and localized accessible label.
 * @returns The slider and its visual handle.
 */
export function SwipeDivider({ position, onPositionChange, label }: SwipeDividerProps) {
  const onCommit = useContext(SwipePositionCommitContext)
  const drag = useRef<{ pointerId: number; position?: number } | null>(null)
  const livePosition = useRef(position)
  useEffect(() => { livePosition.current = position }, [position])

  return (
    <div
      className={css.swipeDivider}
      data-testid="gis-swipe-divider"
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={swipePositionRange.min}
      aria-valuemax={swipePositionRange.max}
      aria-valuenow={position}
      style={{ left: `${position}%` }}
      onPointerDown={(e) => {
        e.stopPropagation()
        if (!onPositionChange || drag.current) return
        drag.current = { pointerId: e.pointerId }
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        const current = drag.current
        if (!current || current.pointerId !== e.pointerId || !onPositionChange) return
        const stage = e.currentTarget.parentElement
        if (!stage) return
        const rect = stage.getBoundingClientRect()
        if (rect.width <= 0) return
        const percent = Math.round(((e.clientX - rect.left) / rect.width) * 100)
        const next = clampSwipePosition(percent)
        current.position = next
        livePosition.current = next
        onPositionChange(next)
      }}
      onPointerUp={(e) => {
        const current = drag.current
        if (!current || current.pointerId !== e.pointerId) return
        drag.current = null
        if (current.position !== undefined) onCommit?.(current.position)
      }}
      onPointerCancel={(e) => { if (drag.current?.pointerId === e.pointerId) drag.current = null }}
      onLostPointerCapture={(e) => { if (drag.current?.pointerId === e.pointerId) drag.current = null }}
      onKeyDown={(e) => {
        if (!onPositionChange || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
        e.preventDefault()
        const next = clampSwipePosition(livePosition.current + (e.key === 'ArrowLeft' ? -keyboardStep : keyboardStep))
        if (next === livePosition.current) return
        livePosition.current = next
        if (drag.current) drag.current.position = next
        onPositionChange(next)
        onCommit?.(next)
      }}
    >
      <div className={css.swipeHandle}>↔</div>
    </div>
  )
}
