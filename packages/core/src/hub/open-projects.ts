import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isTagColor, type TagColor } from '@ide/protocol';
import { isRecord, parseJson } from '../json';

export interface OpenProjects {
  roots: string[];
  activeRoot: string | null;
  // Kept for closed projects too, so reopening a folder brings its colour back.
  colors: Record<string, TagColor>;
}

const PRIVATE_FILE_MODE = 0o600;
const none = (): OpenProjects => ({ roots: [], activeRoot: null, colors: {} });

export const openProjectsFile = (home: string): string => join(home, 'open-projects.json');

export function parseOpenProjects(text: string): OpenProjects {
  const value = parseJson(text);
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.roots)) return none();
  const roots = [...new Set(value.roots.filter((root): root is string => typeof root === 'string' && isAbsolute(root)))];
  const activeRoot = typeof value.activeRoot === 'string' && roots.includes(value.activeRoot) ? value.activeRoot : null;
  const colors = isRecord(value.colors)
    ? Object.fromEntries(Object.entries(value.colors).filter((entry): entry is [string, TagColor] => isAbsolute(entry[0]) && isTagColor(entry[1])))
    : {};
  return { roots, activeRoot, colors };
}

export function serializeOpenProjects({ roots, activeRoot, colors }: OpenProjects): string {
  return `${JSON.stringify({ version: 1, roots, activeRoot, colors }, null, 2)}\n`;
}

export function readOpenProjects(home: string): OpenProjects {
  try {
    return parseOpenProjects(readFileSync(openProjectsFile(home), 'utf8'));
  } catch {
    return none();
  }
}

export function writeOpenProjects(home: string, text: string): void {
  const file = openProjectsFile(home);
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text, { mode: PRIVATE_FILE_MODE });
  renameSync(temp, file);
}
