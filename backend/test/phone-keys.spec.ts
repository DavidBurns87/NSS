/** Personal phone keys service: who may open what, what a save validates, writes and runs (db, disk and asterisk mocked). */

jest.mock('../src/db/pool', () => {
  const actual = jest.requireActual('../src/db/pool');
  return { ...actual, query: jest.fn(), queryOne: jest.fn(), execute: jest.fn(), withTransaction: jest.fn(async (fn: (c: unknown) => unknown) => fn('conn')) };
});
jest.mock('../src/services/phonegen/loader', () => ({ loadContext: jest.fn() }));
jest.mock('../src/services/phonegen/writer', () => ({ writeAtomic: jest.fn(async () => undefined) }));
jest.mock('../src/services/dialplan', () => ({ subprocessRun: jest.fn(async () => ({ returncode: 0, stdout: '', stderr: '' })) }));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as pool from '../src/db/pool';
import { setLogLevel } from '../src/core/logger';
import { loadContext } from '../src/services/phonegen/loader';
import { writeAtomic } from '../src/services/phonegen/writer';
import { subprocessRun } from '../src/services/dialplan';
import { keyLayout, keysXml, peopleXml } from '../src/services/phonegen/phonekeys';
import * as pk from '../src/services/phone-keys';

const q = pool.query as jest.Mock;
const q1 = pool.queryOne as jest.Mock;
const ex = pool.execute as jest.Mock;
const load = loadContext as jest.Mock;
const write = writeAtomic as jest.Mock;
const run = subprocessRun as jest.Mock;

beforeAll(() => setLogLevel('ERROR'));
beforeEach(() => {
  jest.resetAllMocks();
  (pool.withTransaction as jest.Mock).mockImplementation(async (fn: (c: unknown) => unknown) => fn('conn'));
  write.mockResolvedValue(undefined);
  run.mockResolvedValue({ returncode: 0, stdout: '', stderr: '' });
});

const line = (n: number, ext: string) => ({ line: n, ext, callerid: `"Desk ${ext}" <${ext}>`, secret: 'x', mailbox: '', cdr: '1' });
function phone(type = 'digiump', code = 'P325-12', lines = [line(1, '4331'), line(2, '4332')], features: { feature: string; value: string }[] = []) {
  q1.mockImplementation(async (sql: string) => (sql.includes('FROM nss_conf') ? { mac: 'aa:bb:cc:dd:ee:ff' } : null));
  load.mockResolvedValue({ mac: 'aa:bb:cc:dd:ee:ff', type, code, lines, features, company: { company: 'Acme', mcastport: '1' } });
}
const person = (n: string, first = 'A') => ({ first_name: first, last_name: 'Smith', organization: 'Acme', number: n });

describe('targetExtension', () => {
  it('is the caller\'s own, and only an admin may ask for another', () => {
    expect(pk.targetExtension('agent', '101', undefined)).toBe('101');
    expect(pk.targetExtension('agent', '101', '101')).toBe('101');
    expect(() => pk.targetExtension('agent', '101', '102')).toThrow('your own phone');
    expect(() => pk.targetExtension('supervisor', '101', '102')).toThrow('your own phone');
    expect(pk.targetExtension('admin', '101', '102')).toBe('102');
    expect(() => pk.targetExtension('admin', '101', '../x')).toThrow('Invalid');
    expect(() => pk.targetExtension('agent', null, undefined)).toThrow('no extension');
  });
});

describe('validateEntries', () => {
  const l = keyLayout('digiump', 'P320-12', 1); // room for 3
  it('cleans names and numbers', () => {
    expect(pk.validateEntries([{ first_name: '  Ann\u0007  Lee ', last_name: '', organization: ' X ', number: '555-12 34' }], l)).toEqual([
      { first_name: 'Ann Lee', last_name: '', organization: 'X', number: '5551234' },
    ]);
  });
  it.each([
    [[person('12a')], 'Key 1'],
    [[person('')], 'Key 1'],
    [[{ ...person('5'), first_name: '', last_name: '' }], 'enter a name'],
    [[person('5'), person('5', 'B')], 'twice'],
    [[person('1'), person('2'), person('3'), person('4')], 'room for 3'],
    ['nope', 'list'],
  ])('rejects %j', (raw, msg) => expect(() => pk.validateEntries(raw, l)).toThrow(msg));
  it('rejects an unsupported phone with its reason', () => {
    expect(() => pk.validateEntries([], keyLayout('digium', 'D80-1', 1))).toThrow('presence');
  });
});

