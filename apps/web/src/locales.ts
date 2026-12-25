/** Training monitor controls, statuses and chart labels. */
import type { Metric } from './training-data.ts'

export const en = {
  title: 'Training monitor', open: 'Open experiment', choose: 'Select files', epoch: 'Epoch', loss: 'Loss',
  empty: 'Select an experiment folder or open metrics.jsonl with optional sample.png and sample.json.',
  error: 'Cannot refresh. Check the files and read permission.', sample: 'Validation sample',
  truth: 'Labels', predicted: 'Predictions', live: 'Live', file: 'Snapshot', waiting: 'Waiting for the first epoch',
  precision: 'Precision', recall: 'Recall', pixelAccuracy: 'Pixel accuracy', foreground: 'Foreground fraction',
  falseAlarm: 'False alarm rate', unchanged: 'No-change fraction', boxLoss: 'Box loss', clsLoss: 'Classification loss',
  dflLoss: 'Distribution focal loss', valLoss: 'Validation loss', valRmse: 'Validation RMSE', valUbrmse: 'Validation ubRMSE',
  run: 'Session run', automatic: 'Automatically select a run', active: 'Active', completed: 'Completed', step: 'Step',
  local: 'Local files', settings: 'Display settings', metricsMiB: 'Metrics capacity (MiB)',
  pointLimit: 'Chart points', pollSeconds: 'Refresh interval (s)',
  sessionError: 'Cannot refresh session metrics. Open an experiment to view local files.',
}
export type Copy = typeof en
export const zh: Copy = {
  title: '训练监控', open: '打开实验目录', choose: '选择文件', epoch: '轮次', loss: '损失',
  empty: '选择实验目录，或打开 metrics.jsonl。可同时选择 sample.png 和 sample.json。',
  error: '刷新失败，请检查文件和读取权限。', sample: '验证集抽样',
  truth: '标注', predicted: '预测', live: '实时', file: '快照', waiting: '等待首轮数据',
  precision: '精确率', recall: '召回率', pixelAccuracy: '像元准确率', foreground: '前景占比',
  falseAlarm: '误报率', unchanged: '未变化占比', boxLoss: '边界框损失', clsLoss: '分类损失',
  dflLoss: '分布焦点损失', valLoss: '验证损失', valRmse: '验证 RMSE', valUbrmse: '验证 ubRMSE',
  run: '会话训练任务', automatic: '自动选择任务', active: '运行中', completed: '已完成', step: '步数',
  local: '本地文件', settings: '显示设置', metricsMiB: '指标容量（MiB）', pointLimit: '图表点数', pollSeconds: '刷新间隔（秒）',
  sessionError: '无法刷新会话指标，可打开实验查看本地文件',
}

/** @param t - Training panel dictionary.
 * @returns Localized chart titles, including standard metric abbreviations.
 */
export function metricLabels(t: Copy): Record<Metric, string> {
  return { loss: t.loss, mAP: 'mAP', mAP50: 'mAP50', mAP50_95: 'mAP50–95',
    box_loss: t.boxLoss, cls_loss: t.clsLoss, dfl_loss: t.dflLoss, precision: t.precision, recall: t.recall,
    miou: 'mIoU', dice: 'Dice', f1: 'F1', iou: 'IoU', pixel_accuracy: t.pixelAccuracy, foreground_fraction: t.foreground,
    false_alarm_rate: t.falseAlarm, no_change_fraction: t.unchanged, r2: 'R²', val_loss: t.valLoss, val_rmse: t.valRmse,
    val_ubrmse: t.valUbrmse, rmse: 'RMSE', mae: 'MAE', l1: 'L1', mse: 'MSE', huber: 'Huber' }
}
