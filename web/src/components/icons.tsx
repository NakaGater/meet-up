/**
 * Icons as ready-made elements (decorative: always aria-hidden; the meaning is carried by the words next to
 * them). Emoji are avoided on purpose: they differ per OS and clash with the colour semantics.
 */
import type { JSX } from 'preact';

export const CheckIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3.5 8.5l3 3 6-7" />
  </svg>
);
export const XIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M4 4l8 8M12 4l-8 8" />
  </svg>
);
export const PlusIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M8 3v10M3 8h10" />
  </svg>
);
export const MinusIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 8h10" />
  </svg>
);
export const IssueIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M6 6a2 2 0 113 1.7c-.6.4-1 .8-1 1.6M8 12v.1" /><circle cx="8" cy="8" r="6.2" />
  </svg>
);
export const OptionIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <rect x="3" y="3" width="10" height="10" rx="2" />
  </svg>
);
export const FactIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M4 2.5h6l2.5 2.5v8.5h-8.5z M6 7h4M6 10h4" />
  </svg>
);
export const WarnIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M8 2.5l6 10.5H2z M8 6.5v3M8 11.3v.1" />
  </svg>
);
export const OpenIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="5.5" stroke-dasharray="2.2 2.2" />
  </svg>
);
export const ActionIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 8.5l3 3 7-7.5" /><rect x="1.8" y="1.8" width="12.4" height="12.4" rx="3" />
  </svg>
);
export const ParkingIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <rect x="2.5" y="2.5" width="11" height="11" rx="2.5" /><path d="M6.3 11.5v-7h2.2a2 2 0 010 4H6.3" />
  </svg>
);
export const NoteIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 3h10v6l-4 4H3z M13 9H9v4" />
  </svg>
);
export const BoltIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M9 1.5L3.5 9H8l-1 5.5L12.5 7H8z" />
  </svg>
);
export const PinIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M6 2.5h4l-.5 4 2 2.5h-7l2-2.5z M8 9v4.5" />
  </svg>
);
export const LockIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" /><path d="M5.5 7V5a2.5 2.5 0 015 0v2" />
  </svg>
);
export const LinkIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="3.5" cy="12.5" r="1.8" /><circle cx="12.5" cy="3.5" r="1.8" /><path d="M5 11l6-6" />
  </svg>
);
export const ThumbIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M5.5 7l2.5-4.5c1 0 1.8.8 1.5 2l-.4 1.7h3a1.2 1.2 0 011.2 1.5l-1 4a1.5 1.5 0 01-1.5 1.1H5.5z M2.5 7h3v5.8h-3z" />
  </svg>
);
export const QuestionIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M5.5 6a2.5 2.5 0 114 2c-.9.6-1.5 1-1.5 2M8 12.6v.1" />
  </svg>
);
export const QuoteIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 9.5c0-3 1.5-5 3.5-5.5M3 9.5h3v3H3z M9 9.5c0-3 1.5-5 3.5-5.5M9 9.5h3v3H9z" />
  </svg>
);
export const EditIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 13l.5-2.5 7-7 2 2-7 7z" />
  </svg>
);
export const TrashIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.5 8.5h6l.5-8.5" />
  </svg>
);
export const UndoIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M5.5 3L2.5 6l3 3M2.5 6h7a3.5 3.5 0 010 7h-3" />
  </svg>
);
export const RedoIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M10.5 3l3 3-3 3M13.5 6h-7a3.5 3.5 0 000 7h3" />
  </svg>
);
export const ClockIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="5.8" /><path d="M8 4.8V8l2.2 1.4" />
  </svg>
);
export const SunIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="2.8" /><path d="M8 1.5v1.8M8 12.7v1.8M1.5 8h1.8M12.7 8h1.8M3.4 3.4l1.3 1.3M11.3 11.3l1.3 1.3M3.4 12.6l1.3-1.3M11.3 4.7l1.3-1.3" />
  </svg>
);
export const MoonIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M13 9.5A5.5 5.5 0 016.5 3 5.5 5.5 0 1013 9.5z" />
  </svg>
);
export const ShareIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="4" cy="8" r="1.8" /><circle cx="12" cy="3.8" r="1.8" /><circle cx="12" cy="12.2" r="1.8" /><path d="M5.6 7.2l4.8-2.6M5.6 8.8l4.8 2.6" />
  </svg>
);
export const DotsIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="3.5" cy="8" r="1" fill="currentColor" /><circle cx="8" cy="8" r="1" fill="currentColor" /><circle cx="12.5" cy="8" r="1" fill="currentColor" />
  </svg>
);
export const InboxIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M2.5 9l2-5.5h7l2 5.5v3.5h-11z M2.5 9h3.3l.7 1.5h3l.7-1.5h3.3" />
  </svg>
);
export const TextIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 4h10M3 8h10M3 12h6" />
  </svg>
);
export const MapIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <rect x="2" y="3" width="5" height="4.5" rx="1" /><rect x="9" y="3" width="5" height="4.5" rx="1" /><rect x="5.5" y="10" width="5" height="3.5" rx="1" /><path d="M4.5 7.5v1.2h7V7.5M8 8.7V10" />
  </svg>
);
export const FocusIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <rect x="2" y="3" width="12" height="8.5" rx="1.5" /><path d="M5.5 14h5" />
  </svg>
);
export const ListIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M6 4h7.5M6 8h7.5M6 12h7.5M2.5 4h1M2.5 8h1M2.5 12h1" />
  </svg>
);
export const CopyIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M10.5 5.5V4A1.5 1.5 0 009 2.5H4A1.5 1.5 0 002.5 4v5A1.5 1.5 0 004 10.5h1.5" />
  </svg>
);
export const SparkIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M8 2l1.4 4.6L14 8l-4.6 1.4L8 14l-1.4-4.6L2 8l4.6-1.4z" />
  </svg>
);
export const LiveIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="2.2" fill="currentColor" /><path d="M4.2 4.2a5.4 5.4 0 000 7.6M11.8 4.2a5.4 5.4 0 010 7.6" />
  </svg>
);
export const ChevronIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M6 3.5L10.5 8 6 12.5" />
  </svg>
);
export const UserIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="5.5" r="2.5" /><path d="M3 13.5c.5-2.5 2.5-4 5-4s4.5 1.500 5 4" />
  </svg>
);
export const LoopIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 8a5 5 0 019-3M13 8a5 5 0 01-9 3M12.5 2v3h-3M3.5 14v-3h3" />
  </svg>
);
export const ArrowIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 8h10M9.5 4.5L13 8l-3.5 3.5" />
  </svg>
);
export const HelpIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="6.2" /><path d="M6 6.3a2 2 0 113 1.7c-.6.4-1 .8-1 1.5M8 11.8v.1" />
  </svg>
);
export const SystemIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <rect x="2" y="3" width="12" height="8" rx="1.5" /><path d="M6 13.5h4M8 11v2.5" />
  </svg>
);
export const TimelineIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M2 8h12M4.5 5.5v5M8 4v8M11.5 5.5v5" />
  </svg>
);
/** The app mark in the top bar. */
export const BrandIcon: JSX.Element = (
  <svg class="ic" viewBox="0 0 24 24" aria-hidden="true">
    <rect x="2" y="3" width="20" height="18" rx="5" fill="none" stroke="currentColor" stroke-width="2" />
    <path d="M7 9h10M7 13h6M7 17h8" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
  </svg>
);
