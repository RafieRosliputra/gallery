import { opendir, lstat } from 'node:fs/promises';
import path from 'node:path';
import { resolveInside, sourceMountsFor, toPosixPath } from './paths.js';
import { DEFAULT_SCAN_EXCLUDE } from './excludes.js';

export const ALLOWED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.webp']);

const IGNORED_DIRECTORIES = new Set(['@eadir']);
const IGNORED_FILES = new Set(['thumbs.db']);

export interface SourceFile {
  /** POSIX path relative to SOURCE_ROOT, e.g. `Klien Demo/Cam 1/a.jpg`. */
  relativePath: string;
  absolutePath: string;
  size: number;
  mtimeMs: number;
  /** Normalized `Cam N` of the nearest matching ancestor directory, else null. */
  camera: string | null;
}

export function imageMimeType(filename: string): 'image/jpeg' | 'image/webp' | null {
  const extension = path.extname(filename).toLowerCase();
  if (extension === '.jpg' || extension === '.jpeg') return 'image/jpeg';
  if (extension === '.webp') return 'image/webp';
  return null;
}

export function isAcceptableImageName(filename: string): boolean {
  return !filename.startsWith('.') && !IGNORED_FILES.has(filename.toLowerCase()) && imageMimeType(filename) !== null;
}

export function isIgnoredDirectoryName(name: string, excluded?: ReadonlySet<string>): boolean {
  const lower = name.toLowerCase();
  return name.startsWith('.') || IGNORED_DIRECTORIES.has(lower) || (excluded?.has(lower) ?? false);
}

const CAMERA_PATTERN = /^cam\s*(\d+)$/i;

export function cameraFromDirectoryName(name: string): string | null {
  const match = CAMERA_PATTERN.exec(name.trim());
  if (!match) return null;
  return `Cam ${Number(match[1])}`;
}

export function isCameraDirectory(name: string): boolean {
  return CAMERA_PATTERN.test(name.trim());
}

export interface WalkOptions {
  /** Directory names skipped at any depth. Defaults to DEFAULT_SCAN_EXCLUDE. */
  excludeDirectories?: readonly string[];
  /** Called for unreadable directories/files; walking continues. */
  onError?: (absolutePath: string, error: unknown) => void;
}

/** A folder (relative to SOURCE_ROOT, POSIX, never '.') to walk on its own. */
export interface ScanRoot {
  path: string;
  /** false = only the files directly in `path`. */
  recursive: boolean;
}

/** True when `assetPath` lies inside one of `roots` (same recursion rule as the walk). */
export function isInScanRoots(assetPath: string, roots: readonly ScanRoot[]): boolean {
  const directory = path.posix.dirname(assetPath);
  return roots.some((root) =>
    root.recursive ? directory === root.path || assetPath.startsWith(`${root.path}/`) : directory === root.path,
  );
}

/**
 * Walk only the given folders (an album's folders). Same filters as
 * walkSourceFiles; files are yielded once even when roots overlap.
 */
export async function* walkScanRoots(
  sourceRoot: string,
  roots: readonly ScanRoot[],
  options: WalkOptions = {},
): AsyncGenerator<SourceFile> {
  const excluded = new Set(
    (options.excludeDirectories ?? DEFAULT_SCAN_EXCLUDE).map((name) => name.trim().toLowerCase()),
  );
  const yielded = new Set<string>();
  for (const root of roots) {
    let absoluteRoot: string;
    try {
      absoluteRoot = resolveInside(sourceRoot, root.path);
    } catch (error) {
      options.onError?.(root.path, error);
      continue;
    }
    let camera: string | null = null;
    for (const segment of root.path.split('/')) camera = cameraFromDirectoryName(segment) ?? camera;
    for await (const file of walkDirectory(absoluteRoot, '', camera, {
      ...options,
      excluded,
      shadowed: new Set(),
      recursive: root.recursive,
    })) {
      const relativePath = `${root.path}/${file.relativePath}`;
      if (yielded.has(relativePath)) continue;
      yielded.add(relativePath);
      yield { ...file, relativePath };
    }
  }
}

/**
 * Depth-first walk of the read-only source root. Symlinks are never followed,
 * dotfiles/`@eaDir`/`Thumbs.db` are skipped, and only .jpg/.jpeg/.webp are yielded.
 */
export async function* walkSourceFiles(root: string, options: WalkOptions = {}): AsyncGenerator<SourceFile> {
  const excluded = new Set(
    (options.excludeDirectories ?? DEFAULT_SCAN_EXCLUDE).map((name) => name.trim().toLowerCase()),
  );
  const mounts = sourceMountsFor(root);
  const shadowed = new Set(mounts.map((mount) => mount.name));
  yield* walkDirectory(root, '', null, { ...options, excluded, shadowed });
  // Each mount appears as a top-level folder named after it.
  for (const mount of mounts) {
    for await (const file of walkDirectory(mount.root, '', null, { ...options, excluded, shadowed: new Set() })) {
      yield { ...file, relativePath: `${mount.name}/${file.relativePath}` };
    }
  }
}

interface ResolvedWalkOptions extends WalkOptions {
  excluded: ReadonlySet<string>;
  /** Top-level names replaced by a source mount. */
  shadowed: ReadonlySet<string>;
  /** false = do not descend into subdirectories. Default true. */
  recursive?: boolean;
}

async function* walkDirectory(
  root: string,
  relativeDirectory: string,
  inheritedCamera: string | null,
  options: ResolvedWalkOptions,
): AsyncGenerator<SourceFile> {
  const absoluteDirectory = relativeDirectory === '' ? root : path.join(root, relativeDirectory);
  let directory;
  try {
    directory = await opendir(absoluteDirectory);
  } catch (error) {
    options.onError?.(absoluteDirectory, error);
    return;
  }

  const entries = [];
  try {
    for await (const entry of directory) entries.push(entry);
  } catch (error) {
    options.onError?.(absoluteDirectory, error);
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (options.recursive === false) continue;
      if (isIgnoredDirectoryName(entry.name, options.excluded)) continue;
      if (relativeDirectory === '' && options.shadowed.has(entry.name)) continue;
      const childRelative = relativeDirectory === '' ? entry.name : path.join(relativeDirectory, entry.name);
      const camera = cameraFromDirectoryName(entry.name) ?? inheritedCamera;
      yield* walkDirectory(root, childRelative, camera, options);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!isAcceptableImageName(entry.name)) continue;

    const childRelative = relativeDirectory === '' ? entry.name : path.join(relativeDirectory, entry.name);
    const absolutePath = path.join(root, childRelative);
    try {
      const stats = await lstat(absolutePath);
      if (!stats.isFile()) continue;
      yield {
        relativePath: toPosixPath(childRelative),
        absolutePath,
        size: stats.size,
        mtimeMs: Math.trunc(stats.mtimeMs),
        camera: inheritedCamera,
      };
    } catch (error) {
      options.onError?.(absolutePath, error);
    }
  }
}
