/** Pinned workers and the only admitted task, framework and model combinations. */
import { z } from 'zod'

/** Task, framework and backbone allowlist. */
export const driverRegistry = {
  linear_binary: { backend: 'cpu', trainerSha256: '86b06ee3d3488367f1834d5d402574ea547c9b9c6a89368353e0b0f35315114c' },
  yolo11: { task: 'object_detection', framework: 'ultralytics', backbone: 'yolo11n' },
  pytorch_segmentation: { task: 'semantic_segmentation', framework: 'torchvision', backbone: 'lraspp_mobilenet_v3_large' },
  pytorch_change_detection: { task: 'change_detection', framework: 'pytorch', backbone: 'siamese_unet_resnet18' },
  pytorch_pixel_regression: { task: 'continuous_regression', framework: 'pytorch', backbone: 'small_fcn_v1' },
} as const

/** Reviewed loss choices and initial settings for an 8 GiB CUDA device. */
export const pixelRegression = {
  losses: ['l1', 'mse', 'huber'],
  defaults: { tileSize: 256, batchSize: 1, gradAccumSteps: 4, amp: true, precision: 'fp16', loss: 'huber' },
  exportFormat: 'onnx',
  fitManifest: 'eval/vision-fit.json',
  fitPaths: ['eval/train-rasters.npy', 'eval/train-labels.npy', 'eval/train-mask.npy',
    'eval/val-rasters.npy', 'eval/val-labels.npy', 'eval/val-mask.npy', 'eval/val-windows.json'],
  holdoutFiles: ['split.json', 'rasters.npy', 'labels.npy', 'mask.npy', 'windows.json'],
} as const

/** Physical target unit used in preparation, training and scoring. */
export const pixelRegressionUnit = z.string().min(1).max(64)
  .regex(/^(?: |[^\p{C}\p{Z}])+$/u)
  .refine(value => value.trim() === value)
