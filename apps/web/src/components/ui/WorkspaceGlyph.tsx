import type { ComponentProps } from "react";

const marks = {
  // Adapted from the OpenCode icon catalog and desktop jump control (MIT).
  folder: (
    <>
      <path
        d="M1.5 13.5V2.5H5.5L8.5 5.5H14.5V13.5H1.5Z"
        strokeLinecap="round"
        strokeLinejoin="round"
        stroke="currentColor"
      />
    </>
  ),
  copy: (
    <>
      <path
        d="M9.5 3.5V1.5H1.5V10.5H4.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        stroke="currentColor"
      />
      <path
        d="M6.5 14.5V5.5H14.5V14.5H6.5Z"
        strokeLinecap="round"
        strokeLinejoin="round"
        stroke="currentColor"
      />
    </>
  ),
  terminal: (
    <>
      <path
        d="M4.5 11.5L7.5 8.5L4.5 5.5M11.5 11.5H8.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        stroke="currentColor"
      />
      <path
        d="M1.5 14.25V1.75C1.5 1.61193 1.61193 1.5 1.75 1.5H14.25C14.3881 1.5 14.5 1.61193 14.5 1.75V14.25C14.5 14.3881 14.3881 14.5 14.25 14.5H1.75C1.61193 14.5 1.5 14.3881 1.5 14.25Z"
        strokeLinecap="round"
        stroke="currentColor"
      />
    </>
  ),
  right: (
    <>
      <g transform="matrix(-1 0 0 1 20 0)">
        <path
          d="M2.91675 2.91699L2.91675 2.41699L2.41675 2.41699L2.41675 2.91699L2.91675 2.91699ZM17.0834 2.91699L17.5834 2.91699L17.5834 2.41699L17.0834 2.41699L17.0834 2.91699ZM17.0834 17.0837L17.0834 17.5837L17.5834 17.5837L17.5834 17.0837L17.0834 17.0837ZM2.91675 17.0837L2.41675 17.0837L2.41675 17.5837L2.91675 17.5837L2.91675 17.0837ZM7.41674 17.0837L7.41674 17.5837L8.41674 17.5837L8.41674 17.0837L7.91674 17.0837L7.41674 17.0837ZM8.41674 2.91699L8.41674 2.41699L7.41674 2.41699L7.41674 2.91699L7.91674 2.91699L8.41674 2.91699ZM2.91675 2.91699L2.91675 3.41699L17.0834 3.41699L17.0834 2.91699L17.0834 2.41699L2.91675 2.41699L2.91675 2.91699ZM17.0834 2.91699L16.5834 2.91699L16.5834 17.0837L17.0834 17.0837L17.5834 17.0837L17.5834 2.91699L17.0834 2.91699ZM17.0834 17.0837L17.0834 16.5837L2.91675 16.5837L2.91675 17.0837L2.91675 17.5837L17.0834 17.5837L17.0834 17.0837ZM2.91675 17.0837L3.41675 17.0837L3.41675 2.91699L2.91675 2.91699L2.41675 2.91699L2.41675 17.0837L2.91675 17.0837ZM7.91674 17.0837L8.41674 17.0837L8.41674 2.91699L7.91674 2.91699L7.41674 2.91699L7.41674 17.0837L7.91674 17.0837Z"
          fill="currentColor"
        />
      </g>
    </>
  ),
  lower: (
    <>
      <path
        d="M2.91699 17.0832L2.41699 17.0832L2.41699 17.5832L2.91699 17.5832L2.91699 17.0832ZM2.91699 2.91653L2.91699 2.41653L2.41699 2.41653L2.41699 2.91653L2.91699 2.91653ZM17.0837 2.91653L17.5837 2.91653L17.5837 2.41653L17.0837 2.41653L17.0837 2.91653ZM17.0837 17.0832L17.5837 17.0832L17.5837 17.5832L17.0837 17.5832L17.0837 17.0832ZM17.0837 12.5827L17.5837 12.5827L17.5837 11.5827L17.0837 11.5827L17.0837 12.0827L17.0837 12.5827ZM2.91699 11.5827L2.41699 11.5827L2.41699 12.5827L2.91699 12.5827L2.91699 12.0827L2.91699 11.5827ZM2.91699 17.0832L3.41699 17.0832L3.41699 2.91653L2.91699 2.91653L2.41699 2.91653L2.41699 17.0832L2.91699 17.0832ZM2.91699 2.91653L2.91699 3.41653L17.0837 3.41653L17.0837 2.91653L17.0837 2.41653L2.91699 2.41653L2.91699 2.91653ZM17.0837 2.91653L16.5837 2.91653L16.5837 17.0832L17.0837 17.0832L17.5837 17.0832L17.5837 2.91653L17.0837 2.91653ZM17.0837 17.0832L17.0837 16.5832L2.91699 16.5832L2.91699 17.0832L2.91699 17.5832L17.0837 17.5832L17.0837 17.0832ZM17.0837 12.0827L17.0837 11.5827L2.91699 11.5827L2.91699 12.0827L2.91699 12.5827L17.0837 12.5827L17.0837 12.0827Z"
        fill="currentColor"
      />
    </>
  ),
  back: (
    <>
      <g transform="rotate(270 8 8)">
        <path
          d="M4.5 9.5L8 6.5L11.5 9.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          stroke="currentColor"
        />
      </g>
    </>
  ),
  next: (
    <>
      <g transform="rotate(90 8 8)">
        <path
          d="M4.5 9.5L8 6.5L11.5 9.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          stroke="currentColor"
        />
      </g>
    </>
  ),
  check: (
    <>
      <path
        d="M4.5 7.5L7 11.5L11.5 4.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        stroke="currentColor"
      />
    </>
  ),
  pin: (
    <>
      <path
        d="M9.5 2.5L13.5 6.5M10.5 3.5L7.5 6.5H5.5L9.5 10.5V8.5L12.5 5.5M7.5 8.5L2.5 13.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        stroke="currentColor"
      />
    </>
  ),
  sidebar: (
    <>
      <path
        d="M7.86667 2H5.2H2V18H5.2H7.86667M7.86667 2H18V18H7.86667M7.86667 2V18"
        stroke="currentColor"
      />
    </>
  ),
  collapse: (
    <>
      <path d="M2 2V18H5.2H7.86667V2H5.2H2Z" fill="currentColor" fillOpacity="0.1" />
      <path
        d="M7.86667 2H5.2H2V18H5.2H7.86667M7.86667 2H18V18H7.86667M7.86667 2V18"
        stroke="currentColor"
      />
    </>
  ),
  compose: (
    <>
      <path
        d="M12 2H2V18H18V8M6 11.3818V14H8.61818L18 4.61818L15.3818 2L6 11.3818Z"
        stroke="currentColor"
      />
    </>
  ),
  search: (
    <>
      <path
        d="M11.5 7C11.5 9.48528 9.48528 11.5 7 11.5C4.51472 11.5 2.5 9.48528 2.5 7C2.5 4.51472 4.51472 2.5 7 2.5C9.48528 2.5 11.5 4.51472 11.5 7Z"
        stroke="currentColor"
      />
      <path d="M13.5 13.5L10.5 10.5" strokeLinecap="round" stroke="currentColor" />
    </>
  ),
  settings: (
    <>
      <path
        d="M1.5 11V5L8 1L14.5 5V11L8 15L1.5 11Z"
        strokeLinecap="round"
        strokeLinejoin="round"
        stroke="currentColor"
      />
      <path
        d="M10.5 8C10.5 9.38071 9.38071 10.5 8 10.5C6.61929 10.5 5.5 9.38071 5.5 8C5.5 6.61929 6.61929 5.5 8 5.5C9.38071 5.5 10.5 6.61929 10.5 8Z"
        stroke="currentColor"
      />
    </>
  ),
  add: (
    <>
      <path
        d="M8 2.5V8M8 8V13.5M8 8H2.5M8 8H13.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        stroke="currentColor"
      />
    </>
  ),
  down: (
    <>
      <g transform="rotate(180 8 8)">
        <path
          d="M4.5 9.5L8 6.5L11.5 9.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          stroke="currentColor"
        />
      </g>
    </>
  ),
  more: (
    <>
      <path
        d="M5 8C5 8.55228 4.55228 9 4 9C3.44772 9 3 8.55228 3 8C3 7.44772 3.44772 7 4 7C4.55228 7 5 7.44772 5 8Z"
        fill="currentColor"
      />
      <path
        d="M9 8C9 8.55228 8.55228 9 8 9C7.44772 9 7 8.55228 7 8C7 7.44772 7.44772 7 8 7C8.55228 7 9 7.44772 9 8Z"
        fill="currentColor"
      />
      <path
        d="M13 8C13 8.55228 12.5523 9 12 9C11.4477 9 11 8.55228 11 8C11 7.44772 11.4477 7 12 7C12.5523 7 13 7.44772 13 8Z"
        fill="currentColor"
      />
    </>
  ),
  send: (
    <>
      <path
        d="M8 12.5V3.5M11.5 7L8 3.5L4.5 7"
        strokeLinecap="round"
        strokeLinejoin="round"
        stroke="currentColor"
      />
    </>
  ),
  stop: (
    <>
      <path d="M13 3H3V13H13V3Z" fill="currentColor" />
    </>
  ),
  jump: (
    <>
      <path
        d="M12.3333 8.66665L8 13L3.66667 8.66665M8 12.6667V2.83332"
        stroke="currentColor"
        strokeLinecap="square"
      />
    </>
  ),
  activity: <path d="m2 6 8-4 8 4-8 4-8-4Zm0 4 8 4 8-4M2 14l8 4 8-4" />,
  failed: (
    <>
      <circle cx="10" cy="10" r="7.5" />
      <path d="M10 6v4.3m0 3.3v.1" />
    </>
  ),
  voice: (
    <>
      <rect x="7" y="2" width="6" height="10.5" rx="3" />
      <path d="M4 9.7a6 6 0 0 0 12 0M10 16v2" />
    </>
  ),
};

export function WorkspaceGlyph({
  mark,
  ...props
}: ComponentProps<"svg"> & { mark: keyof typeof marks }) {
  const legacy = mark === "voice" || mark === "activity" || mark === "failed";
  const large =
    mark === "right" ||
    mark === "lower" ||
    legacy ||
    mark === "sidebar" ||
    mark === "collapse" ||
    mark === "compose";
  return (
    <svg
      aria-hidden="true"
      viewBox={large ? "0 0 20 20" : "0 0 16 16"}
      width="16"
      height="16"
      fill="none"
      stroke={legacy ? "currentColor" : "none"}
      strokeWidth={legacy ? 1.55 : 1}
      opacity={mark === "down" ? 0.68 : undefined}
      strokeLinecap={legacy ? "round" : "butt"}
      strokeLinejoin={legacy ? "round" : "miter"}
      {...props}
    >
      {marks[mark]}
    </svg>
  );
}
