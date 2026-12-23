/** Main's view on whether its pushes reach the main window (docs/push-heartbeat.md). */
export interface PushStatus {
  late: boolean;
  /** Number of late periods so far: shows one that began and ended between two questions. */
  period: number;
}
