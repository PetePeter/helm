// @vitest-environment jsdom
import { renderArtifact } from '../renderer/artifacts/render-artifact.js';
import { onTestFinished, expect, it, vi } from 'vitest';
import { symlinkSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactManager } from '../src/session/artifact-manager.js';
import { ArtifactAttachmentManager } from '../src/session/artifact-attachment-manager.js';
import { PlanManager } from '../src/session/plan-manager.js';
import { PlanAttachmentManager } from '../src/session/plan-attachment-manager.js';
import { getProfilePersistencePaths } from '../src/session/persistence-paths.js';
import { WalkthroughManager } from '../src/session/walkthrough-manager.js';
import { createWalkthroughStore } from '../src/session/walkthrough-persistence.js';
import { HelmWalkthroughService } from '../src/mcp/services/helm-walkthrough-service.js';
import { MCP_TOOLS } from '../src/mcp/tools/definitions.js';
import { callMcpTool, type McpToolDispatcherDeps } from '../src/mcp/tools/dispatcher.js';

// Only the Chromium codec needs Electron. Exercise real painting and filesystem persistence.
vi.mock('electron', () => ({
  nativeImage: {
    createFromBuffer: () => ({ getSize: () => ({ width: 100, height: 80 }), toBitmap: () => Buffer.alloc(100 * 80 * 4) }),
    createFromBitmap: (bitmap: Buffer) => ({ toPNG: () => bitmap }),
  },
}));

it('appends, selects and exports owner-only pixel evidence, including ended history', async () => {
  const { manager, call, dir } = setup();
  const framePath = 'build/icon.png';
  await call('alice', 'start', start);
  const { stepId } = await call('alice', 'step', step) as { stepId: string };
  const id = manager.getActive()!.id;
  for (const tool of ['frame_add', 'annotations_get']) {
    await expect(call('bob', tool, { stepId, framePath, sessionId: 'alice' })).rejects.toThrow(/owner/);
  }
  const add = async (label: string) =>
    (await call('alice', 'frame_add', { stepId, framePath, label }) as { frameId: string }).frameId;
  const first = await add('Before');
  const second = await add('After');
  expect(manager.getActive()!.steps[0].frameAttachmentId).toBe(first);
  manager.selectFrame(id, stepId, second);
  manager.freeze(id, stepId, second);
  const stroke = { tool: 'box' as const, points: [{ x: 70, y: 20 }, { x: 10, y: 60 }] };
  manager.ink(id, stepId, second, stroke, '#ff0000');
  await manager.interject(id, stepId, 'comment', 'Here', async () => {});
  manager.selectFrame(id, stepId, first);
  expect(() => manager.ink(id, stepId, second, stroke, '#ff0000')).toThrow();
  await call('alice', 'end');
  expect(() => manager.selectFrame(id, stepId, second)).toThrow(/ended/);
  expect(manager.get(id)?.steps[0].frameAttachmentId).toBe(first);
  await expect(add('Late')).rejects.toThrow(/active|ended/);
  const restored = new WalkthroughManager(createWalkthroughStore(dir));
  expect(restored.get(id)?.steps[0].frames).toEqual([{ frameId: first, label: 'Before' }, { frameId: second, label: 'After' }]);
  const result = await call('alice', 'annotations_get', { stepId }) as { frames: { pngPath: string }[] };
  expect(result).toMatchObject({ comment: 'Here', frames: [
    { frameId: first, strokes: [] },
    { frameId: second, strokes: [stroke], rects: [{ x: 10, y: 20, width: 60, height: 40 }] },
  ] });
  const path = result.frames[1].pngPath;
  expect(path).toBe(join(dir, 'walkthrough-frames', second + '.ink.png'));
  const offset = (40 * 100 + 10) * 4;
  expect(readFileSync(path).readUInt32LE(offset)).toBe(0xffff0000);
  expect(readFileSync(result.frames[0].pngPath).readUInt32LE(offset)).toBe(0);
  manager.delete(id);
  expect(existsSync(path)).toBe(false);
});

