import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/** Synthetic LAS 1.2 format 0 with two points in the same DSM cell. */
export function fixture() {
  const points = [
    [0.5, 0.5, 10], [0.5, 0.5, 20], [1.5, 0.5, 5],
    [4.5, 4.5, 7], [8.5, 8.5, 9],
  ]
  const data = Buffer.alloc(227 + 20 * points.length)
  data.write('LASF')
  data[24] = 1; data[25] = 2
  data.write('GIS Harness DSM fixture', 26)
  data.writeUInt16LE(227, 94)
  data.writeUInt32LE(227, 96)
  data.writeUInt16LE(20, 105)
  data.writeUInt32LE(points.length, 107)
  data.writeUInt32LE(points.length, 111)
  for (let axis = 0; axis < 3; axis++) {
    data.writeDoubleLE(0.01, 131 + 8 * axis)
    data.writeDoubleLE(0, 155 + 8 * axis)
    data.writeDoubleLE(Math.max(...points.map(point => point[axis])), 179 + 16 * axis)
  }
  for (const [index, [x, y, z]] of points.entries()) {
    const offset = 227 + 20 * index
    data.writeInt32LE(Math.round(x * 100), offset)
    data.writeInt32LE(Math.round(y * 100), offset + 4)
    data.writeInt32LE(Math.round(z * 100), offset + 8)
    data.writeUInt16LE(10 + index, offset + 12)
    data[offset + 14] = 0
    data[offset + 15] = index + 1
  }
  return data
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) writeFileSync(process.argv[2], fixture(), { flag: 'wx' })
