/** Voicemail: the spool files (temp folder), numbering, mailbox scoping and the gui_privs switch (pool mocked). */

jest.mock('../src/db/pool', () => {
  const actual = jest.requireActual('../src/db/pool');
  return { ...actual, query: jest.fn(), queryOne: jest.fn(), execute: jest.fn() };
});

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as pool from '../src/db/pool';
import { setLogLevel } from '../src/core/logger';
import * as vm from '../src/services/voicemail';

const q = pool.query as jest.Mock;
const q1 = pool.queryOne as jest.Mock;

let root: string;
beforeAll(() => setLogLevel('ERROR'));
beforeEach(() => {
  jest.resetAllMocks();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-'));
  process.env.VOICEMAIL_SPOOL_DIR = root;
  delete process.env.VOICEMAIL_CONTEXT;
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.VOICEMAIL_SPOOL_DIR;
});

/** A message in a mailbox folder: its .txt and a .wav carrying `tag`. */
function put(mailbox: string, folder: string, n: number, tag: string, extra: Record<string, string> = {}) {
  const dir = path.join(root, 'default', mailbox, folder);
  fs.mkdirSync(dir, { recursive: true });
  const stem = `msg${String(n).padStart(4, '0')}`;
  const info = { callerid: `"Ann Lee" <555${n}>`, origtime: String(1_700_000_000 + n * 60), duration: String(10 + n), ...extra };
  fs.writeFileSync(path.join(dir, `${stem}.txt`), `[message]\n${Object.entries(info).map(([k, v]) => `${k}=${v}`).join('\n')}\n`);
  fs.writeFileSync(path.join(dir, `${stem}.wav`), tag);
  fs.writeFileSync(path.join(dir, `${stem}.gsm`), tag);
}
const files = (mailbox: string, folder: string) => fs.readdirSync(path.join(root, 'default', mailbox, folder)).sort();
const text = (mailbox: string, folder: string, name: string) => fs.readFileSync(path.join(root, 'default', mailbox, folder, name), 'utf8');

/** gui_privs and the endpoint: `priv` is TAB_voicemail's value, mailbox the endpoint's mailboxes. */
function pbx(priv: '0' | '1', mailboxes: string | null = null) {
  q1.mockImplementation(async (sql: string) => {
    if (sql.includes('ps_endpoints')) return mailboxes ? { mailboxes } : null;
    if (sql.includes('FROM gui_privs')) return { TAB_voicemail: priv };
    if (sql.includes('FROM voicemail_conf')) return { mailbox: 'x' };
    return null;
  });
}

describe('parsing', () => {
  it('splits a caller ID', () => {
    expect(vm.splitCallerId('"Ann Lee" <5551>')).toEqual({ name: 'Ann Lee', number: '5551' });
    expect(vm.splitCallerId('<5551>')).toEqual({ name: '', number: '5551' });
    expect(vm.splitCallerId('5551')).toEqual({ name: '', number: '5551' });
  });
  it('reads key=value lines', () => {
    expect(vm.parseMessageInfo('[message]\ncallerid=a=b\nDuration = 7\n')).toEqual({ callerid: 'a=b', duration: '7' });
  });
  it('checks folders and ids', () => {
    expect(vm.parseFolder('Old')).toBe('Old');
    expect(() => vm.parseFolder('../etc')).toThrow('Folder');
    expect(() => vm.parseFolder('Urgent')).toThrow('Folder');
    expect(vm.parseIds([1, '2', 1])).toEqual([1, 2]);
    expect(() => vm.parseIds([])).toThrow('Select');
    expect(() => vm.parseIds(['../1'])).toThrow('Invalid');
    expect(() => vm.parseIds([10000])).toThrow('Invalid');
  });
});