const start = { title: 'Review', source: 'live', targetDir: 'project' };
const step = { label: 'Open', path: 'Home', intent: 'See the dashboard' };

it('publishes a title and bounded description without legacy fields', async () => {
  const { call, manager, dir } = setup();
  await call('alice', 'start', start);
  const description = 'a'.repeat(2000);
  await call('alice', 'step', { label: 'Cart', description });
  await expect(call('alice', 'step', { label: 'Cart', description: description + 'x' })).rejects.toThrow(/description/);
  expect(new WalkthroughManager(createWalkthroughStore(dir)).getActive()?.steps)
    .toMatchObject([{ label: 'Cart', description }]);
  expect(manager.getActive()?.steps).toHaveLength(1);
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'walkthrough-mcp-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const manager = new WalkthroughManager(createWalkthroughStore(dir));
  const planManager = new PlanManager(undefined, getProfilePersistencePaths(dir));
  const runtime = {
    planManager, planAttachmentManager: new PlanAttachmentManager(planManager, dir, dir),
    artifacts: new ArtifactManager(), attachments: new ArtifactAttachmentManager(dir),
  };
  onTestFinished(() => runtime.attachments.flushNow());
  const deps = { service: { walkthrough: new HelmWalkthroughService(manager, () => runtime) } } as McpToolDispatcherDeps;
  const call = (sessionId: string | undefined, tool: string, args: Record<string, unknown> = {}) =>
    callMcpTool(deps, 'walkthrough_' + tool, args, { sessionId });
  return { manager, call, dir, ...runtime };
}


it('persists live and targeted captions and protects an outstanding decision', async () => {
  const { call, dir, manager } = setup();
  await call('alice', 'start', start);
  await expect(call('alice', 'narrate', { text: 'Early' })).rejects.toThrow(/step/);
  const { stepId } = await call('alice', 'step', step) as { stepId: string };
  await call('alice', 'step', step);
  manager.setViewedStep(manager.getActive()!.id, stepId);
  await call('alice', 'narrate', { text: 'Live' });
  await call('alice', 'narrate', { text: 'First', stepId });
  await call('alice', 'narrate', { text: 'Second', stepId });
  await expect(call('alice', 'narrate', { text: 'Oops', stepId: 'missing' })).rejects.toThrow(/step/);
  const question = { question: 'Proceed?', options: ['Yes', 'No'] };
  for (const options of [[], [' '], ['Yes', ' Yes '], [1]]) {
    await expect(call('alice', 'ask', { ...question, options })).rejects.toThrow(/options/);
  }
  await call('alice', 'ask', question);
  await expect(call('alice', 'ask', question)).rejects.toThrow(/pending/);
  const restored = new WalkthroughManager(createWalkthroughStore(dir));
  expect(restored.getActive()).toMatchObject({
    steps: [{ captions: ['First', 'Second'] }, { captions: ['Live'] }], pendingQuestion: question,
  });
  expect(restored.end(restored.getActive()!.id).pendingQuestion).toBeUndefined();
});

it('routes input to a waiting owner or push exactly once and releases waits at end', async () => {
  const { call, manager } = setup();
  await call('alice', 'start', start);
  const { stepId } = await call('alice', 'step', step) as { stepId: string };
  const id = manager.getActive()!.id;
  const pushed: string[] = [];
  const send = async (text: string) => { pushed.push(text); };
  const wait = (timeoutMs = 120000) => call('alice', 'wait_input', { timeoutMs });
  for (const invalid of [-1, 120001, 1.5, '5', null]) {
    await expect(call('alice', 'wait_input', { timeoutMs: invalid })).rejects.toThrow(/timeoutMs/);
  }
  const pending = wait();
  await expect(wait()).rejects.toThrow(/pending/);
  await manager.interject(id, stepId, 'comment', 'one', send);
  await expect(pending).resolves.toMatchObject({ kind: 'comment', text: 'one', stepId });
  await manager.interject(id, stepId, 'comment', 'two', send);
  expect(pushed).toEqual(['two']);
  await expect(wait(5)).resolves.toEqual({ timeout: true });
  const extra = wait();
  await manager.interject(id, stepId, 'case', 'try again', send, 'wait');
  await expect(extra).resolves.toMatchObject({ kind: 'case', mode: 'wait', caseStepId: expect.any(String) });
  expect(manager.getActive()?.status).toBe('paused');
  expect(pushed).toEqual(['two']);
  const last = wait();
  await call('alice', 'end');
  await expect(last).rejects.toThrow(/ended/);
});

it('reads queued answers in order once across reloads', async () => {
  const { call, manager, dir } = setup();
  await call('alice', 'start', start);
  const id = manager.getActive()!.id;
  for (const choice of ['Yes', 'No']) {
    const { questionId } = await call('alice', 'ask', { question: 'Proceed?', options: ['Yes', 'No'] }) as { questionId: string };
    manager.answer(id, questionId, choice);
  }
  for (const text of ['Yes', 'No']) {
    const restored = new WalkthroughManager(createWalkthroughStore(dir));
    await expect(restored.waitInput(id, 5)).resolves.toMatchObject({ kind: 'answer', text });
  }
  await expect(new WalkthroughManager(createWalkthroughStore(dir)).waitInput(id, 5)).resolves.toEqual({ timeout: true });
});

it('names the owner and walkthrough on every overlapping start, including paused', async () => {
  const { manager, call } = setup();
  const { walkthroughId } = await call('alice', 'start', start) as { walkthroughId: string };
  for (const status of ['running', 'paused'] as const) {
    manager.setStatus(walkthroughId, status);
    for (const caller of ['alice', 'bob']) {
      await expect(call(caller, 'start', start)).rejects.toThrow(new RegExp('alice.*' + walkthroughId));
    }
  }
});

it('restricts mutations to the caller and supports reading ended history', async () => {
  const { call } = setup();
  await expect(call(undefined, 'start', start)).rejects.toThrow(/session/);
  const { walkthroughId } = await call('alice', 'start', start) as { walkthroughId: string };
  const { stepId } = await call('alice', 'step', step) as { stepId: string };
  const update = { stepId, outcome: 'pass', note: 'Visible' };
  for (const [tool, args] of [['step', step], ['step_update', update], ['narrate', { text: 'Caption' }],
    ['ask', { question: 'Proceed?', options: ['Yes', 'No'] }], ['wait_input', { timeoutMs: 1 }], ['end', {}]] as const) {
    await expect(call('bob', tool, { ...args, sessionId: 'alice' })).rejects.toThrow(/owner/);
    await expect(call(undefined, tool, args)).rejects.toThrow(/session/);
  }
  await expect(call('alice', 'step_update', { stepId, outcome: 'oops' })).rejects.toThrow(/outcome/);
  await call('alice', 'step_update', update);
  await expect(call('alice', 'get')).resolves.toMatchObject({ steps: [{ id: stepId, outcome: 'pass', note: 'Visible' }] });
  await call('alice', 'end');
  await expect(call('alice', 'step', step)).rejects.toThrow(/active/);
  await call('bob', 'start', start);
  await expect(call('alice', 'get', { walkthroughId })).resolves.toMatchObject({ status: 'ended' });
});

it('stores frame snapshots on add and update and preserves the last frame on note changes', async () => {
  const { manager, call, dir } = setup();
  const framePath = join(dir, 'shot.png');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  writeFileSync(framePath, png);
  await call('alice', 'start', start);
  const content = { format: 'md', body: '  **Stage 1**  \n- check' };
  const { stepId } = await call('alice', 'step', { ...step, framePath, content }) as { stepId: string };
  const first = manager.getActive()!.steps[0].frameAttachmentId;
  expect(first).toBeTruthy();
  await expect(call('alice', 'get')).resolves.toMatchObject({ steps: [{ content, frameAttachmentId: first }] });
  const id = manager.getActive()!.id;
  const originalPath = manager.getFrame(id, first!)!.path;
  const shared = manager.addStep(id, { ...step, frameAttachmentId: first });
  await call('alice', 'step_update', { stepId: shared.id, outcome: 'pass', framePath });
  expect(manager.getFrame(id, first!)?.path).toBe(originalPath);
  expect(existsSync(originalPath)).toBe(true);
  await call('alice', 'step_update', { stepId, outcome: 'pass', framePath });
  expect(manager.getFrame(id, first!)).toBeUndefined();
  expect(existsSync(originalPath)).toBe(false);
  rmSync(framePath);
  await call('alice', 'step_update', { stepId, outcome: 'pass', note: 'done' });
  const record = manager.getActive()!;
  const second = record.steps[0].frameAttachmentId!;
  const restored = new WalkthroughManager(createWalkthroughStore(dir));
  expect(restored.get(id)?.steps[0]).toMatchObject({ content, frameAttachmentId: second });
  expect(second).not.toEqual(first);
  expect(readFileSync(manager.getFrame(record.id, second)!.path)).toEqual(png);
  await expect(call('bob', 'step', { ...step, framePath })).rejects.toThrow(/owner/);
  await expect(call('alice', 'step', { ...step, framePath })).rejects.toThrow();
  expect(manager.getActive()!.steps).toHaveLength(2);
});

it('reports the view and restricts follow_user to a paused owner', async () => {
  const { call, manager } = setup();
  await call('alice', 'start', start);
  const { id } = manager.getActive()!;
  const first = manager.addStep(id, step);
  manager.addStep(id, step);
  manager.setViewedStep(id, first.id);
  await expect(call('alice', 'get')).resolves.toMatchObject({ userViewedStepId: first.id });
  const follow = (caller: string, value: unknown) => call(caller, 'follow_user', { follow: value });
  await expect(follow('alice', true)).rejects.toThrow(/paused/);
  manager.setStatus(id, 'paused');
  await expect(call('alice', 'get')).resolves.toMatchObject({ status: 'paused', userViewedStepId: first.id });
  await expect(follow('bob', true)).rejects.toThrow(/owner/);
  await expect(follow('alice', 'true')).rejects.toThrow(/boolean/);
  await follow('alice', true);
  expect(manager.getActive()?.liveStepId).toBe(first.id);
});

it('advertises structured content for both step tools', () => {
  for (const name of ['walkthrough_step', 'walkthrough_step_update']) {
    expect(MCP_TOOLS.find(tool => tool.name === name)?.inputSchema).toMatchObject({
      properties: { contentPath: { type: 'string' }, content: {
        type: 'object', required: ['format', 'body'],
        properties: { format: { enum: ['md', 'html'] }, body: { type: 'string' } },
      } },
    });
  }
});

it('validates content before adding or updating and replaces it on update', async () => {
  const { call } = setup();
  await call('alice', 'start', start);
  const { stepId } = await call('alice', 'step', step) as { stepId: string };
  const update = { stepId, outcome: 'pass' };
  for (const content of [null, [], 'text', { format: 'txt', body: '' }, { format: 'md', body: 1 }]) {
    await expect(call('alice', 'step', { ...step, content })).rejects.toThrow(/content/);
    await expect(call('alice', 'step_update', { ...update, content })).rejects.toThrow(/content/);
  }
  for (const content of [{ format: 'html', body: '<b>Hello</b>' }, { format: 'md', body: '**Hello**' }]) {
    await call('alice', 'step_update', { ...update, content });
    await expect(call('alice', 'get')).resolves.toMatchObject({ steps: [{ id: stepId, content }] });
  }
});

it('rejects an empty contentPath alongside inline content on add and update', async () => {
  const { call, manager } = setup();
  await call('alice', 'start', start);
  const content = { format: 'md' as const, body: 'inline' };
  const both = { contentPath: '', content };
  await expect(call('alice', 'step', { ...step, ...both })).rejects.toThrow(/contentPath/);
  const { stepId } = await call('alice', 'step', step) as { stepId: string };
  await expect(call('alice', 'step_update', { stepId, outcome: 'pass', ...both })).rejects.toThrow(/contentPath/);
  const service = new HelmWalkthroughService(manager);
  await expect(service.step('alice', { ...step, content }, undefined, '')).rejects.toThrow(/contentPath/);
  await expect(service.update('alice', stepId, { content }, undefined, '')).rejects.toThrow(/contentPath/);
  expect(manager.getActive()!.steps[0].content).toBeUndefined();
});

it('snapshots design source files on add and update within the target directory', async () => {
  const { call, dir, manager } = setup();
  await call('alice', 'start', { ...start, targetDir: dir, source: 'design' });
  const contentPath = join(dir, 'plan.md');
  writeFileSync(contentPath, '# Plan');
  const { stepId } = await call('alice', 'step', { ...step, contentPath }) as { stepId: string };
  writeFileSync(contentPath, Buffer.alloc(1024 * 1024 + 1));
  const update = { stepId, outcome: 'pass', contentPath };
  await expect(call('alice', 'step_update', update)).rejects.toThrow(/size|MiB/);
  await expect(call('alice', 'step', { ...step, contentPath, content: { format: 'md', body: 'x' } })).rejects.toThrow(/both|either/i);
  const other = setup().dir;
  const outside = join(other, 'outside.md');
  symlinkSync(other, join(dir, 'link'), 'junction');
  await expect(call('alice', 'step', { ...step, contentPath: 'mock.png' })).rejects.toThrow(/contentPath/);
  writeFileSync(outside, 'private');
  await expect(call('alice', 'step_update', { ...update, contentPath: 'link/outside.md' })).rejects.toThrow(/targetDir/);
  await expect(call('alice', 'step', { ...step, contentPath: outside })).rejects.toThrow(/targetDir/);
  expect(manager.getActive()!.steps[0].content).toEqual({ format: 'md', body: '# Plan' });
  const html = join(dir, 'mock.html');
  writeFileSync(html, '<b>Mock</b>');
  await call('alice', 'step_update', { ...update, contentPath: html });
  rmSync(html);
  const restored = new WalkthroughManager(createWalkthroughStore(dir));
  expect(restored.get(manager.getActive()!.id)?.steps[0].content).toEqual({ format: 'html', body: '<b>Mock</b>' });
});

it('suggests a mode and marks a case ready separately from its outcome', async () => {
  const { manager, call } = setup();
  const { walkthroughId } = await call('alice', 'start', start) as { walkthroughId: string };
  const { stepId } = await call('alice', 'step', step) as { stepId: string };
  await call('alice', 'step_update', { stepId, suggestedMode: 'queue' });
  await manager.interject(walkthroughId, stepId, 'case', 'More', async () => {}, 'wait');
  const child = manager.getActive()!.steps[1].id;
  await call('alice', 'step_update', { stepId: child, seeding: false });
  expect(manager.getActive()?.status).toBe('paused');
  await call('alice', 'step_update', { stepId: child, outcome: 'pass' });
  expect(manager.getActive()?.status).toBe('running');
});

it('requires an owner re-demo of fixed steps before end', async () => {
  const { manager, call } = setup();
  await call('alice', 'start', start);
  const { stepId } = await call('alice', 'step', step) as { stepId: string };
  const issue = await call('alice', 'issue_file', { stepId, title: 'Missing', detail: 'Rows' }) as { planId: string };
  manager.updateIssue(issue.planId, () => 'fixed');
  await expect(call('bob', 'recap')).rejects.toThrow(/owner/);
  expect(await call('alice', 'recap')).toMatchObject([{ id: stepId }]);
  await expect(call('alice', 'end')).rejects.toThrow(/recap/);
  await call('alice', 'step', { ...step, recapOf: stepId, framePath: 'build/icon.png' });
  expect(manager.getActive()?.steps.at(-1)?.recapOf).toBe(stepId);
  expect(await call('alice', 'recap')).toEqual([]);
  await expect(call('alice', 'step', { ...step, recapOf: stepId })).rejects.toThrow(/recap/);
  await call('alice', 'end');
});

it('files agent bugs and exports an owned, ended review with durable images', async () => {
  const { manager, call, dir, artifacts, attachments, planManager, planAttachmentManager } = setup();
  await call('alice', 'start', start);
  const { stepId } = await call('alice', 'step', step) as { stepId: string };
  const input = { stepId, title: 'Empty list', detail: 'Rows missing', sessionId: 'alice' };
  await expect(call('bob', 'issue_file', input)).rejects.toThrow(/owner/);
  const issue = await call('alice', 'issue_file', input) as { planId: string };
  expect(issue).toMatchObject({ author: 'agent', stepId });
  expect(planManager.getItem(issue.planId)).toMatchObject({ type: 'bug', description: expect.stringContaining('no frame') });
  expect(planAttachmentManager.list(issue.planId)).toEqual([]);
  const next = await call('alice', 'step', { ...step, label: 'Next', description: 'Check total', framePath: 'build/icon.png' }) as { stepId: string };
  const { frameId } = await call('alice', 'frame_add', { ...next, label: 'After', framePath: 'build/icon.png' }) as { frameId: string };
  await expect(call('alice', 'issue_file', { ...input, frameId })).rejects.toThrow(/belong/);
  await call('alice', 'narrate', { text: '<script>alert(1)</script>' });
  const id = manager.getActive()!.id;
  manager.freeze(id, next.stepId, manager.getActive()!.steps[1].frameAttachmentId!);
  const framed = await call('alice', 'issue_file', { ...input, stepId: next.stepId, frameId }) as { planId: string };
  expect(planManager.getItem(framed.planId)?.description).toContain('Check total');
  expect(planAttachmentManager.list(framed.planId)).toHaveLength(1);
  expect(manager.getActive()?.frozen).toBe(true);
  await manager.interject(id, next.stepId, 'verdict', 'pass', async () => {});
  await call('alice', 'step_update', { stepId, outcome: 'pass', note: 'Rows restored' });
  await call('alice', 'end');
  expect(new WalkthroughManager(createWalkthroughStore(dir)).get(id)?.issues?.[1].author).toBe('agent');
  await expect(call('bob', 'export', { format: 'markdown', sessionId: 'alice' })).rejects.toThrow(/owner/);
  await expect(call('alice', 'export', { format: 'html' })).rejects.toThrow(/markdown/);
  const { artifactId } = await call('alice', 'export', { format: 'markdown' }) as { artifactId: string };
  manager.delete(id);
  const report = artifacts.get(artifactId)!;
  expect(report).toMatchObject({ sessionId: 'alice', kind: 'markdown' });
  const body = report.versions[0].content;
  for (const part of ['Open', 'Next', 'Home', 'See the dashboard', 'fail', 'After', 'Rows missing', 'Recap',
    'agent', 'alert(1)', planManager.getItem(framed.planId)!.humanId!, planManager.getItem(issue.planId)!.status]) {
    expect(body).toContain(part);
  }
  expect(body).toContain(' · ');
  expect(body).toContain('Check total');
  expect(body).not.toMatch(/Path: |Intent: /);
  expect(body).toContain('Open — Rows restored');
  expect(body).toContain('Outcome: pass (reviewer override, agent: fail)');
  expect(body).toContain('Next —');
  expect(body).toContain(' · agent · ');
  const rendered = renderArtifact('markdown', body);
  expect(rendered).not.toContain('<script>');
  expect(rendered.match(/<img src="helm-img:/g)).toHaveLength(2);
  expect(attachments.list(artifactId)).toHaveLength(2);
  for (const image of attachments.list(artifactId)) {
    expect(body).toContain(image.id);
    expect(attachments.readBytes(artifactId, image.id).length).toBeGreaterThan(0);
  }
});
