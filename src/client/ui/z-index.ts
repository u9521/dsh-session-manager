/**
 * Stacking layers for plugin overlays.
 *
 * Ordering is intentional: a lightbox preview may open above a modal, and
 * toasts must remain visible above both.
 */
export const Z_INDEX = {
  MODAL: 1000,
  LIGHTBOX: 1100,
  TOAST: 1200,
} as const
