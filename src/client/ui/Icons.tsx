import type { SVGProps } from 'react'

/**
 * Inline 16px stroke icons shared by the plugin UI.
 *
 * Icons are decorative by default (`aria-hidden`), inherit `currentColor`,
 * and scale via `size`/`strokeWidth`. Callers that need an accessible name
 * should render the icon inside a labelled control or pass `aria-hidden={false}`
 * plus a label.
 */
export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'children'> {
  size?: number
  strokeWidth?: number
}

function baseSvgProps(
  size: number,
  strokeWidth: number,
  viewBox: string,
  rest: Omit<IconProps, 'size' | 'strokeWidth'>,
): SVGProps<SVGSVGElement> {
  // Defaults come first so callers can override any attribute (including
  // `aria-hidden`) through `rest`.
  return {
    xmlns: 'http://www.w3.org/2000/svg',
    width: size,
    height: size,
    viewBox,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth,
    'aria-hidden': true,
    ...rest,
  }
}

export function IconRefresh({
  size = 16,
  strokeWidth = 1.3,
  ...rest
}: IconProps) {
  return (
    <svg {...baseSvgProps(size, strokeWidth, '0 0 16 16', rest)}>
      <path
        vectorEffect="non-scaling-stroke"
        d="M14.5001 8C14.5 9.28552 14.1188 10.5422 13.4045 11.611C12.6903 12.6799 11.6752 13.5129 10.4875 14.0049C9.29982 14.4968 7.99295 14.6255 6.73212 14.3747C5.4713 14.124 4.31314 13.505 3.4041 12.596C2.49514 11.687 1.87614 10.5288 1.62537 9.26798C1.37459 8.00716 1.50331 6.70028 1.99525 5.51261C2.48719 4.32494 3.32025 3.30981 4.3891 2.59557C5.45795 1.88134 6.71458 1.50008 8.0001 1.5C9.9001 1.5 11.7001 2.3 13.0001 3.6L14.5001 5.1"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M14.4999 1.5V5.1H10.8999"
        stroke="currentColor"
      />
    </svg>
  )
}

export function IconTrash({
  size = 16,
  strokeWidth = 1.3,
  ...rest
}: IconProps) {
  return (
    <svg {...baseSvgProps(size, strokeWidth, '0 0 16 16', rest)}>
      <path
        vectorEffect="non-scaling-stroke"
        d="M1.28149 3.88831H14.7187"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M5.41602 3.88833V2.47962C5.41602 2.29282 5.52492 2.11366 5.71876 1.98157C5.9126 1.84948 6.17551 1.77527 6.44964 1.77527H9.55053C9.82466 1.77527 10.0876 1.84948 10.2814 1.98157C10.4753 2.11366 10.5842 2.29282 10.5842 2.47962V3.88833"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M2.57349 3.88831L3.19366 13.2943C3.21937 13.5502 3.33952 13.7872 3.53065 13.9593C3.72178 14.1313 3.97016 14.2259 4.22729 14.2246H11.7728C12.0299 14.2259 12.2783 14.1313 12.4694 13.9593C12.6605 13.7872 12.7807 13.5502 12.8064 13.2943L13.4266 3.88831"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M6.44946 6.98926V11.1238"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M9.55054 6.98926V11.1238"
        stroke="currentColor"
      />
    </svg>
  )
}

export function IconWarningTriangle({
  size = 16,
  strokeWidth = 1.3,
  ...rest
}: IconProps) {
  return (
    <svg
      {...baseSvgProps(size, strokeWidth, '0 0 16 16', {
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        ...rest,
      })}
    >
      <path
        vectorEffect="non-scaling-stroke"
        d="M6.87 2.6a1.33 1.33 0 0 1 2.26 0l5.34 9.33A1.33 1.33 0 0 1 13.33 14H2.67a1.33 1.33 0 0 1-1.14-2.07Z"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M8 6v3m0 2.33h.01"
        stroke="currentColor"
      />
    </svg>
  )
}

export function IconWarning({
  size = 16,
  strokeWidth = 1.3,
  ...rest
}: IconProps) {
  return (
    <svg {...baseSvgProps(size, strokeWidth, '0 0 16 16', rest)}>
      <path
        vectorEffect="non-scaling-stroke"
        d="M8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5Z"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M8 4.29199V9.79199"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M8 10.708V11.708"
        stroke="currentColor"
      />
    </svg>
  )
}

export function IconInfo({ size = 16, strokeWidth = 1.3, ...rest }: IconProps) {
  return (
    <svg {...baseSvgProps(size, strokeWidth, '0 0 16 16', rest)}>
      <circle
        vectorEffect="non-scaling-stroke"
        cx="8"
        cy="8"
        r="6.5"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M8 7V11M8 4.5V5.5"
        stroke="currentColor"
      />
    </svg>
  )
}

export function IconClose({
  size = 16,
  strokeWidth = 1.3,
  ...rest
}: IconProps) {
  return (
    <svg {...baseSvgProps(size, strokeWidth, '0 0 16 16', rest)}>
      <path
        vectorEffect="non-scaling-stroke"
        d="M2.5 2.5L13.5 13.5"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M13.5 2.5L2.5 13.5"
        stroke="currentColor"
      />
    </svg>
  )
}

