# PC stats

How busy the PC running Helm is: CPU, RAM and each local fixed disk. One sampler in the
main process serves all windows and phones. This page is the contract the screens build on.

## The data

`PcStats` in [`src/types/pc-stats.ts`](../src/types/pc-stats.ts), the same JSON for desktop and phone:

```json
{
  "cpu": { "percent": 23, "alert": false, "history": [null, null, 12, 18] },
  "ram": { "percent": 61, "alert": false, "history": [null, null, 60, 61] },
  "disks": [{ "name": "C:", "percent": 91, "alert": true }]
}
```

(`history` is shortened here; it always has 24 entries.)

- **`percent`** is a whole number, 0 to 100.
- **`alert`** means over 90, decided on the unrounded value. So 90 is no alert, while 90.4
  shows as "90%" and is one. Use the flag; never calculate it from `percent`. For CPU and RAM
  it follows the current value, not the average.
- **`history`** holds 24 averages of 5 minutes (whole numbers), oldest first: the last 2 hours. The last entry
  is the running 5 minutes, averaged so far. `null` is a missing slot (Helm was not running,
  the PC slept): leave it empty, never draw it as 0. In memory only, so it starts empty after
  a restart.
- **`cpu` or `ram` is `null`** when there is no current value: show nothing, never 0%. CPU
  needs two readings, so it comes about 5 seconds after the start.
- **`disks`** is sorted by name. It is empty until the first lookup is done, and a disk that
  cannot be read is left out.

## Desktop

| Preload method | Does |
|---|---|
| `pcStatsGet(): Promise<PcStats>` | The current stats |
| `onPcStatsChanged(cb): () => void` | Called with the full `PcStats` when something in it changed: about every 5 seconds at most, plus an extra one in between when a disk changed (as right after the start). Returns the unsubscribe |

Subscribe first, then read once. An update carries everything, so replace the old value.

### On the screen

On the right of the status strip in the main window: CPU and RAM with a graph and the percent,
then each disk as letter and percent.

- **Graph:** one notch per `history` entry, oldest left, fixed scale 0 to 100. A missing slot is
  empty; a real 0 is a 1 px notch.
- **Alert:** red text in a red tinted frame that beats for as long as the flag is set, with the
  rhythm and glow of the context circle of a full session (`heartbeat` in
  `renderer/styles/main.css`, shared by both). All alerts beat together.
- **Growth:** at the peak the frame is 2 px larger on each side, whatever the width of the item, so
  a small disk is as visible as a wide graph. The text stands still and nothing beside it moves.
- **Reduce motion:** the alert beats also when Windows animation effects are off (the user's
  choice); the context circle holds still then.
- **Narrow window:** the graphs give way first (the oldest notches go), then the items wrap to a
  second line. The percents and the text on the left always stay.
- **No data:** nothing is shown.

## Phone

A read-only gate method, `__pc_stats__`, without parameters. It answers with `PcStats`. Any
enabled paired phone may call it; there is no AI tool for it.

- **Is it there?** The desktop lists `__pc_stats__` in its `__mobile_tools__` answer, so the
  app's `CapabilityCache.allows("__pc_stats__")` tells. Not listed means an older desktop:
  hide the row and do not call. Do not go by the error of a call: what an older desktop
  answers depends on the phone's allow-list.
- **How often?** Once when the Sessions screen opens or the link comes up, then every
  15 seconds while the screen is visible. Nothing is pushed over the link.
- **Link lost?** Drop the values, they are no longer current.

## How it is measured

| | Source | Interval |
|---|---|---|
| CPU | difference between two `os.cpus()` readings, all cores together | 5 s |
| RAM | total minus free, of total | 5 s |
| Disks | async `statfs`, all disks side by side | 60 s |
| List of fixed disks | one hidden PowerShell call to .NET `DriveInfo` | 30 min, 5 min after a failure |

- **No process per sample.** Only the list of disks needs one, because Node does not know the
  drive type. A new disk can therefore take up to 30 minutes to appear.
- **Which disks:** those Windows calls *fixed*. Network, removable and optical drives are left
  out. Many external USB hard disks count as fixed in Windows, so they are shown.
- **A disk that fails or hangs** (5 s limit) is left out and does not hold up the others. A
  hanging one is not asked again until its old call returns, so it blocks at most one worker thread.
- **After sleep** CPU starts with a fresh first reading, and the slept slots stay `null`.
- **CPU and Task Manager:** Task Manager counts in the clock speed, Helm counts busy time. So
  they can differ: a fully busy processor that runs below its base speed is 100% here and an
  alert, while Task Manager can show about 85%.
- **Not Windows:** the only disk is `/`. On macOS, memory the system can reclaim (file cache,
  purgeable) counts as free.

Code: `src/session/pc-stats-sampler.ts`, `src/session/fixed-disks.ts`,
`src/electron/ipc/pc-stats-handlers.ts`, and `__pc_stats__` in `src/mobile/mobile-gate.ts`.
Desktop screen: `renderer/composables/usePcStats.ts`,
`renderer/components/sidebar/PcStatsMeters.vue`.
