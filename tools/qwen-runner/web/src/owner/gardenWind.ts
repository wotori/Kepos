import type { Point3 } from '../../../tree/visualizers'

// A small deflection of a cantilever. The slope is zero at the root.
// Rotate each cross section with the trunk so lateral twigs rise and fall.
// All points in a tree, including shared junctions, use the same field.
export function windField(height: number, seed: number, seconds?: number) {
  if (seconds === undefined) return (p: Point3) => p
  const phase = seed * 2 * Math.PI
  const t = seconds
  const gust = 0.68 + 0.22 * Math.sin(0.47 * t) + 0.1 * Math.cos(0.81 * t + phase)
  const sway =
    gust * (0.035 * Math.sin(1.32 * t + 0.7 * Math.sin(phase)) + 0.014 * Math.sin(2.23 * t + phase))
  const ripple = 0.006 * Math.sin(3.41 * t + phase * 2)
  const drift = 0.011 * Math.cos(1.58 * t + phase)
  return ([x, y, z]: Point3): Point3 => {
    const h = Math.max(0, Math.min(1, y / height))
    const flex = h * h * (3 - h) * 0.5
    const slope = 1.5 * h * (2 - h)
    return [
      x + height * (sway * flex + ripple * h * h * h),
      y - (x * sway + z * drift) * slope - x * 3 * ripple * h * h,
      z + height * drift * flex,
    ]
  }
}
