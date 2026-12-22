import { badgeStyles } from './Badge.tsx'
import { bannerStyles } from './Banner.tsx'
import { batchBarStyles } from './BatchBar.tsx'
import { buttonStyles } from './Button.tsx'
import { checkboxStyles } from './Checkbox.tsx'
import { confirmDialogStyles } from './ConfirmDialog.tsx'
import { emptyStateStyles } from './EmptyState.tsx'
import { filterChipStyles } from './FilterChip.tsx'
import { iconButtonStyles } from './IconButton.tsx'
import { listRowStyles } from './ListRow.tsx'
import { metricsStripStyles } from './MetricsStrip.tsx'
import { modalStyles } from './Modal.tsx'
import { progressBarStyles } from './ProgressBar.tsx'
import { searchInputStyles } from './SearchInput.tsx'
import { sectionHeaderStyles } from './SectionHeader.tsx'
import { skeletonStyles } from './Skeleton.tsx'
import { sortSelectStyles } from './SortSelect.tsx'
import { tabsStyles } from './Tabs.tsx'
import { rollbackActionStyles } from '../actions/UserMessageRollbackAction.tsx'
import { rollbackModalStyles } from '../actions/RollbackConfirmModal.tsx'

const baseLayoutStyles = `
[hidden] {
  display: none !important;
}

.dsm-page,
.dsm-page *,
.dsm-page *::before,
.dsm-page *::after,
.dsm-modal-root,
.dsm-modal-root *,
.dsm-modal-root *::before,
.dsm-modal-root *::after {
  box-sizing: border-box;
}

.dsm-num {
  font-variant-numeric: tabular-nums;
}

.dsm-mono {
  font-family: var(--ds-font-family-code);
}

.dsm-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  border: 0;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

.dsm-page {
  --dsm-page-inset: clamp(24px, 4vw, 48px);
  --dsm-page-top-inset: calc(28px + var(--dsh-frame-top-clearance, 0px));
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family, inherit);
  font-size: 14px;
  font-weight: 400;
  line-height: 20px;
}

.dsm-scroll {
  flex: 1;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  scrollbar-gutter: stable;
  padding: var(--dsm-page-top-inset) var(--dsm-page-inset) 48px;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-container {
  display: flex;
  flex-direction: column;
  gap: 24px;
  width: 100%;
  max-width: 960px;
  margin: 0 auto;
  min-width: 0;
}

.dsm-page-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px 16px;
}

.dsm-page-heading {
  flex: 1 1 320px;
  min-width: 0;
}

.dsm-page-title {
  margin: 0;
  font-size: 20px;
  font-weight: 500;
  line-height: 28px;
  color: var(--dsw-alias-label-primary);
}

.dsm-page-subtitle {
  margin: 4px 0 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-global-summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  margin-top: 8px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-summary-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.dsm-summary-item strong {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  font-variant-numeric: tabular-nums;
}

.dsm-summary-sep {
  color: var(--dsw-alias-border-l4);
  user-select: none;
}

.dsm-page-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.dsm-page-tasks {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.dsm-stack {
  display: flex;
  flex-direction: column;
  gap: 32px;
  min-width: 0;
}

.dsm-section {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}

.dsm-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}

.dsm-toolbar-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.dsm-toolbar-right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.dsm-page--embedded {
  --dsm-page-inset: 0px;
  --dsm-page-top-inset: 0px;
  height: auto;
  overflow: visible;
  background: transparent;
}

.dsm-page--embedded .dsm-scroll {
  overflow: visible;
  padding: 0;
  scrollbar-gutter: auto;
}

.dsm-page--embedded .dsm-container {
  max-width: none;
  gap: 20px;
}

.dsm-page-head--embedded {
  align-items: center;
}

.dsm-page-head--embedded .dsm-global-summary {
  margin-top: 0;
}


@media (max-width: 767px) {
  .dsm-page {
    --dsm-page-inset: 20px;
    --dsm-page-top-inset: calc(20px + var(--dsh-frame-top-clearance, 0px));
  }
}
`