describe('listing', () => {
  it('lists the caller\'s own mailbox, newest first, with counts', async () => {
    pbx('1');
    put('101', 'INBOX', 0, 'a');
    put('101', 'INBOX', 1, 'b', { flag: 'Urgent' });
    put('101', 'Old', 0, 'c');
    put('102', 'INBOX', 0, 'other');
    const r = await vm.listVoicemail('agent', '101', undefined);
    expect(r.allowed).toBe(true);
    expect(r.counts).toEqual({ INBOX: 2, Old: 1 });
    expect(r.messages.map((m) => m.id)).toEqual([1, 0]);
    expect(r.messages[0]).toMatchObject({ caller_name: 'Ann Lee', caller_number: '5551', duration: 11, playable: true, urgent: true });
    expect(r.messages[0].date).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });
  it('uses the mailbox the endpoint names', async () => {
    pbx('1', '900@default');
    put('900', 'INBOX', 0, 'a');
    expect((await vm.listVoicemail('agent', '101', 'INBOX')).messages).toHaveLength(1);
  });
  it('lists nothing when the tab is off for the extension, but not for an admin', async () => {
    pbx('0');
    put('101', 'INBOX', 0, 'a');
    expect((await vm.listVoicemail('agent', '101', 'INBOX')).allowed).toBe(false);
    expect((await vm.listVoicemail('agent', '101', 'INBOX')).messages).toEqual([]);
    expect((await vm.listVoicemail('admin', '101', 'INBOX')).messages).toHaveLength(1);
    await expect(vm.requireVoicemail('agent', '101')).rejects.toThrow('not enabled');
  });
  it('refuses a user with no extension', async () => {
    await expect(vm.listVoicemail('agent', null, 'INBOX')).rejects.toThrow('no extension');
  });
  it('serves only a playable file', () => {
    put('101', 'INBOX', 0, 'RIFF');
    const a = vm.audioFile('101', 'INBOX', 0);
    expect(a.file.endsWith('msg0000.wav')).toBe(true);
    expect(() => vm.audioFile('101', 'INBOX', 5)).toThrow('not found');
  });
});

describe('changing messages', () => {
  it('delete removes every file of the message and closes the gap', () => {
    for (const n of [0, 1, 2]) put('101', 'INBOX', n, `m${n}`);
    expect(vm.deleteMessages('101', 'INBOX', [1])).toBe(1);
    expect(files('101', 'INBOX')).toEqual(['msg0000.gsm', 'msg0000.txt', 'msg0000.wav', 'msg0001.gsm', 'msg0001.txt', 'msg0001.wav']);
    expect(text('101', 'INBOX', 'msg0000.wav')).toBe('m0');
    expect(text('101', 'INBOX', 'msg0001.wav')).toBe('m2');
  });
  it('delete of a message that is gone is a 404-style error and changes nothing', () => {
    put('101', 'INBOX', 0, 'a');
    expect(() => vm.deleteMessages('101', 'INBOX', [3])).toThrow('no longer exists');
    expect(files('101', 'INBOX')).toHaveLength(3);
  });
  it('move appends to the target folder and renumbers the source', () => {
    for (const n of [0, 1]) put('101', 'INBOX', n, `i${n}`);
    put('101', 'Old', 0, 'o0');
    vm.moveMessages('101', 'INBOX', 'Old', [0]);
    expect(text('101', 'Old', 'msg0001.wav')).toBe('i0');
    expect(text('101', 'INBOX', 'msg0000.wav')).toBe('i1');
    expect(files('101', 'INBOX')).toHaveLength(3);
    expect(() => vm.moveMessages('101', 'Old', 'Old', [0])).toThrow('already');
  });
  it('forward copies into another configured mailbox and keeps the original', async () => {
    pbx('1');
    put('101', 'INBOX', 0, 'hello');
    expect(await vm.forwardMessages('101', 'INBOX', [0], '102')).toBe(1);
    expect(text('102', 'INBOX', 'msg0000.wav')).toBe('hello');
    expect(files('101', 'INBOX')).toHaveLength(3);
    // a second one lands after the first
    expect(await vm.forwardMessages('101', 'INBOX', [0], '102')).toBe(1);
    expect(text('102', 'INBOX', 'msg0001.wav')).toBe('hello');
  });
  it('forward refuses yourself, a bad name and an unknown mailbox', async () => {
    put('101', 'INBOX', 0, 'x');
    await expect(vm.forwardMessages('101', 'INBOX', [0], '101')).rejects.toThrow('another mailbox');
    await expect(vm.forwardMessages('101', 'INBOX', [0], '../x')).rejects.toThrow('another mailbox');
    q1.mockResolvedValue(null);
    await expect(vm.forwardMessages('101', 'INBOX', [0], '999')).rejects.toThrow('does not exist');
    expect(fs.existsSync(path.join(root, 'default', '999'))).toBe(false);
  });
  it('lists forward targets without the caller\'s own mailbox', async () => {
    q.mockResolvedValue([{ mailbox: '102', fullname: 'Bob' }, { mailbox: '../x', fullname: 'Bad' }]);
    expect(await vm.forwardTargets('101')).toEqual([{ mailbox: '102', name: 'Bob' }]);
    expect(q.mock.calls[0][1]).toEqual(['default', '101']);
  });
});
