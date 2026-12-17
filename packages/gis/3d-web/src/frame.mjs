// Three.js renders in Y-up. Rotate the scene root, preserving all GLB node transforms.
export function alignModel(model, upAxis) {
  if (upAxis === 'Z') model.rotateX(-Math.PI / 2) // (east, north, height) -> (east, height, -north)
  else if (upAxis !== 'Y') throw new Error('INVALID_MODEL_AXIS')
}

// Raycaster hits are in render world space. Export in the approved Z-up metre frame.
export function pickPosition({ x, y, z }, [east, north, height]) {
  return [east + x, north - z, height + y]
}
