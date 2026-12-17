import {
  AmbientLight, Box3, Color, DirectionalLight, LoadingManager, Mesh, MeshStandardMaterial, PerspectiveCamera,
  Raycaster, Scene, Sphere, Vector2, Vector3, WebGLRenderer, WebGLRenderTarget, BoxGeometry,
} from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'

import { alignModel, pickPosition } from './frame.mjs'

const element = id => document.getElementById(id)
const viewport = element('viewport')
const status = element('viewer-status')
const exportButton = element('export')
const buttons = ['rotate', 'zoom-in', 'zoom-out', 'reset'].map(element)
let latestPick

function showState(state, text) {
  viewport.dataset.state = state
  status.textContent = text
  for (const button of buttons) button.disabled = state !== 'ready'
  exportButton.disabled = state !== 'ready' || !latestPick
}

function downloadPick() {
  if (!latestPick || viewport.dataset.state !== 'ready') return
  const url = URL.createObjectURL(new Blob([JSON.stringify(latestPick, null, 2) + '\n'], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = 'pick-event.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
exportButton.addEventListener('click', downloadPick)

async function embeddedModel(data) {
  const bytes = Uint8Array.from(atob(data.modelBase64), char => char.charCodeAt(0))
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const observed = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('')
  if (observed !== data.sha256) throw new Error('MODEL_INTEGRITY_FAILED')
  const manager = new LoadingManager()
  manager.setURLModifier(() => { throw new Error('EXTERNAL_RESOURCE_DENIED') })
  return (await new GLTFLoader(manager).parseAsync(bytes.buffer, '')).scene
}

function verifyRenderer(renderer) {
  // Fail closed when a context exists but cannot actually draw a visible primitive.
  const target = new WebGLRenderTarget(8, 8)
  const scene = new Scene()
  const camera = new PerspectiveCamera(45, 1, .1, 10)
  camera.position.set(0, 0, 3)
  const geometry = new BoxGeometry(1, 1, 1)
  const material = new MeshStandardMaterial({ color: 0xffffff })
  scene.add(new Mesh(geometry, material), new AmbientLight(0xffffff, 3))
  const pixel = new Uint8Array(4)
  try {
    renderer.setRenderTarget(target)
    renderer.render(scene, camera)
    renderer.readRenderTargetPixels(target, 4, 4, 1, 1, pixel)
    if (Math.max(pixel[0], pixel[1], pixel[2]) < 30) throw new Error('WEBGL2_DRAW_FAILED')
  } finally {
    renderer.setRenderTarget(null)
    target.dispose()
    geometry.dispose()
    material.dispose()
  }
}

function configureViewer(renderer, data, model) {
  const scene = new Scene()
  scene.background = new Color(0x111c27)
  alignModel(model, data.frame.modelUpAxis)
  scene.add(model, new AmbientLight(0xffffff, 2.3))
  const key = new DirectionalLight(0xffffff, 2.6)
  key.position.set(3, 5, 8)
  scene.add(key)
  model.updateWorldMatrix(true, true)
  const sphere = new Box3().setFromObject(model, true).getBoundingSphere(new Sphere())
  if (sphere.isEmpty() || !(sphere.radius > 0) || !Number.isFinite(sphere.radius)) throw new Error('MODEL_BOUNDS_INVALID')

  const camera = new PerspectiveCamera(44, 1, sphere.radius * .001, sphere.radius * 100)
  const lookOffset = new Vector3(1.4, 1.1, 2.4)
  camera.position.copy(sphere.center).addScaledVector(lookOffset.normalize(), 3.6 * sphere.radius)
  const controls = new OrbitControls(camera, renderer.domElement)
  controls.target.copy(sphere.center)
  controls.enablePan = false
  controls.minDistance = 1.15 * sphere.radius
  controls.maxDistance = 18 * sphere.radius
  controls.update()
  controls.saveState()
  renderer.domElement.setAttribute('aria-label', 'Interactive WebGL2 model')
  renderer.domElement.tabIndex = 0
  viewport.append(renderer.domElement)

  const render = () => {
    if (viewport.dataset.state !== 'context-lost') renderer.render(scene, camera)
  }
  const resize = () => {
    const width = Math.max(1, viewport.clientWidth)
    const height = Math.max(1, viewport.clientHeight)
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setSize(width, height, false)
    camera.aspect = width / height
    camera.updateProjectionMatrix()
    render()
  }
  new ResizeObserver(resize).observe(viewport)
  controls.addEventListener('change', render)
  const move = (scale, angle = 0) => {
    const offset = camera.position.clone().sub(controls.target)
    offset.applyAxisAngle(new Vector3(0, 1, 0), angle).multiplyScalar(scale)
    camera.position.copy(controls.target).add(offset)
    controls.update()
    render()
  }
  element('rotate').addEventListener('click', () => move(1, Math.PI / 6))
  element('zoom-in').addEventListener('click', () => move(.8))
  element('zoom-out').addEventListener('click', () => move(1.25))
  element('reset').addEventListener('click', () => { controls.reset(); render() })
  renderer.domElement.addEventListener('webglcontextlost', event => {
    event.preventDefault()
    showState('context-lost', 'WebGL2 context was lost. Reload the file to reopen the model.')
  })

  const raycaster = new Raycaster()
  let startPoint
  renderer.domElement.addEventListener('pointerdown', event => {
    startPoint = event.button === 0 ? [event.clientX, event.clientY] : undefined
  })
  renderer.domElement.addEventListener('pointerup', event => {
    const start = startPoint
    startPoint = undefined
    if (viewport.dataset.state !== 'ready' || !start || event.button !== 0
        || Math.hypot(event.clientX - start[0], event.clientY - start[1]) > 4) return
    const rect = renderer.domElement.getBoundingClientRect()
    const pointer = new Vector2(2 * (event.clientX - rect.left) / rect.width - 1,
      1 - 2 * (event.clientY - rect.top) / rect.height)
    raycaster.setFromCamera(pointer, camera)
    const hit = raycaster.intersectObject(model, true)[0]
    if (!hit) {
      latestPick = undefined
      element('selection').textContent = 'No model surface at this point.'
      element('coordinates').hidden = true
      exportButton.disabled = true
      return
    }
    latestPick = {
      schema_id: 'gis-harness/3d-web-pick@1.0',
      eventId: crypto.randomUUID(),
      capturedAt: new Date().toISOString(),
      callId: data.callId,
      sessionId: data.sessionId,
      inputSha256: data.sha256,
      objectId: data.objectId,
      frameId: data.frame.id,
      positionM: pickPosition(hit.point, data.frame.originM),
    }
    element('selection').textContent = data.objectId
    element('coordinates').hidden = false
    for (const [index, axis] of ['x', 'y', 'z'].entries()) {
      element('coordinate-' + axis).textContent = latestPick.positionM[index].toFixed(3) + ' m'
    }
    exportButton.disabled = false
  })
  resize()
}

async function main() {
  const data = JSON.parse(element('viewer-data').textContent)
  element('frame').textContent = data.frame.id + ' · Local metre coordinates'
  element('model-id').textContent = data.objectId
  element('model-counts').textContent = data.counts.triangles + ' triangles'
  element('attribution').textContent = data.attribution + ' · ' + data.terms
  let model
  try {
    model = await embeddedModel(data)
  } catch {
    showState('input-error', 'The embedded model could not be verified or loaded.')
    return
  }
  let renderer
  try {
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('webgl2', { antialias: true, alpha: false })
    if (!context) throw new Error('WEBGL2_UNAVAILABLE')
    renderer = new WebGLRenderer({ canvas, context })
    verifyRenderer(renderer)
    configureViewer(renderer, data, model)
    showState('ready', 'Model ready.')
  } catch {
    renderer?.dispose()
    showState('capability-error', 'This browser could not render the model with WebGL2.')
  }
}

main().catch(() => showState('input-error', 'The viewer package could not be opened.'))
