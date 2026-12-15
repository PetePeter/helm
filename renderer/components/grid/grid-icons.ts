/** The grid window's 12px line icons (1.5px stroke, round caps), as the approved mock-up draws them. */
export const GRID_ICONS = {
  /** Send the session back to the main window. */
  ret: 'M5 2.5H2.5v7h7V7M9.5 2.5 5.5 6.5M5.5 4v2.5H8',
  max: 'M2.5 5V2.5H5M7 2.5h2.5V5M9.5 7v2.5H7M5 9.5H2.5V7',
  restore: 'M5 2.5V5H2.5M7 9.5V7h2.5M9.5 5H7V2.5M2.5 7H5v2.5',
  hide: 'M1.5 6s1.7-3 4.5-3 4.5 3 4.5 3-1.7 3-4.5 3S1.5 6 1.5 6zM2 10 10 2',
  left: 'M7.5 2.5 4 6l3.5 3.5',
  right: 'M4.5 2.5 8 6 4.5 9.5',
  /** A game controller, on a 14x12 viewBox: the pad cursor's pill in the footer. */
  pad: 'M3.5 3h7a2.5 2.5 0 0 1 2.4 3.1l-.6 2.4a1.4 1.4 0 0 1-2.4.6L8.7 8H5.3l-1.2 1.1a1.4 1.4 0 0 1-2.4-.6l-.6-2.4A2.5 2.5 0 0 1 3.5 3zM4.2 5v2M3.2 6h2',
} as const;
