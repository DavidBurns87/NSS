/**
 * Which CDR column holds a call's recording file name. Stock Asterisk/FreePBX call it
 * `recordingfile`; other PBXs name it differently (`recording`). CDR_RECORDING_COLUMN in
 * .env says which, so the same build runs on every system. The name goes into SQL text, so it
 * is checked as a plain identifier first.
 */

import { env } from '../core/config';

export const DEFAULT_RECORDING_COLUMN = 'recordingfile';

/** The bare column name (for the dialplan's CDR(<name>) and for logs). */
export function recordingColumnName(): string {
  const name = env('CDR_RECORDING_COLUMN', DEFAULT_RECORDING_COLUMN).trim() || DEFAULT_RECORDING_COLUMN;
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) {
    throw new Error(`CDR_RECORDING_COLUMN "${name}" is not a valid column name`);
  }
  return name;
}

/** The column as it is written in SQL, quoted: `recording`. */
export function recordingColumn(): string {
  return '`' + recordingColumnName() + '`';
}
