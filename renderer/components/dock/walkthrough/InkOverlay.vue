<script setup lang="ts">
import { computed, ref, watchPostEffect } from 'vue';
import { MAX_INK_POINTS, MAX_INK_STROKES } from '../../../../src/types/walkthrough.js';
import type { InkStroke, Walkthrough, WalkthroughStep } from '../../../../src/types/walkthrough.js';
import { walkthroughClient } from '../../../ipc/clients.js';
import { framePoint } from './ink.js';

const props = defineProps<{ record: Walkthrough; step: WalkthroughStep; image?: string; drawing?: boolean }>();
const emit = defineEmits<{ error: []; captured: [message: string]; done: []; cancel: []; clear: [] }>();
const canvas = ref<HTMLCanvasElement>();
const size = ref<{ width: number; height: number }>();
const tool = defineModel<InkStroke['tool']>('tool', { default: 'pen' });
const error = ref('');
const active = computed(() => !!props.drawing && props.record.status !== 'ended');
const ownInk = computed(() => !!annotation.value?.strokes.some(stroke => !stroke.author));
const annotation = computed(() => props.record.annotations?.find(a =>
  a.stepId === props.step.id && a.frameAttachmentId === props.step.frameAttachmentId));
const { sessionId, id } = props.record;
const stepId = props.step.id;
const frameId = props.step.frameAttachmentId;
const capturing = ref(false);
let capture: Promise<{ frameId: string; width: number; height: number } | null>;
let previewReady = !!frameId;
let draft: InkStroke | undefined;
let pointer: number | undefined;
let frozen: Promise<boolean>;
let pausing = false;

function loaded(event: Event) {
  const img = event.target as HTMLImageElement;
  size.value = { width: img.naturalWidth, height: img.naturalHeight };
}

function color() {
  return annotation.value?.color ?? getComputedStyle(canvas.value!).getPropertyValue('--walkthrough-ink').trim();
}

function paint() {
  const el = canvas.value;
  if (!previewReady) return;
  const ctx = el?.getContext('2d');
  if (!ctx || !el) return;
  ctx.clearRect(0, 0, el.width, el.height);
  ctx.lineWidth = Math.max(2, el.width / 220);
  ctx.lineCap = ctx.lineJoin = 'round';
  ctx.strokeStyle = color();
  const draw = (stroke: InkStroke) => {
    const [start, end] = stroke.points;
    if (stroke.tool === 'box') {
      if (end) ctx.strokeRect(start.x, start.y, end.x - start.x, end.y - start.y);
      return;
    }
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    for (const point of stroke.points) ctx.lineTo(point.x, point.y);
    ctx.stroke();
  };
  annotation.value?.strokes.forEach(draw);
  if (draft) draw(draft);
}
watchPostEffect(paint);

