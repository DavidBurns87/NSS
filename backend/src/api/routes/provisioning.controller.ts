/**
 * Provisioning (admin only): create, edit and delete extensions in the PBX database, the
 * PhoneManager functions rebuilt inside OpDesk. See services/provisioning.ts for what each
 * call writes. Secrets are masked on every read and "unchanged" when the mask is posted back.
 */

import { Controller, Req } from '@nestjs/common';
import type { Request } from 'express';
import { setRedactedAuditDetail } from '../../core/audit';
import { getLogger } from '../../core/logger';
import * as associations from '../../services/associations';
import * as calendar from '../../services/calendar';
import * as dids from '../../services/dids';
import * as phones from '../../services/phones';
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

function macParam(req: Request): string {
  return String(req.params.mac ?? '').trim();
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

/** What an audit row records about a phone save. */
function phoneAudit(input: phones.PhoneInput) {
  return { mac: input.mac, type: input.type, description: input.description, code: input.code, gmt: input.gmt, ringtone: input.ringtone, features: input.features };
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

  // ---- Phones -----------------------------------------------------------

  /** Types, code releases, ringtones and feature checkboxes the phone form offers. */
  @Get('/api/provisioning/phone-options')
  @Auth('admin')
  async getPhoneOptions() {
    return respond(await phones.getPhoneOptions());
  }

  @Get('/api/provisioning/phones')
  @Auth('admin')
  async listPhones() {
    return respond(await phones.listPhones());
  }

  @Get('/api/provisioning/phones/:mac')
  @Auth('admin')
  async getPhone(@Req() req: Request) {
    const mac = macParam(req);
    const detail = await phones.getPhone(mac);
    if (!detail) throw new HttpError(404, `Phone ${mac} not found`);
    return respond(detail);
  }

  @Post('/api/provisioning/phones', { status: 201 })
  @Auth('admin')
  async createPhone(@Req() req: Request) {
    const input = phones.parsePhoneInput(req.body, 'create');
    const result = await guarded(() => phones.createPhone(input));
    setRedactedAuditDetail(req, phoneAudit(input));
    return respond(result);
  }

  @Put('/api/provisioning/phones/:mac')
  @Auth('admin')
  async updatePhone(@Req() req: Request) {
    const input = phones.parsePhoneInput(req.body, 'update', macParam(req));
    const result = await guarded(() => phones.updatePhone(input));
    setRedactedAuditDetail(req, phoneAudit(input));
    return respond(result);
  }

  @Delete('/api/provisioning/phones/:mac')
  @Auth('admin')
  async deletePhone(@Req() req: Request) {
    const mac = macParam(req);
    const before = await phones.getPhone(mac);
    const result = await guarded(() => phones.deletePhone(mac));
    setRedactedAuditDetail(req, { mac: before?.mac ?? mac, type: before?.type ?? null, extensions: before?.extensions.map((e) => e.ext) ?? [] });
    return respond(result);
  }

  // ---- Associations (extension <-> phone line) --------------------------

  @Get('/api/provisioning/association-options')
  @Auth('admin')
  async getAssociationOptions() {
    return respond(await associations.getAssociationOptions());
  }

  @Get('/api/provisioning/associations')
  @Auth('admin')
  async listAssociations() {
    return respond(await associations.listAssociations());
  }

  @Post('/api/provisioning/associations', { status: 201 })
  @Auth('admin')
  async linkExtension(@Req() req: Request) {
    const input = associations.parseLinkInput(req.body);
    const result = await guarded(() => associations.linkExtension(input));
    setRedactedAuditDetail(req, { extension: input.ext, mac: input.mac, line: input.line });
    return respond(result);
  }

  @Delete('/api/provisioning/associations/:ext')
  @Auth('admin')
  async unlinkExtension(@Req() req: Request) {
    const ext = extParam(req);
    const result = await guarded(() => associations.unlinkExtension(ext));
    setRedactedAuditDetail(req, { extension: ext, mac: result.mac, unlinked: result.unlinked ?? [ext] });
    return respond(result);
  }

  // ---- DIDs -------------------------------------------------------------

  /** The extensions a DID can be pointed at. */
  @Get('/api/provisioning/did-options')
  @Auth('admin')
  async getDidOptions() {
    return respond(await dids.getDidOptions());
  }

  @Get('/api/provisioning/dids')
  @Auth('admin')
  async listDids() {
    return respond(await dids.listDids());
  }

  @Post('/api/provisioning/dids', { status: 201 })
  @Auth('admin')
  async createDid(@Req() req: Request) {
    const input = await guarded(async () => dids.parseDidInput(req.body));
    const result = await guarded(() => dids.createDid(input));
    setRedactedAuditDetail(req, { did: input.did, ext: input.ext });
    return respond(result);
  }

  /** Add every number from `start` to `end`, all ringing `ext`. Over 100 needs `confirmed: true`. */
  @Post('/api/provisioning/dids/range', { status: 201 })
  @Auth('admin')
  async createDidRange(@Req() req: Request) {
    const input = await guarded(async () => dids.parseDidRangeInput(req.body));
    const result = await guarded(() => dids.createDidRange(input));
    setRedactedAuditDetail(req, { start: input.start, end: input.end, ext: input.ext, added: result.added, skipped: result.skipped });
    return respond(result);
  }

  @Put('/api/provisioning/dids/:id')
  @Auth('admin')
  async updateDid(@Req() req: Request) {
    const id = await guarded(async () => dids.parseDidId(req.params.id));
    const input = await guarded(async () => dids.parseDidInput(req.body));
    const result = await guarded(() => dids.updateDid(id, input));
    setRedactedAuditDetail(req, { id, did: input.did, ext: input.ext });
    return respond(result);
  }

  @Delete('/api/provisioning/dids/:id')
  @Auth('admin')
  async deleteDid(@Req() req: Request) {
    const id = await guarded(async () => dids.parseDidId(req.params.id));
    const result = await guarded(() => dids.deleteDid(id));
    setRedactedAuditDetail(req, { id, did: result.did, ext: result.ext });
    return respond(result);
  }

  // ---- Calendar (holidays) ----------------------------------------------

  @Get('/api/provisioning/holiday-options')
  @Auth('admin')
  async getHolidayOptions() {
    return respond(await calendar.getHolidayOptions());
  }

  /** Holidays, optionally only those overlapping ?from=YYYY-MM-DD&to=YYYY-MM-DD. */
  @Get('/api/provisioning/holidays')
  @Auth('admin')
  async listHolidays(@Req() req: Request) {
    const from = typeof req.query.from === 'string' ? req.query.from : undefined;
    const to = typeof req.query.to === 'string' ? req.query.to : undefined;
    return respond(await calendar.listHolidays({ from, to }));
  }

  @Post('/api/provisioning/holidays', { status: 201 })
  @Auth('admin')
  async createHoliday(@Req() req: Request) {
    const input = await guarded(async () => calendar.parseHolidayInput(req.body));
    const result = await guarded(() => calendar.createHoliday(input));
    setRedactedAuditDetail(req, { id: result.id, ...input });
    return respond(result);
  }

  @Put('/api/provisioning/holidays/:id')
  @Auth('admin')
  async updateHoliday(@Req() req: Request) {
    const id = await guarded(async () => calendar.parseHolidayId(req.params.id));
    const input = await guarded(async () => calendar.parseHolidayInput(req.body));
    const result = await guarded(() => calendar.updateHoliday(id, input));
    setRedactedAuditDetail(req, { id, ...input });
    return respond(result);
  }

  @Delete('/api/provisioning/holidays/:id')
  @Auth('admin')
  async deleteHoliday(@Req() req: Request) {
    const id = await guarded(async () => calendar.parseHolidayId(req.params.id));
    const result = await guarded(() => calendar.deleteHoliday(id));
    setRedactedAuditDetail(req, { id, start_date: result.start_date, recording_id: result.recording_id });
    return respond(result);
  }

  /** Upload a greeting: { filename, data } with a .g722 file as base64. It is stored as it is. */
  @Post('/api/provisioning/holidays/:id/recording', { status: 201 })
  @Auth('admin')
  async uploadHolidayRecording(@Req() req: Request) {
    const id = await guarded(async () => calendar.parseHolidayId(req.params.id));
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const result = await guarded(() => calendar.setRecording(id, String(body.filename ?? ''), body.data));
    setRedactedAuditDetail(req, { id, recording_id: result.recording_id, filename: String(body.filename ?? '').slice(0, 100) });
    return respond(result);
  }

  @Delete('/api/provisioning/holidays/:id/recording')
  @Auth('admin')
  async clearHolidayRecording(@Req() req: Request) {
    const id = await guarded(async () => calendar.parseHolidayId(req.params.id));
    const result = await guarded(() => calendar.clearRecording(id));
    setRedactedAuditDetail(req, { id, recording_id: result.recording_id });
    return respond(result);
  }
}
