import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as YAML from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { SkillManager } from '../src/session/skill-manager.js';

let tempDir = '';

function makeManager(): SkillManager {
  tempDir = mkdtempSync(join(tmpdir(), 'helm-skills-'));
  return new SkillManager(join(tempDir, 'skills.yaml'));
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = '';
});

describe('SkillManager', () => {

  it('lists only effective typed skills for a project', () => {
    const manager = makeManager();
    manager.registerSystemSkill({
      id: 'sys-guide',
      name: 'System Guide',
      description: 'Built-in',
      body: 'System content',
      aiAmendable: false,
      allProjects: true,
      projectIds: [],
      type: 'guide',
      source: 'system',
    });
    const global = manager.create({
      name: 'Global Guide',
      type: 'guide',
      allProjects: true,
      body: 'Global user content',
    });
    const scoped = manager.create({
      name: 'Project Guide',
      type: 'guide',
      allProjects: false,
      projectIds: ['project-1'],
      body: 'Project-specific content',
    });
    const unrelated = manager.create({
      name: 'Other Project',
      type: 'other',
      allProjects: false,
      projectIds: ['project-2'],
    });

    expect(manager.listForProject('project-1').map((skill) => skill.id)).toEqual([scoped.id]);
    expect(manager.listForProject('project-2').map((skill) => skill.id)).toEqual([global.id, unrelated.id]);
    expect(manager.listForProject('project-3').map((skill) => skill.id)).toEqual([global.id]);
  });

  it('rejects MCP-style updates for protected skills', () => {
    const manager = makeManager();
    const created = manager.create({ name: 'Protected', aiAmendable: false });

    expect(() => manager.update(created.id, { body: 'Changed' }, { requireAiAmendable: true }))
      .toThrow('protected from AI amendments');
    expect(manager.get(created.id)?.body).toBe('');
  });
});

describe('typed skills (P-0278)', () => {

  it('system skills are not persisted to disk', () => {
    const manager = makeManager();
    manager.registerSystemSkill({
      id: 'sys-1',
      name: 'System Guide',
      description: 'Built-in',
      body: 'System content',
      aiAmendable: false,
      allProjects: true,
      projectIds: [],
      type: 'system-guide',
      source: 'system',
    });

    // Trigger file creation via load(), then verify no system skills were persisted
    manager.list();
    const yamlContent = readFileSync(join(tempDir, 'skills.yaml'), 'utf8');
    const parsed = YAML.parse(yamlContent) as unknown[];
    expect(parsed.length).toBe(0);
  });

  it('resolveEffective returns project-scoped user override first', () => {
    const manager = makeManager();
    manager.registerSystemSkill({
      id: 'sys-1',
      name: 'System Guide',
      description: 'Built-in',
      body: 'System content',
      aiAmendable: false,
      allProjects: true,
      projectIds: [],
      type: 'guide',
      source: 'system',
    });
    manager.create({
      name: 'Global Guide',
      type: 'guide',
      allProjects: true,
      body: 'Global user content',
    });
    const scoped = manager.create({
      name: 'Project Guide',
      type: 'guide',
      allProjects: false,
      projectIds: ['proj-1'],
      body: 'Project-specific content',
    });

    const result = manager.resolveEffective('guide', 'proj-1');
    expect(result?.id).toBe(scoped.id);
    expect(result?.body).toBe('Project-specific content');
  });

  it('rejects duplicate type/scope on create', () => {
    const manager = makeManager();
    manager.create({ name: 'First', type: 'guide', allProjects: true });

    expect(() => manager.create({ name: 'Second', type: 'guide', allProjects: true }))
      .toThrow('Duplicate skill type for scope');
  });

  it('rejects duplicate type/scope on update', () => {
    const manager = makeManager();
    const first = manager.create({ name: 'First', type: 'guide', allProjects: true });
    manager.create({ name: 'Second', type: 'other' });

    expect(() => manager.update(first.id, { type: 'other' }))
      .toThrow('Duplicate skill type for scope');
  });
});
