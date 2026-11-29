// The mascot is a set of head poses rendered from the old 3D scene: COLS x ROWS
// frames in public/assets/site/mascot-poses.webp, each W x H, with the cursor at
// evenly spaced points across the page. mascot-still.webp is the rest pose.
//
// It blinks the way the scene did, by squashing the eyes. mascot-blink.webp holds
// just the eye area of every pose, closed (first ROWS rows) and half closed (next
// ROWS rows); `at` is where that patch sits in each frame, row by row.
// mascot-blink-rest.webp is the same pair for the rest pose alone.
export const MASCOT = {
  w: 336,
  h: 288,
  cols: 11,
  rows: 5,
  restCol: 5,
  restRow: 1,
  blink: {
    w: 82,
    h: 56,
    // prettier-ignore
    at: [
      [64, 72], [70, 71], [78, 71], [86, 70], [94, 70], [103, 70], [111, 70], [120, 70], [128, 71], [134, 71], [142, 72],
      [58, 76], [65, 76], [74, 76], [83, 76], [92, 76], [102, 76], [112, 76], [122, 76], [132, 76], [140, 76], [148, 78],
      [50, 83], [60, 83], [69, 83], [80, 84], [91, 84], [103, 84], [114, 84], [126, 84], [136, 84], [146, 84], [154, 84],
      [44, 90], [54, 91], [64, 91], [77, 91], [90, 92], [103, 92], [116, 92], [128, 92], [140, 91], [151, 91], [161, 91],
      [37, 99], [48, 99], [60, 100], [74, 100], [88, 100], [103, 100], [118, 100], [132, 100], [145, 99], [157, 98], [167, 98],
    ],
  },
} as const;
