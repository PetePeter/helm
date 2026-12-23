/** The PC's CPU, RAM and local disks, the same shape for desktop and phone (docs/pc-stats.md). */

export interface PcMeter {
  /** Current value, a whole number from 0 to 100. */
  percent: number;
  /** Over 90, decided on the unrounded value: "90%" can be an alert. Never recompute it. */
  alert: boolean;
  /** 24 averages of 5 minutes, oldest first. null = nothing measured, never 0. The last one is still running. */
  history: Array<number | null>;
}

export interface PcDisk {
  /** Drive letter with colon ("C:"), or "/" outside Windows. */
  name: string;
  percent: number;
  alert: boolean;
}

export interface PcStats {
  /** null = no current value: show nothing. */
  cpu: PcMeter | null;
  ram: PcMeter | null;
  /** Sorted by name. A disk that cannot be read is absent. */
  disks: PcDisk[];
}