describe('getPhoneKeys', () => {
  it('reads the list from the phone\'s files the first time, then from the database', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-'));
    phone();
    const l = keyLayout('digiump', 'P325-12', 2);
    const list = [person('5001'), person('5002', 'B')];
    const people = path.join(dir, 'p.xml');
    const keys = path.join(dir, 'k.xml');
    fs.writeFileSync(people, peopleXml(list));
    fs.writeFileSync(keys, keysXml(list, l));
    const spy = jest.spyOn(fs.promises, 'readFile').mockImplementation(async (f) => fs.readFileSync(String(f).endsWith('-BLF.xml') ? keys : people, 'utf8'));
    const st = jest.spyOn(fs.promises, 'stat').mockResolvedValue({ size: 100 } as fs.Stats);
    q1.mockImplementation(async (sql: string) => (sql.includes('FROM nss_conf') ? { mac: 'aa:bb:cc:dd:ee:ff' } : null));
    const v = await pk.getPhoneKeys('agent', '4332', undefined);
    spy.mockRestore(); st.mockRestore();
    expect(v).toMatchObject({ phone_ext: '4331', imported: true, default_organization: 'Acme', blf_enabled: true });
    expect(v.layout).toMatchObject({ perPage: 10, reserved: 2 });
    expect(v.lines.map((x) => x.ext)).toEqual(['4331', '4332']);
    expect(v.entries.map((x) => x.number)).toEqual(['5001', '5002']);

    q1.mockImplementation(async (sql: string) => (sql.includes('FROM nss_conf') ? { mac: 'aa:bb:cc:dd:ee:ff' } : sql.includes('phone_key_lists') ? { phone_ext: '4331' } : null));
    q.mockResolvedValue([{ first_name: 'Z', last_name: 'Zed', organization: '', number: '7' }]);
    const v2 = await pk.getPhoneKeys('agent', '4332', undefined);
    expect(v2.imported).toBe(false);
    expect(v2.entries).toEqual([{ first_name: 'Z', last_name: 'Zed', organization: '', number: '7' }]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('a Digium D phone is only live while its BLF feature is on', async () => {
    phone('digium', 'D65-2_6_1', [line(1, '4331')], [{ feature: 'blf', value: 'off' }]);
    q.mockResolvedValue([]);
    expect((await pk.getPhoneKeys('agent', '4331', undefined)).blf_enabled).toBe(false);
  });
  it('404s for an extension with no phone', async () => {
    q1.mockResolvedValue({ mac: 'xx:xx:xx:xx:xx:xx' });
    await expect(pk.getPhoneKeys('agent', '4331', undefined)).rejects.toThrow('no phone');
  });
});

describe('savePhoneKeys', () => {
  it('stores the list, writes both files, then reloads DPMA and reconfigures the phone', async () => {
    phone();
    const out = await pk.savePhoneKeys('agent', '4332', undefined, [person('5001'), person('5002', 'B')], 'ann');
    expect(out).toEqual({ saved: true, applied: true, problems: [], phone_ext: '4331', count: 2 });
    const sqls = ex.mock.calls.map((c) => String(c[0]).replace(/\s+/g, ' '));
    expect(sqls[0]).toBe('DELETE FROM phone_keys WHERE phone_ext = ?');
    expect(sqls.filter((s) => s.startsWith('INSERT INTO phone_keys'))).toHaveLength(2);
    expect(ex.mock.calls[2][1]).toEqual(['4331', 1, 'B', 'Smith', 'Acme', '5002']);
    expect(sqls[3]).toContain('INSERT INTO phone_key_lists');
    expect(write.mock.calls.map((c) => c[0])).toEqual(['/var/www/html/digium_phone_files/4331.xml', '/var/www/html/digium_phone_files/4331-BLF.xml']);
    expect(write.mock.calls[1][1]).toContain('index="2" contact_id="5001"');
    expect(run.mock.calls.map((c) => c[0])).toEqual([
      ['asterisk', '-rx', 'module reload res_digium_phones.so'],
      ['asterisk', '-rx', 'digium_phones reconfigure phone aabbccddeeff'],
    ]);
  });
  it('reports (and still stores) when Asterisk says a command failed', async () => {
    phone();
    run.mockResolvedValueOnce({ returncode: 0, stdout: 'Unable to reload module res_digium_phones.so', stderr: '' });
    const out = await pk.savePhoneKeys('agent', '4331', undefined, [person('5001')], 'ann');
    expect(out.saved).toBe(true);
    expect(out.applied).toBe(false);
    expect(out.problems[0]).toContain('reload:');
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('does not reload when the files could not be written', async () => {
    phone();
    write.mockRejectedValueOnce(new Error('EACCES'));
    const out = await pk.savePhoneKeys('agent', '4331', undefined, [person('5001')], 'ann');
    expect(out).toMatchObject({ saved: false, applied: false });
    expect(out.problems[0]).toContain('EACCES');
    expect(run).not.toHaveBeenCalled();
  });
  it('writes a Digium D phone where DPMA looks for it', async () => {
    phone('digium', 'D65-2_6_1', [line(1, '4331')]);
    await pk.savePhoneKeys('agent', '4331', undefined, [person('5001')], 'ann');
    expect(write.mock.calls.map((c) => c[0])).toEqual(['/var/lib/asterisk/digium_phones/4331.xml', '/var/www/html/digium_phone_files/4331.xml']);
  });
  it('refuses another user\'s phone and writes nothing', async () => {
    phone();
    await expect(pk.savePhoneKeys('agent', '4331', '4400', [], 'ann')).rejects.toThrow('your own phone');
    expect(ex).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });
  it('writes nothing for an invalid list', async () => {
    phone();
    await expect(pk.savePhoneKeys('agent', '4331', undefined, [person('x')], 'ann')).rejects.toThrow('Key 1');
    expect(ex).not.toHaveBeenCalled();
  });
});

describe('listKeyPhones', () => {
  it('lists Digium phones by first line', async () => {
    q.mockResolvedValue([{ name: '4331', callerid: '"Front Desk" <4331>', mac: 'aa:bb', code: 'P325-12' }]);
    expect(await pk.listKeyPhones()).toEqual([{ ext: '4331', name: 'Front Desk', mac: 'aa:bb', model: 'P325' }]);
  });
});
