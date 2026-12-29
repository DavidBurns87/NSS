/**
 * Work -> Personal Contacts: the signed-in user's own BLF keys (an admin may open any Digium
 * phone). See services/phone-keys.ts.
 */

import { Controller, Req } from '@nestjs/common';
import type { Request } from 'express';
import { setRedactedAuditDetail } from '../../core/audit';
import * as keys from '../../services/phone-keys';
import { HttpError } from '../http-error';
import { respond } from '../respond';
import { Auth, Get, Put, principal } from '../routing';

@Controller()
export class PhoneKeysController {
  /** The phone's key layout and list: {layout, lines, entries, imported, ...}. `?ext=` is honoured for admins only. */
  @Get('/api/me/phone-keys')
  @Auth('user')
  async getKeys(@Req() req: Request) {
    const p = principal(req);
    return respond(await keys.getPhoneKeys(p.role, p.extension, req.query.ext));
  }

  /** Store the list, write the phone's two files, reload DPMA and reconfigure the phone. */
  @Put('/api/me/phone-keys')
  @Auth('user')
  async saveKeys(@Req() req: Request) {
    const p = principal(req);
    if (p.api_key) throw new HttpError(403, 'Sign in as a user to change phone keys');
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const out = await keys.savePhoneKeys(p.role, p.extension, req.query.ext, body.entries, p.username);
    setRedactedAuditDetail(req, { phone_ext: out.phone_ext, keys: out.count, saved: out.saved, applied: out.applied });
    return respond(out);
  }

  /** The Digium phones an admin can open. */
  @Get('/api/me/phone-keys/phones')
  @Auth('admin')
  async phones() {
    return respond(await keys.listKeyPhones());
  }
}
