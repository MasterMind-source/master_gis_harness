/** Swipe control for comparing raster images or map layers. */
import { useRef, type Dispatch, type SetStateAction } from 'react'
import css from './GisPreview.module.css'

const minPosition = 5
const maxPosition = 95
const keyboardStep = 5

interface SwipeDividerProps {
  position: number
  onPositionChange?: Dispatch<SetStateAction<number>> | undefined
  label: string
}

/**
 * Render a focusable divider that measures drags against its parent stage.
 * @param props Current percentage, change callback, and localized accessible label.
 * @returns The slider and its visual handle.
 */
export function SwipeDivider({ position, onPositionChange, label }: SwipeDividerProps) {
  const dragging = useRef(false)

  return (
    <div
      className={css.swipeDivider}
      data-testid="gis-swipe-divider"
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={minPosition}
      aria-valuemax={maxPosition}
      aria-valuenow={position}
      style={{ left: `${position}%` }}
      onPointerDown={(e) => {
        e.stopPropagation()
        dragging.current = true
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        if (!dragging.current || !onPositionChange) return
        const stage = e.currentTarget.parentElement
        if (!stage) return
        const rect = stage.getBoundingClientRect()
        if (rect.width <= 0) return
        const percent = Math.round(((e.clientX - rect.left) / rect.width) * 100)
        onPositionChange(Math.max(minPosition, Math.min(maxPosition, percent)))
      }}
      onPointerUp={() => { dragging.current = false }}
      onPointerCancel={() => { dragging.current = false }}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') onPositionChange?.(previous => Math.max(minPosition, previous - keyboardStep))
        if (e.key === 'ArrowRight') onPositionChange?.(previous => Math.min(maxPosition, previous + keyboardStep))
      }}
    >
      <div className={css.swipeHandle}>↔</div>
    </div>
  )
}
