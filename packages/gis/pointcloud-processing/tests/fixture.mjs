/** Original synthetic LAS fixture, MIT licensed with the package. */
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export function fixture() {
  const points = [[0, 0, 0, 10], [1, 2, 2, 20], [3, 4, 5, 30], [9, 8, 9, 40]]
  const data = Buffer.alloc(227 + 20 * points.length)
  data.write('LASF')
  data[24] = 1
  data[25] = 2
  data.write('GIS Harness synthetic', 26)
  data.writeUInt16LE(227, 94)
  data.writeUInt32LE(227, 96)
  data.writeUInt16LE(20, 105)
  data.writeUInt32LE(points.length, 107)
  data.writeUInt32LE(points.length, 111)
  for (let axis = 0; axis < 3; axis++) {
    data.writeDoubleLE(0.01, 131 + 8 * axis)
    data.writeDoubleLE(Math.max(...points.map(point => point[axis])), 179 + 16 * axis)
  }
  for (const [index, [x, y, z, intensity]] of points.entries()) {
    const offset = 227 + 20 * index
    data.writeInt32LE(x * 100, offset)
    data.writeInt32LE(y * 100, offset + 4)
    data.writeInt32LE(z * 100, offset + 8)
    data.writeUInt16LE(intensity, offset + 12)
    data[offset + 14] = 9
    data[offset + 15] = index + 1
  }
  return data
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeFileSync(process.argv[2], fixture(), { flag: 'wx' })
}
