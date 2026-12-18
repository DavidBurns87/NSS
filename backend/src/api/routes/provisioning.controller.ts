/**
 * Provisioning (admin only): create, edit and delete extensions in the PBX database, the
 * PhoneManager functions rebuilt inside OpDesk. See services/provisioning.ts for what each
 * call writes. Secrets are masked on every read and "unchanged" when the mask is posted back.
 */

import { Controller, Req } from '@nestjs/common';
import type { Request } from 'express';
import { setRedactedAuditDetail } from '../../core/audit';
import { getLogger } from '../../core/logger';
import * as prov from '../../services/provisioning';
import { HttpError } from '../http-error';
import { respond } from '../respond';
import { Auth, Delete, Get, Post, Put } from '../routing';

export const log = getLogger('api.routes.provisioning');

/** Turn the service's input/state errors into the HTTP errors they name. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof prov.ProvisioningError) throw new HttpError(e.status, e.message);
    throw e;
  }
}

function extParam(req: Request): string {
  return String(req.params.ext ?? '').trim();
}

/** What an audit row records about a save: who and what changed, never a secret. */
function auditOf(input: prov.ExtensionInput) {
  return {
    extension: input.ext,
    name: input.name,
    cdr: input.cdr,
    dialplan: input.dialplan,
    voicemail: input.voicemail.enabled,
    conference: input.conference.enabled,
    secret: input.secret ? 'changed' : 'unchanged',
  };
}

@Controller()
export class ProvisioningController {
  /** Companies (CDR numbers), dialplan privileges in use and the panel permission names. */
  @Get('/api/provisioning/options')
  @Auth('admin')
  async getOptions() {
    return respond(await prov.getOptions());
  }

  @Get('/api/provisioning/extensions')
  @Auth('admin')
  async listExtensions() {
    return respond(await prov.listExtensions());
  }

  @Get('/api/provisioning/extensions/:ext')
  @Auth('admin')
  async getExtension(@Req() req: Request) {
    const ext = extParam(req);
    const detail = await prov.getExtension(ext);
    if (!detail) throw new HttpError(404, `Extension ${ext} not found`);
    return respond(detail);
  }

  @Post('/api/provisioning/extensions', { status: 201 })
  @Auth('admin')
  async createExtension(@Req() req: Request) {
    const input = prov.parseExtensionInput(req.body, 'create');
    const result = await guarded(() => prov.createExtension(input));
    setRedactedAuditDetail(req, auditOf(input));
    return respond(result);
  }

  @Put('/api/provisioning/extensions/:ext')
  @Auth('admin')
  async updateExtension(@Req() req: Request) {
    const input = prov.parseExtensionInput(req.body, 'update', extParam(req));
    const result = await guarded(() => prov.updateExtension(input));
    setRedactedAuditDetail(req, auditOf(input));
    return respond(result);
  }

  @Delete('/api/provisioning/extensions/:ext')
  @Auth('admin')
  async deleteExtension(@Req() req: Request) {
    const ext = extParam(req);
    const before = await prov.getExtension(ext);
    const result = await guarded(() => prov.deleteExtension(ext));
    setRedactedAuditDetail(req, { extension: ext, name: before?.name ?? null, mac: before?.mac ?? null });
    return respond(result);
  }
}