const domainStyles = `
/* ---------- Shared select control (28px height, hairline border) ---------- */
.dsm-select {
  height: 28px;
  max-width: 260px;
  padding: 0 8px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}

.dsm-select:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}

.dsm-select:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

/* ---------- Upgrade job outcomes ---------- */
.dsm-outcome-counts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.dsm-outcome-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: clamp(160px, 28vh, 280px);
  margin: 8px 0 0;
  padding: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  list-style: none;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-outcome-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px 12px;
  padding: 6px 8px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
  line-height: 18px;
}

.dsm-outcome-id {
  font-family: var(--ds-font-family-code);
  color: var(--dsw-alias-label-secondary);
}

.dsm-outcome-message {
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}

.dsm-outcome-path {
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}

/* ---------- Archive cleanup & L1 cascade/blockers ---------- */
.dsm-result-domains {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.dsm-blocker-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 16px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-interactive-bg-hover-danger);
}

.dsm-blocker-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.dsm-blocker-title {
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  color: var(--dsw-alias-state-error-primary);
}

.dsm-blocker-body {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-blocker-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: clamp(120px, 22vh, 200px);
  margin: 0;
  padding: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  list-style: none;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.dsm-blocker-item {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 8px;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-blocker-session {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

.dsm-blocker-detail {
  flex: 1 1 100%;
  overflow-wrap: anywhere;
}

.dsm-delete-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.dsm-delete-section-title {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.dsm-delete-section-body {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-rewind-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.dsm-rewind-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
}

.dsm-rewind-card[data-decided='false'] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, transparent);
}

.dsm-rewind-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.dsm-rewind-title {
  flex: 1 1 140px;
  min-width: 0;
  overflow: hidden;
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsm-rewind-options {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.dsm-radio-option {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 12px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2);
  cursor: pointer;
  transition: border-color var(--ds-transition-duration-fast) var(--ds-ease-in-out),
    background-color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

@media (hover: hover) {
  .dsm-radio-option:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.dsm-radio-option[data-checked='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  background: var(--dsw-alias-bg-multi-select);
}

.dsm-radio-option input {
  margin: 4px 0 0;
  accent-color: var(--dsw-alias-button-primary-fill);
  cursor: pointer;
}

.dsm-radio-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.dsm-radio-label {
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
}

.dsm-radio-hint {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}

.dsm-inline-warning {
  padding: 6px 8px;
  border-radius: var(--dsw-radius-sm);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-warn-label) 45%, var(--dsw-alias-label-primary));
  font-size: 12px;
  line-height: 18px;
}

.dsm-schedule-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dsm-schedule-group-title {
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-schedule-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.dsm-schedule-card {
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
}

.dsm-schedule-card[data-required='true'][data-checked='false'] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, transparent);
}

.dsm-schedule-card[data-checked='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  background: var(--dsw-alias-bg-multi-select);
}

.dsm-schedule-label {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 12px;
  cursor: pointer;
}

.dsm-schedule-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.dsm-schedule-title {
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

.dsm-schedule-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

/* ---------- Attachment cleanup ---------- */
.dsm-att-grace {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-att-thumb {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  padding: 0;
  overflow: hidden;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
}

.dsm-att-thumb--sm {
  width: 32px;
  height: 32px;
  border-radius: var(--dsw-radius-sm);
}

button.dsm-att-thumb {
  cursor: pointer;
}

@media (hover: hover) {
  button.dsm-att-thumb:hover {
    border-color: var(--dsw-alias-state-business-primary);
  }
}

button.dsm-att-thumb:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.dsm-att-thumb-img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.dsm-att-row-main {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.dsm-att-protected {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 16px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, transparent);
  border-radius: var(--dsw-radius-lg);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent);
}

.dsm-att-protected-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.dsm-att-protected-summary {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: color-mix(in srgb, var(--dsw-alias-state-warn-label) 45%, var(--dsw-alias-label-primary));
}

.dsm-att-protected-note {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-att-protected-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 8px 0 0;
  border-top: 0.5px solid var(--dsw-alias-border-l3);
  list-style: none;
}

.dsm-att-protected-item {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 32px;
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-att-protected-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--dsw-alias-label-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsm-att-ack {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 12px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 26%, transparent);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-interactive-bg-hover-danger);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}

.dsm-att-unreadable-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 16px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 26%, transparent);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-interactive-bg-hover-danger);
}

.dsm-att-unreadable-title {
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-state-error-primary);
}

/* ---------- Search & index ---------- */
.dsm-search-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.dsm-search-query-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.dsm-search-query-input {
  flex: 1 1 320px;
  width: auto;
}

.dsm-search-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
}

.dsm-search-field {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-search-topn-select {
  min-width: 64px;
}

.dsm-search-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.dsm-syntax-help {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 16px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-syntax-help-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 16px;
}

.dsm-syntax-help-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.dsm-syntax-code {
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 18px;
  padding: 0 4px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
}

.dsm-syntax-error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-error-primary);
}

.dsm-syntax-error-link {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-state-business-primary);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
  text-decoration: underline;
}

.dsm-syntax-error-link:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.dsm-search-summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-search-mark {
  padding: 0 2px;
  border-radius: var(--dsw-radius-xs);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, transparent);
  color: inherit;
}

.dsm-search-hit {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.dsm-search-hit-snippet {
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.dsm-search-hit-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 12px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-search-hit-matches {
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 0;
  list-style: none;
}

.dsm-search-hit-match {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 6px 0;
}

.dsm-search-hit-match:first-child {
  padding-top: 2px;
}

.dsm-search-hit-match:last-child {
  padding-bottom: 0;
}

.dsm-search-hit-match + .dsm-search-hit-match {
  border-top: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-search-hit-match .dsm-search-hit-meta {
  gap: 2px 8px;
}

.dsm-search-hit-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.dsm-search-hit-seq {
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary);
}

.dsm-search-hit-time {
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
  text-align: right;
  white-space: nowrap;
}

.dsm-search-ws-item {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
}

.dsm-search-ws-item[data-selected='true'],
.dsm-search-ws-item.dsm-search-ws-focused {
  background: var(--dsw-alias-bg-multi-select);
}

.dsm-search-ws-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  min-width: 0;
}

.dsm-search-ws-head-main {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

.dsm-search-ws-name {
  font-size: 14px;
  font-weight: 500;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

.dsm-search-ws-path {
  min-width: 0;
  overflow: hidden;
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsm-search-ws-desc {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-search-ws-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin-left: auto;
}

.dsm-search-ws-stats {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 8px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-search-ws-error {
  padding: 6px 8px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-interactive-bg-hover-danger);
  color: var(--dsw-alias-state-error-primary);
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}

.dsm-search-ws-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
}

.dsm-search-ws-options {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
}

.dsm-search-ws-option {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}

.dsm-search-ws-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}

.dsm-search-load-more {
  align-self: flex-start;
}

/* ---------- Model search tools management ---------- */
.dsm-tools-controls {
  display: flex;
  flex-direction: column;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  overflow: hidden;
}

.dsm-tools-control {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 12px 16px;
}

.dsm-tools-control + .dsm-tools-control {
  border-top: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-tools-control-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 auto;
}

.dsm-tools-control-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
}

.dsm-tools-control-title {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}

.dsm-tools-control-desc {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-tools-control-hint {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-tools-exposure {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  overflow: hidden;
}

.dsm-tools-exposure-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: 8px 12px;
}

.dsm-tools-exposure-cell + .dsm-tools-exposure-cell {
  border-left: 0.5px solid var(--dsw-alias-border-l3);
}

.dsm-tools-exposure-label {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-tools-exposure-value {
  font-size: 14px;
  font-weight: 500;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
}

.dsm-search-ws-field {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-search-ws-field .dsm-select {
  max-width: 140px;
}

/* ---------- Header background task center ---------- */
.dsm-task-card--compact {
  gap: 8px;
  padding: 8px 12px;
}

.dsm-task-domain {
  flex: none;
  font-variant-numeric: tabular-nums;
}

.dsm-task-jump {
  flex: none;
}

.dsm-task-dismiss {
  flex: none;
  color: var(--dsw-alias-label-tertiary);
}

.dsm-task-fold {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-height: 28px;
  padding: 4px 12px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  text-align: left;
  cursor: pointer;
  transition: background-color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}

.dsm-task-fold span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.dsm-task-fold svg {
  flex: none;
}

@media (hover: hover) {
  .dsm-task-fold:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.dsm-task-fold:focus-visible {
  outline: var(--dsw-focus-ring-width) solid
    var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.dsm-task-fold-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

/* ---------- Standalone session panel tool section ---------- */
.dsm-session-tool {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.dsm-session-tool-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.dsm-session-tool-label {
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.dsm-session-tool-select {
  max-width: 180px;
}

.dsm-session-tool-summary {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

@media (max-width: 767px) {
  .dsm-rewind-options,
  .dsm-syntax-help-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .dsm-search-query-row {
    flex-direction: column;
    align-items: stretch;
  }
  .dsm-tools-exposure {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .dsm-tools-exposure-cell + .dsm-tools-exposure-cell {
    border-left: 0;
  }
  .dsm-tools-exposure-cell:nth-child(even) {
    border-left: 0.5px solid var(--dsw-alias-border-l3);
  }
  .dsm-tools-exposure-cell:nth-child(n + 3) {
    border-top: 0.5px solid var(--dsw-alias-border-l3);
  }
}

@media (prefers-reduced-motion: reduce) {
  .dsm-radio-option {
    transition: none;
  }
}
`

export const CSS = [
  baseLayoutStyles,
  tabsStyles,
  buttonStyles,
  iconButtonStyles,
  badgeStyles,
  checkboxStyles,
  filterChipStyles,
  sectionHeaderStyles,
  metricsStripStyles,
  progressBarStyles,
  searchInputStyles,
  sortSelectStyles,
  batchBarStyles,
  listRowStyles,
  bannerStyles,
  emptyStateStyles,
  skeletonStyles,
  modalStyles,
  confirmDialogStyles,
  domainStyles,
  rollbackActionStyles,
  rollbackModalStyles,
].join('\n')

export default CSS
