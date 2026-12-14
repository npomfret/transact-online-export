// The export folder: one subfolder per report, files written atomically, and a manifest of
// finished runs so reports for closed periods aren't downloaded again. The manifest names the
// account the folder belongs to, and a lock file keeps two exports out of the same folder.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MANIFEST = '.transact-export.json';
const LOCK = '.transact-export.lock';

type ManifestRun = { readonly files: readonly string[]; readonly completedAt: string };
type Manifest = {
  readonly version: 1;
  readonly investor: string;
  readonly runs: Readonly<Record<string, ManifestRun>>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function parseManifest(text: string, path: string): Manifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not JSON`, { cause: error });
  }
  if (!isRecord(parsed) || parsed.version !== 1) throw new Error(`${path} is not a version 1 export manifest`);
  if (typeof parsed.investor !== 'string' || parsed.investor === '') throw new Error(`${path} names no investor`);
  if (!isRecord(parsed.runs)) throw new Error(`${path} has no runs object`);
  const runs: Record<string, ManifestRun> = {};
  for (const [id, run] of Object.entries(parsed.runs)) {
    if (
      !isRecord(run) ||
      !Array.isArray(run.files) ||
      !run.files.every((f: unknown) => typeof f === 'string' && f !== '') ||
      typeof run.completedAt !== 'string'
    ) {
      throw new Error(`${path} has a malformed entry for ${id}`);
    }
    runs[id] = { files: run.files, completedAt: run.completedAt };
  }
  return { version: 1, investor: parsed.investor, runs };
}

function writeAtomically(path: string, data: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const partial = `${path}.partial`;
  writeFileSync(partial, data);
  renameSync(partial, path);
}

export class ExportFolder {
  private manifest: Manifest | undefined;

  private constructor(
    private readonly root: string,
    private readonly now: () => Date,
  ) {}

  /**
   * Locks the folder for this run and reads its manifest. Fails if another export holds the lock;
   * after a crash the lock is left behind and must be deleted by hand once no export is running.
   */
  static open(root: string, now: () => Date): ExportFolder {
    if (!existsSync(root)) throw new Error(`Output folder does not exist: ${root}`);
    const lockPath = join(root, LOCK);
    let fd: number;
    try {
      fd = openSync(lockPath, 'wx');
    } catch (error) {
      throw new Error(`${lockPath} exists: another export is running, or one crashed (then delete the file)`, {
        cause: error,
      });
    }
    try {
      writeFileSync(fd, `${JSON.stringify({ pid: process.pid, startedAt: now().toISOString() })}\n`);
    } finally {
      closeSync(fd);
    }
    const folder = new ExportFolder(root, now);
    try {
      const manifestPath = join(root, MANIFEST);
      folder.manifest = existsSync(manifestPath)
        ? parseManifest(readFileSync(manifestPath, 'utf8'), manifestPath)
        : undefined;
    } catch (error) {
      folder.close();
      throw error;
    }
    return folder;
  }

  close(): void {
    rmSync(join(this.root, LOCK), { force: true });
  }

  /** Refuses a folder that already holds another account's reports. Writes nothing. */
  checkOwner(investor: string): void {
    if (this.manifest !== undefined && this.manifest.investor !== investor) {
      throw new Error(
        `${this.root} holds reports for "${this.manifest.investor}", not "${investor}". Nothing was exported.`,
      );
    }
  }

  /** Binds the folder to an account, after the same check as checkOwner. */
  claimFor(investor: string): void {
    this.checkOwner(investor);
    if (this.manifest === undefined) this.save({ version: 1, investor, runs: {} });
  }

  /** Whether a run finished before and every file it wrote is still there. A folder without a manifest has none. */
  isComplete(runId: string): boolean {
    const run = this.manifest?.runs[runId];
    return run !== undefined && run.files.every((file) => existsSync(join(this.root, file)));
  }

  /** Writes one file, returning its path relative to the folder. */
  writeFile(relativePath: string, bytes: Buffer): string {
    this.claimed();
    writeAtomically(join(this.root, relativePath), bytes);
    return relativePath;
  }

  markComplete(runId: string, files: readonly string[]): void {
    const manifest = this.claimed();
    this.save({
      ...manifest,
      runs: { ...manifest.runs, [runId]: { files: [...files], completedAt: this.now().toISOString() } },
    });
  }

  private claimed(): Manifest {
    if (this.manifest === undefined) throw new Error('ExportFolder used before claimFor');
    return this.manifest;
  }

  private save(manifest: Manifest): void {
    writeAtomically(join(this.root, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
    this.manifest = manifest;
  }
}
