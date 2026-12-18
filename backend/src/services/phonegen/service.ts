/**
 * Rebuild one phone's provisioning files with the TypeScript generators.
 *
 * PHONEGEN_TS_TYPES lists the vendors (by generator id: digium, digiump, yealink, polycom) that
 * OpDesk generates itself. Any other phone type still goes through PhoneManager's PHP (see
 * phonemgr-bridge.ts), so a vendor can be switched over only once its phones have been checked.
 */

import { env } from '../../core/config';
import { getLogger } from '../../core/logger';
import { applyResult } from './writer';
import { generatorFor } from './index';
import { loadContext } from './loader';

const log = getLogger('services.phonegen');

export interface GenOutcome {
  ok: boolean;
  skipped: boolean;
  message: string;
}

/** The generator ids switched on in PHONEGEN_TS_TYPES. */
export function enabledVendors(): Set<string> {
  return new Set(
    env('PHONEGEN_TS_TYPES', '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** True when OpDesk itself should generate files for a phone of this type. */
export function handledHere(type: string): boolean {
  const gen = generatorFor(type);
  return !!gen && enabledVendors().has(gen.id);
}

/** Never throws: the database change has already been made, so problems come back as a message. */
export async function generatePhoneFiles(mac: string): Promise<GenOutcome> {
  try {
    const ctx = await loadContext(mac);
    if (!ctx) return { ok: true, skipped: true, message: `There is no phone ${mac}, so there are no files to rebuild.` };
    const gen = generatorFor(ctx.type);
    if (!gen) {
      return { ok: false, skipped: false, message: `OpDesk has no file generator for phone type "${ctx.type}", so no phone files were written.` };
    }
    const result = gen.generate(ctx);
    const problems = [...result.warnings, ...(await applyResult(result))];
    if (problems.length > 0) {
      log.warning('Phone files for %s: %s', mac, problems.join('; '));
      return { ok: false, skipped: false, message: `The database was updated, but the phone files were not fully rebuilt: ${problems.join('; ').slice(0, 400)}` };
    }
    return { ok: true, skipped: false, message: `Phone files rebuilt for ${mac}.` };
  } catch (e) {
    const message = `The database was updated, but the phone files were not rebuilt: ${String(e).slice(0, 300)}`;
    log.warning('%s', message);
    return { ok: false, skipped: false, message };
  }
}
