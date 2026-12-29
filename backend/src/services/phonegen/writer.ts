/**
 * Puts a generator's output on disk: each file is written to a temporary name in its own
 * directory and renamed into place, so a phone fetching its file never sees half of it, and the
 * res_digium_phone.conf edits are serialized so two saves at once cannot lose each other's line.
 */

import * as fs from 'fs';
import * as path from 'path';
import { addInclude, dropInclude, profilePath } from './includes';
import type { GenResult } from './types';

export const DIGIUM_CONF = '/etc/asterisk/res_digium_phone.conf';

let confQueue: Promise<unknown> = Promise.resolve();

/** Run `fn` after every earlier call has finished (whether or not it failed). */
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = confQueue.then(fn, fn);
  confQueue = run.catch(() => undefined);
  return run;
}

export async function writeAtomic(file: string, content: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.opdesk-${process.pid}.tmp`;
  try {
    await fs.promises.writeFile(tmp, content, { mode: 0o644 });
    await fs.promises.rename(tmp, file);
  } catch (e) {
    await fs.promises.unlink(tmp).catch(() => undefined);
    throw e;
  }
}

async function editConf(edit: (text: string) => string, conf: string): Promise<void> {
  await serialized(async () => {
    let text = '';
    try {
      text = await fs.promises.readFile(conf, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    const next = edit(text);
    if (next !== text) await writeAtomic(conf, next);
  });
}

/** Remove a phone profile file and its include line. Returns what could not be done. */
export async function dropProfile(ext: string, conf = DIGIUM_CONF, dir?: string): Promise<string[]> {
  const problems: string[] = [];
  if (!/^[0-9A-Za-z_-]{1,32}$/.test(ext)) return [`invalid extension ${ext}`];
  try {
    await fs.promises.unlink(dir ? path.join(dir, `phone_${ext}.cfg`) : profilePath(ext));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') problems.push(`phone_${ext}.cfg: ${(e as Error).message}`);
  }
  try {
    await editConf((text) => dropInclude(text, ext), conf);
  } catch (e) {
    problems.push(`res_digium_phone.conf: ${(e as Error).message}`);
  }
  return problems;
}

/** Write everything in `result`. Returns the problems met; the work continues past each one. */
export async function applyResult(result: GenResult, conf = DIGIUM_CONF): Promise<string[]> {
  const problems: string[] = [];
  for (const f of result.files) {
    try {
      await writeAtomic(f.path, f.content);
    } catch (e) {
      problems.push(`${path.basename(f.path)}: ${(e as Error).message}`);
    }
  }
  if (result.includeAdd.length > 0) {
    try {
      await editConf((text) => result.includeAdd.reduce((t, p) => addInclude(t, p), text), conf);
    } catch (e) {
      problems.push(`res_digium_phone.conf: ${(e as Error).message}`);
    }
  }
  for (const ext of result.dropProfiles) problems.push(...(await dropProfile(ext, conf, result.profileDir)));
  return problems;
}
