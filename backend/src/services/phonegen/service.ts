/** Rebuild one phone's provisioning files with the generator for its type. */

import { getLogger } from '../../core/logger';
import { generatorFor } from './index';
import { loadContext } from './loader';
import { applyResult } from './writer';

const log = getLogger('services.phonegen');

export interface GenOutcome {
  ok: boolean;
  skipped: boolean;
  message: string;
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
