/**
 * Keeps /etc/asterisk/ext-dundi-DIDs.conf in step with the DIDs table. The file advertises each DID
 * to DUNDi from the [dundi-DID-advertise] context, one line per number:
 *
 *     [dundi-DID-advertise]
 *     exten = 2566043659,1,NoOp()
 *
 * New numbers go directly under the header. Only lines of exactly that form are ever removed, so
 * anything added by hand (another priority, a comment, a different application) is left alone.
 * The file is not reloaded here.
 */

import * as fs from 'fs';
import * as path from 'path';
import { getLogger } from '../core/logger';

const log = getLogger('services.dundi-dids');

export const DUNDI_FILE = '/etc/asterisk/ext-dundi-DIDs.conf';
export const DUNDI_CONTEXT = 'dundi-DID-advertise';

const HEADER_RE = /^\s*\[dundi-DID-advertise\]\s*(;.*)?$/i;
/** Any exten line for a number, whatever follows: used to avoid adding a number twice. */
const ANY_EXTEN_RE = /^\s*exten\s*=>?\s*(\d+)\s*,/i;
/** The exact line this module writes (and the only one it removes). */
const OWN_LINE_RE = /^\s*exten\s*=>?\s*(\d+)\s*,\s*1\s*,\s*NoOp\(\)\s*$/i;

const entry = (did: string): string => `exten = ${did},1,NoOp()`;
const valid = (dids: string[]): string[] => [...new Set(dids)].filter((d) => /^\d{3,10}$/.test(d));

/** The text with an entry for each number that is not in it yet, directly under the header. */
export function addEntries(text: string, dids: string[]): string {
  const have = new Set<string>();
  for (const l of text.split('\n')) {
    const m = ANY_EXTEN_RE.exec(l);
    if (m) have.add(m[1]);
  }
  const fresh = valid(dids).filter((d) => !have.has(d)).map(entry);
  if (fresh.length === 0) return text;
  const lines = text.split('\n');
  const at = lines.findIndex((l) => HEADER_RE.test(l));
  if (at < 0) return `[${DUNDI_CONTEXT}]\n${fresh.join('\n')}\n${text}`;
  lines.splice(at + 1, 0, ...fresh);
  return lines.join('\n');
}

/** The text without the entries this module wrote for these numbers. */
export function removeEntries(text: string, dids: string[]): string {
  const gone = new Set(valid(dids));
  if (gone.size === 0) return text;
  const lines = text.split('\n');
  const kept = lines.filter((l) => {
    const m = OWN_LINE_RE.exec(l);
    return !(m && gone.has(m[1]));
  });
  return kept.length === lines.length ? text : kept.join('\n');
}

let queue: Promise<unknown> = Promise.resolve();

/** Run after every earlier edit has finished, so two saves at once cannot lose each other's lines. */
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

async function edit(file: string, change: (text: string) => string): Promise<void> {
  await serialized(async () => {
    let text = '';
    let st: fs.Stats | null = null;
    try {
      st = await fs.promises.stat(file);
      text = await fs.promises.readFile(file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    const next = change(text);
    if (next === text) return;
    const tmp = `${file}.opdesk-${process.pid}.tmp`;
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(tmp, next, { mode: st ? st.mode & 0o777 : 0o644 });
      // Keep the owner Asterisk (or an admin) set on the file.
      if (st) await fs.promises.chown(tmp, st.uid, st.gid).catch(() => undefined);
      await fs.promises.rename(tmp, file);
    } catch (e) {
      await fs.promises.unlink(tmp).catch(() => undefined);
      throw e;
    }
  });
}

/** Add the numbers to the file. Never throws: returns a warning for the page when it cannot. */
export async function advertiseDids(dids: string[], file = DUNDI_FILE): Promise<string[]> {
  try {
    await edit(file, (t) => addEntries(t, dids));
    return [];
  } catch (e) {
    log.warning('Could not add DIDs to %s: %s', file, String(e));
    return [`The DID was saved, but ${path.basename(file)} could not be updated (${(e as Error).message}).`];
  }
}

/** Remove the numbers from the file. Never throws: returns a warning for the page when it cannot. */
export async function withdrawDids(dids: string[], file = DUNDI_FILE): Promise<string[]> {
  try {
    await edit(file, (t) => removeEntries(t, dids));
    return [];
  } catch (e) {
    log.warning('Could not remove DIDs from %s: %s', file, String(e));
    return [`The DID was saved, but ${path.basename(file)} could not be updated (${(e as Error).message}).`];
  }
}
