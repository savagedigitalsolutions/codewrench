/**
 * Auto-Pilot's mark: a steering wheel with a three-spoke hub, drawn to sit beside lucide icons
 * (24-unit grid, 2px round strokes, currentColor). Our own drawing, not any carmaker's artwork.
 */
export function AutoPilotIcon({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable="false"
      data-wb-autopilot-icon=""
    >
      <circle cx="12" cy="12" r="9.5" />
      <circle cx="12" cy="13" r="2.25" />
      <path d="M2.75 10.5c3-1 6-1.5 9.25-1.5s6.25.5 9.25 1.5" />
      <path d="M12 15.25v6" />
    </svg>
  );
}
