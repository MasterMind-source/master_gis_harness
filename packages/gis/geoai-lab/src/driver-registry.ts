/** Pinned workers and the only admitted task, framework and model combinations. */
export const driverRegistry = {
  linear_binary: { backend: 'cpu', trainerSha256: '86b06ee3d3488367f1834d5d402574ea547c9b9c6a89368353e0b0f35315114c' },
  yolo11: { task: 'object_detection', framework: 'ultralytics', backbone: 'yolo11n' },
  pytorch_segmentation: { task: 'semantic_segmentation', framework: 'torchvision', backbone: 'lraspp_mobilenet_v3_large' },
  pytorch_change_detection: { task: 'change_detection', framework: 'pytorch', backbone: 'siamese_unet_resnet18' },
} as const