function point(event: PointerEvent) {
  const el = canvas.value!;
  return framePoint(event.clientX, event.clientY, el.getBoundingClientRect(), el.width, el.height);
}
function failed(reason: unknown) {
  console.error('Walkthrough ink failed', reason);
  error.value = 'Could not save drawing. Try again.';
  return false;
}
function start(event: PointerEvent) {
  if (!active.value || event.button !== 0 || draft || capturing.value) return;
  if ((annotation.value?.strokes.length ?? 0) >= MAX_INK_STROKES) {
    error.value = 'Drawing limit reached. Undo a stroke to continue.';
    return;
  }
  error.value = '';
  if (props.record.status === 'running' && !pausing) {
    pausing = true;
    void walkthroughClient.walkthroughInterject(sessionId, id, stepId, 'pause', '').catch(() => {
      error.value = 'Could not notify the presenter to pause. Check the pause control.';
    }).finally(() => { pausing = false; });
  }
  pointer = event.pointerId;
  canvas.value!.setPointerCapture(pointer);
  if (!frameId) {
    // Keep the surface transparent until main has captured the untouched iframe.
    const el = canvas.value!;
    const { x, y, width, height } = el.getBoundingClientRect();
    el.width = Math.round(width);
    el.height = Math.round(height);
    previewReady = false;
    capturing.value = true;
    capture = walkthroughClient.walkthroughCapture(sessionId, id, stepId, { x, y, width, height })
      .then(snap => {
        previewReady = true;
        paint();
        return snap;
      })
      .catch(reason => { failed(reason); return null; });
  } else {
    frozen = walkthroughClient.walkthroughFreeze(sessionId, id, stepId, frameId).then(() => true, failed);
  }
  draft = { tool: tool.value, points: [point(event)] };
  paint();
}
function move(event: PointerEvent) {
  if (!draft || pointer !== event.pointerId) return;
  if (draft.tool === 'box') draft.points[1] = point(event);
  else if (draft.points.length < MAX_INK_POINTS) draft.points.push(point(event));
  else draft.points[MAX_INK_POINTS - 1] = point(event);
  paint();
}
async function finish(event: PointerEvent) {
  if (!draft || pointer !== event.pointerId) return;
  move(event);
  const stroke = draft;
  const ink = color();
  draft = undefined;
  if (!frameId) {
    const { width, height } = canvas.value!;
    const snap = await capture;
    capturing.value = false;
    if (!snap) return;
    stroke.points = stroke.points.map(p => ({ x: p.x / width * snap.width, y: p.y / height * snap.height }));
    capturing.value = true;
    try {
      await walkthroughClient.walkthroughInk(sessionId, id, stepId, snap.frameId, stroke, ink);
    } catch (reason) {
      failed(reason);
    } finally {
      capturing.value = false;
      emit('captured', error.value);
    }
  } else if (await frozen) {
    await walkthroughClient.walkthroughInk(sessionId, id, stepId, frameId, stroke, ink).catch(failed);
  }
  paint();
}
async function cancel(event: PointerEvent) {
  if (!draft || event.pointerId !== pointer) return;
  draft = undefined;
  if (!frameId) {
    if (await capture) emit('captured', '');
    capturing.value = false;
  }
  paint();
}
async function undo() {
  if (!frameId) return;
  error.value = '';
  if (await walkthroughClient.walkthroughFreeze(sessionId, id, stepId, frameId).then(() => true, failed)) {
    await walkthroughClient.walkthroughInk(sessionId, id, stepId, frameId, 'undo').catch(failed);
  }
}
</script>

<template>
  <div class="drawing" :class="{ capture: !image, readonly: !active }">
    <div v-if="active" class="tools">
      <button aria-label="Pen" :aria-pressed="tool === 'pen'" @click="tool = 'pen'">Pen</button>
      <button aria-label="Box" :aria-pressed="tool === 'box'" @click="tool = 'box'">Box</button>
      <button :disabled="!ownInk" @click="undo">Undo</button>
      <button :disabled="!ownInk" @click="emit('clear')">Clear</button>
      <button :disabled="!image" title="Finish and describe the issue" @click="emit('done')">Done</button>
      <button :disabled="capturing" title="Discard your marks" @click="emit('cancel')">Cancel</button>
      <strong v-if="record.frozen && image">FROZEN · annotating</strong>
      <span v-if="error" role="alert">{{ error }}</span>
    </div>
    <div class="viewport">
      <img v-if="image" :src="image" :alt="step.label" @load="loaded" @error="$emit('error')">
      <canvas v-if="size || !image" ref="canvas" :width="size?.width" :height="size?.height"
              :style="size && { width: 'min(100cqw, ' + (100 * size.width / size.height) + 'cqh)' }"
              aria-label="Draw on frame" @pointerdown="start" @pointermove="move" @pointerup="finish"
              @pointercancel="cancel" @lostpointercapture="cancel" />
    </div>
  </div>
</template>

<style scoped>
.drawing { width: 100%; height: 100%; display: grid; grid-template-rows: auto minmax(0, 1fr); }
.tools { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 6px; padding-bottom: 6px; }
button { font: inherit; color: var(--text-primary); background: var(--bg-secondary); border: 1px solid var(--border); border-radius: 6px; padding: 4px 10px; }
button:disabled { opacity: .5; }
button[aria-pressed=true] { border-color: var(--walkthrough-ink); }
strong { color: var(--accent); }
.viewport { container-type: size; position: relative; display: grid; place-items: center; min-width: 0; }
img { position: absolute; width: 100%; height: 100%; object-fit: contain; }
canvas { position: absolute; max-width: 100%; max-height: 100%; touch-action: none; cursor: crosshair; }
.readonly { grid-template-rows: minmax(0, 1fr); }
.readonly canvas { pointer-events: none; touch-action: auto; }
.capture { position: absolute; inset: 0; display: block; }
.capture .tools { position: absolute; bottom: 100%; width: 100%; }
.capture .viewport, .capture canvas { width: 100%; height: 100%; }
</style>