export function IconCheck({
  size = 16,
  strokeWidth = 1.3,
  ...rest
}: IconProps) {
  return (
    <svg {...baseSvgProps(size, strokeWidth, '0 0 16 16', rest)}>
      <path
        vectorEffect="non-scaling-stroke"
        d="M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4"
        stroke="currentColor"
      />
    </svg>
  )
}

export function IconCheckCircle({
  size = 16,
  strokeWidth = 1.3,
  ...rest
}: IconProps) {
  return (
    <svg {...baseSvgProps(size, strokeWidth, '0 0 16 16', rest)}>
      <circle
        vectorEffect="non-scaling-stroke"
        cx="8"
        cy="8"
        r="6.5"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M4.5 8L7 10.5L11.5 6"
        stroke="currentColor"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function IconChevronDown({
  size = 16,
  strokeWidth = 1.3,
  ...rest
}: IconProps) {
  return (
    <svg {...baseSvgProps(size, strokeWidth, '1 1 14 14', rest)}>
      <path
        vectorEffect="non-scaling-stroke"
        d="M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6"
        stroke="currentColor"
      />
    </svg>
  )
}

export function IconChevronUp({
  size = 16,
  strokeWidth = 1.3,
  ...rest
}: IconProps) {
  return (
    <svg {...baseSvgProps(size, strokeWidth, '1 1 14 14', rest)}>
      <path
        vectorEffect="non-scaling-stroke"
        d="M12 10L8.70711 6.70711C8.31658 6.31658 7.68342 6.31658 7.29289 6.70711L4 10"
        stroke="currentColor"
      />
    </svg>
  )
}

export function IconSearch({
  size = 16,
  strokeWidth = 1.3,
  ...rest
}: IconProps) {
  return (
    <svg {...baseSvgProps(size, strokeWidth, '0 0 16 16', rest)}>
      <path
        vectorEffect="non-scaling-stroke"
        d="M6.58727 11.8586C9.55061 11.8586 11.9529 9.45637 11.9529 6.49304C11.9529 3.5297 9.55061 1.12744 6.58727 1.12744C3.62394 1.12744 1.22168 3.5297 1.22168 6.49304C1.22168 9.45637 3.62394 11.8586 6.58727 11.8586Z"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M10.2991 10.3933L14.7783 14.8725"
        stroke="currentColor"
      />
    </svg>
  )
}

export function IconArchive({
  size = 16,
  strokeWidth = 1.3,
  ...rest
}: IconProps) {
  return (
    <svg {...baseSvgProps(size, strokeWidth, '0 0 16 16', rest)}>
      <path
        vectorEffect="non-scaling-stroke"
        d="M13.5 2.5H2.5C1.94772 2.5 1.5 2.94772 1.5 3.5V4.5C1.5 5.05228 1.94772 5.5 2.5 5.5H13.5C14.0523 5.5 14.5 5.05228 14.5 4.5V3.5C14.5 2.94772 14.0523 2.5 13.5 2.5Z"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M2.5 5.5V13.5C2.5 13.7652 2.60536 14.0196 2.79289 14.2071C2.98043 14.3946 3.23478 14.5 3.5 14.5H12.5C12.7652 14.5 13.0196 14.3946 13.2071 14.2071C13.3946 14.0196 13.5 13.7652 13.5 13.5V5.5"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M6.5 9.5H9.5"
        stroke="currentColor"
      />
    </svg>
  )
}

export function IconUnarchive({
  size = 16,
  strokeWidth = 1.3,
  ...rest
}: IconProps) {
  return (
    <svg {...baseSvgProps(size, strokeWidth, '0 0 16 16', rest)}>
      <path
        vectorEffect="non-scaling-stroke"
        d="M13.5 2.5H2.5C1.94772 2.5 1.5 2.94772 1.5 3.5V4.5C1.5 5.05228 1.94772 5.5 2.5 5.5H13.5C14.0523 5.5 14.5 5.05228 14.5 4.5V3.5C14.5 2.94772 14.0523 2.5 13.5 2.5Z"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M2.5 5.5V13.5C2.5 13.7652 2.60536 14.0196 2.79289 14.2071C2.98043 14.3946 3.23478 14.5 3.5 14.5H12.5C12.7652 14.5 13.0196 14.3946 13.2071 14.2071C13.3946 14.0196 13.5 13.7652 13.5 13.5V5.5"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M8 12.2V7.6"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M5.8 9.6L8 7.4L10.2 9.6"
        stroke="currentColor"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function IconRollback({
  size = 16,
  strokeWidth = 1.3,
  ...rest
}: IconProps) {
  return (
    <svg
      {...baseSvgProps(size, strokeWidth, '0 0 16 16', {
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        ...rest,
      })}
    >
      <path
        vectorEffect="non-scaling-stroke"
        d="M5.5 2.5L2 6L5.5 9.5"
        stroke="currentColor"
      />
      <path
        vectorEffect="non-scaling-stroke"
        d="M2 6H9.5C11.9853 6 14 8.01472 14 10.5C14 12.9853 11.9853 15 9.5 15H6"
        stroke="currentColor"
      />
    </svg>
  )
}
