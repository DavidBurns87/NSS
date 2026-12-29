/**
 * The signed-in user's own voicemail and phone settings (Work → Voicemail, My Settings).
 * Every route is for the caller's own extension, taken from their account, never from the
 * request. See services/voicemail.ts and services/my-settings.ts.
 */

import { Controller, Req } from '@nestjs/common';
import type { Request } from 'express';
import { setRedactedAuditDetail } from '../../core/audit';
import * as myset from '../../services/my-settings';
import * as vm from '../../services/voicemail';
import { HttpError } from '../http-error';
import { FileResponse, respond } from '../respond';
import { Auth, Get, Post, Put, principal } from '../routing';
import { pStr } from '../validation';

function body(req: Request): Record<string, unknown> {
  const b = req.body;
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

@Controller()
export class MeSelfServiceController {
  /** Own voicemail folder: counts for both folders and the messages of `?folder=` (INBOX by default). */
  @Get('/api/me/voicemail')
  @Auth('user')
  async listVoicemail(@Req() req: Request) {
    const p = principal(req);
    return respond(await vm.listVoicemail(p.role, p.extension, req.query.folder));
  }

  /** Mailboxes a message can be forwarded to. */
  @Get('/api/me/voicemail/mailboxes')
  @Auth('user')
  async voicemailMailboxes(@Req() req: Request) {
    const p = principal(req);
    const mailbox = await vm.requireVoicemail(p.role, p.extension);
    return respond(await vm.forwardTargets(mailbox));
  }

  /** One message's audio (WAV), for the page's player and Download. */
  @Get('/api/me/voicemail/:folder/:id/audio')
  @Auth('user')
  async voicemailAudio(@Req() req: Request) {
    const p = principal(req);
    const mailbox = await vm.requireVoicemail(p.role, p.extension);
    const [id] = vm.parseIds([pStr(req.params.id)]);
    const a = vm.audioFile(mailbox, vm.parseFolder(pStr(req.params.folder)), id);
    return new FileResponse(a.file, { contentType: a.contentType, filename: a.filename });
  }

  @Post('/api/me/voicemail/delete')
  @Auth('user')
  async deleteVoicemail(@Req() req: Request) {
    const p = principal(req);
    const mailbox = await vm.requireVoicemail(p.role, p.extension);
    const b = body(req);
    const n = vm.deleteMessages(mailbox, vm.parseFolder(b.folder), vm.parseIds(b.ids));
    setRedactedAuditDetail(req, { mailbox, folder: b.folder, count: n });
    return respond({ deleted: n });
  }

  /** Move between the caller's own folders: INBOX <-> Old (Saved). */
  @Post('/api/me/voicemail/move')
  @Auth('user')
  async moveVoicemail(@Req() req: Request) {
    const p = principal(req);
    const mailbox = await vm.requireVoicemail(p.role, p.extension);
    const b = body(req);
    const n = vm.moveMessages(mailbox, vm.parseFolder(b.folder), vm.parseFolder(b.target), vm.parseIds(b.ids));
    return respond({ moved: n });
  }

  /** Copy messages into another mailbox's INBOX. */
  @Post('/api/me/voicemail/forward')
  @Auth('user')
  async forwardVoicemail(@Req() req: Request) {
    const p = principal(req);
    const mailbox = await vm.requireVoicemail(p.role, p.extension);
    const b = body(req);
    const n = await vm.forwardMessages(mailbox, vm.parseFolder(b.folder), vm.parseIds(b.ids), b.mailbox);
    setRedactedAuditDetail(req, { mailbox, to: b.mailbox, count: n });
    return respond({ forwarded: n });
  }

  /** Own phone and voicemail settings, with what this extension may change. The voicemail password is never returned. */
  @Get('/api/me/settings')
  @Auth('user')
  async getMySettings(@Req() req: Request) {
    const p = principal(req);
    return respond(await myset.getMySettings(p.role, p.extension));
  }

  /** Save the parts of {phone, voicemail, findme} the caller may change; returns the settings as saved. */
  @Put('/api/me/settings')
  @Auth('user')
  async updateMySettings(@Req() req: Request) {
    const p = principal(req);
    if (p.api_key) throw new HttpError(403, 'Sign in as a user to change settings');
    const result = await myset.updateMySettings(p.role, p.extension, req.body);
    setRedactedAuditDetail(req, { extension: p.extension, changed: result.changed });
    return respond(await myset.getMySettings(p.role, p.extension));
  }
}
