/**
 * Which git repository a factory works in. A project may hold several folders, and a folder
 * may hold repositories one level down; the factory picks one when it is created and keeps it
 * (its worktrees and branches live there). Absent `repoPath` = the project's own folder.
 */
import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { normalizeProjectPath } from './project-identity.js';
import type { Factory } from '../types/factory.js';
import type { ProjectRecord } from '../types/project.js';

/** A Helm worktree has a .git too, but it is a member's checkout, never a factory's repository. */
const isRepo = (dir: string): boolean => !/\.helm-worktrees$/i.test(basename(dirname(dir))) && existsSync(join(dir, '.git'));

/** The project's folders and their direct subfolders that are git repositories, in folder order, de-duplicated. */
export function projectRepos(project: Pick<ProjectRecord, 'canonicalPath' | 'alternatePaths'>): string[] {
  const found = new Map<string, string>();
  const add = (dir: string) => {
    const key = normalizeProjectPath(dir);
    if (!found.has(key) && isRepo(dir)) found.set(key, dir);
  };
  for (const folder of [project.canonicalPath, ...(project.alternatePaths ?? [])]) {
    add(folder);
    let entries: string[] = [];
    try {
      entries = readdirSync(folder, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && !/\.helm-worktrees$/i.test(entry.name))
        .map(entry => entry.name);
    } catch { /* a missing or unreadable folder offers nothing */ }
    for (const name of entries) add(join(folder, name));
  }
  return [...found.values()];
}

/** The repository the factory's git work happens in. */
export function factoryRepoDir(factory: Pick<Factory, 'repoPath'>, project: Pick<ProjectRecord, 'canonicalPath'>): string {
  return factory.repoPath ?? project.canonicalPath;
}

interface RepoProjectStore {
  getById(projectId: string): ProjectRecord | undefined;
  findByPath(dirPath: string): ProjectRecord | undefined;
  addDirectory(projectId: string, dirPath: string): void;
  save(): void;
}

/**
 * A picked repository must be one `projectRepos` offers. One in a subfolder becomes a project
 * folder, so members spawned there resolve to this project. Returns the path to store.
 */
export function adoptFactoryRepo(store: RepoProjectStore, projectId: string, repoPath: string): string {
  const project = store.getById(projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  const wanted = normalizeProjectPath(repoPath);
  const repo = projectRepos(project).find(dir => normalizeProjectPath(dir) === wanted);
  if (!repo) throw new Error(`${repoPath} is not a git repository in project "${project.name}" (its folders or their direct subfolders)`);
  const owner = store.findByPath(repo);
  if (owner && owner.id !== projectId) throw new Error(`${repoPath} belongs to project "${owner.name}"`);
  if (!owner) {
    store.addDirectory(projectId, repo);
    store.save();
  }
  return normalizeProjectPath(repo);
}
