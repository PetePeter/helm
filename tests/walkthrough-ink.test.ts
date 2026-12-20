import { expect, it } from 'vitest';
import { framePoint } from '../renderer/components/dock/walkthrough/ink.js';

it.each([0.5, 1, 2])('maps offset pointer positions at scale %s', scale => {
  const bounds = { left: 40, top: 50, width: 800 * scale, height: 600 * scale };
  expect(framePoint(40 + 200 * scale, 50 + 300 * scale, bounds, 800, 600)).toEqual({ x: 200, y: 300 });
  expect(framePoint(-1, 2000, bounds, 800, 600)).toEqual({ x: 0, y: 600 });
});
