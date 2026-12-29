/** My Settings: what a save writes, what the extension's gui_privs lets through, and the input checks (pool mocked). */

jest.mock('../src/db/pool', () => {
  const actual = jest.requireActual('../src/db/pool');
  return { ...actual, query: jest.fn(), queryOne: jest.fn(), execute: jest.fn() };
});

import * as pool from '../src/db/pool';
import { setLogLevel } from '../src/core/logger';
import * as ms from '../src/services/my-settings';

const q = pool.query as jest.Mock;
const q1 = pool.queryOne as jest.Mock;
const ex = pool.execute as jest.Mock;

beforeAll(() => setLogLevel('ERROR'));

const ALL_ON = {
  VM_email: '1', VM_attach: '1', VM_envelope: '1', VM_saycid: '1', VM_operator: '1', VM_review: '1', VM_delete: '1', VM_vmcid: '1',
  SET_rings: '1', SET_fwd: '1', SET_moh: '1', SET_findme: '1', TAB_voicemail: '1', TAB_buddies: '1', TAB_directory: '1', TAB_reports: '1', TAB_contacts: '1',
};

/** The tables as one extension has them. */
function db(privs: Record<string, string> = ALL_ON, over: { prefs?: unknown; vm?: unknown; feature?: unknown } = {}) {
  q1.mockImplementation(async (sql: string) => {
    if (sql.includes('ps_endpoints')) return null;
    if (sql.includes('gui_privs WHERE extension = ?')) return privs;
    if (sql.includes('phoneinfo.prefs')) return 'prefs' in over ? over.prefs : { rings: 15, fwd: '5551234', moh: 1 };
    if (sql.includes('FROM oncall')) return { exten: '101', num: '5559999', x: '' };
    if (sql.includes('FROM voicemail_conf')) {
      return 'vm' in over ? over.vm : { password: '7731', email: 'a@b.co', pager: '', attach: 'yes', envelope: 'no', saycid: 'yes', operator: 'no', opexten: 'XXXX', review: 'yes', deletevoicemail: 'no' };
    }
    if (sql.includes('phoneinfo.features')) return 'feature' in over ? over.feature : { state: 1 };
    return null;
  });
  q.mockImplementation(async (sql: string) => {
    if (sql.includes('vmCIDs')) return [{ CID: '5550001' }];
    if (sql.includes('phoneinfo.findme')) return [{ followme: '5552222', rings: 3, ordernum: 1, active: 1 }];
    return [];
  });
  ex.mockResolvedValue({ affectedRows: 1 });
}
const writes = () => ex.mock.calls.map((c) => ({ sql: String(c[0]).replace(/\s+/g, ' '), params: c[1] as unknown[] }));
beforeEach(() => {
  jest.resetAllMocks();
  delete process.env.VOICEMAIL_CONTEXT;
});

describe('normalizeDialNumber', () => {
  it.each([
    ['256-555-1234', '2565551234'],
    ['95551234', '5551234'], // 8 digits: the outside-line 9 goes
    ['92565551234', '2565551234'], // 11 starting 9
    ['12565551234', '12565551234'], // 11 not starting 9 stays
    ['9011441234567', '011441234567'], // starts 90
    ['', ''],
  ])('%s -> %s', (i, o) => expect(ms.normalizeDialNumber(i)).toBe(o));
});

describe('reading', () => {
  it('shows the stored values in the units people use and never the voicemail password', async () => {
    db();
    const s = await ms.getMySettings('agent', '101');
    expect(s.phone).toEqual({ rings: 3, forward: '5551234', oncall: '5559999', oncall_available: true, moh: true });
    expect(s.voicemail).toMatchObject({ configured: true, has_password: true, email: 'a@b.co', attach: true, envelope: false, delete: false, caller_ids: ['5550001'] });
    expect(JSON.stringify(s)).not.toContain('7731');
    // PhoneManager kept the Find me switch inverted: state 1 is off
    expect(s.findme).toEqual({ enabled: false, numbers: [{ number: '5552222', rings: 3, order: 1, active: true }] });
  });
  it('turns Find me on at state 0', async () => {
    db(ALL_ON, { feature: { state: 0 } });
    expect((await ms.getMySettings('agent', '101')).findme.enabled).toBe(true);
  });
  it('reads every permission as off when the extension has no gui_privs row', async () => {
    q1.mockResolvedValue(null);
    q.mockResolvedValue([]);
    const s = await ms.getMySettings('agent', '101');
    expect(Object.values(s.privileges).every((v) => v === false)).toBe(true);
    const a = await ms.getMySettings('admin', '101');
    expect(Object.values(a.privileges).every((v) => v === true)).toBe(true);
  });
});

describe('saving', () => {
  it('writes phone settings: rings in seconds, a cleaned forwarding number, hold music', async () => {
    db();
    const r = await ms.updateMySettings('agent', '101', { phone: { rings: 6, forward: '92565551234', moh: false } });
    const w = writes();
    expect(w[0].sql).toBe('UPDATE phoneinfo.prefs SET rings = ?, fwd = ?, moh = ? WHERE phone = ?');
    expect(w[0].params).toEqual([30, '2565551234', 0, '101']);
    expect(r.changed).toEqual(['phone.rings', 'phone.fwd', 'phone.moh']);
  });
  it('leaves rings alone when they were not changed (99 seconds means never to voicemail)', async () => {
    db(ALL_ON, { prefs: { rings: 99, fwd: '', moh: 1 } });
    await ms.updateMySettings('agent', '101', { phone: { rings: 20, forward: '' } });
    expect(writes().some((x) => x.sql.includes('rings'))).toBe(false);
  });
  it('replaces the on-call row', async () => {
    db();
    await ms.updateMySettings('agent', '101', { phone: { oncall: '256-555-0000' } });
    expect(writes().map((x) => x.sql)).toEqual(['DELETE FROM oncall WHERE exten = ?', "INSERT INTO oncall VALUES (?, ?, '')"]);
    expect(writes()[1].params).toEqual(['101', '2565550000']);
  });
  it('ignores what the extension has no permission for', async () => {
    db({ ...ALL_ON, SET_fwd: '0', VM_email: '0', SET_findme: '0', VM_vmcid: '0' });
    const r = await ms.updateMySettings('agent', '101', {
      phone: { forward: '5550000' },
      voicemail: { email: 'x@y.co', caller_ids: ['5551111'], pager: 'p@q.co' },
      findme: { enabled: true, numbers: [{ number: '5553333' }] },
    });
    expect(r.changed).toEqual(['voicemail.pager']);
    expect(writes()).toHaveLength(1);
  });
  it('lets an admin through whatever gui_privs says', async () => {
    db({ ...ALL_ON, SET_fwd: '0' });
    await ms.updateMySettings('admin', '101', { phone: { forward: '5550000' } });
    expect(writes()[0].params).toEqual(['5550000', '101']);
  });
  it('saves voicemail options with fixed column names and the password only when one is typed', async () => {
    db();
    const r = await ms.updateMySettings('agent', '101', {
      voicemail: { password: '', email: 'me@x.co', envelope: true, delete: true, operator: true, opexten: '100' },
    });
    const w = writes()[0];
    expect(w.sql).toBe('UPDATE voicemail_conf SET `email` = ?, `envelope` = ?, `operator` = ?, `deletevoicemail` = ?, `opexten` = ? WHERE mailbox = ? AND context = ?');
    expect(w.params).toEqual(['me@x.co', 'yes', 'yes', 'yes', '100', '101', 'default']);
    expect(r.password_changed).toBe(false);
    const r2 = await ms.updateMySettings('agent', '101', { voicemail: { password: '9876' } });
    expect(r2.password_changed).toBe(true);
    expect(r2.changed).toEqual(['voicemail.password']);
  });
  it('syncs voicemail caller IDs and the Find me list', async () => {
    db();
    await ms.updateMySettings('agent', '101', {
      voicemail: { caller_ids: ['5550002'] },
      findme: { enabled: true, numbers: [{ number: '555-4444', rings: 4 }, { number: '5552222', rings: 5, active: false }] },
    });
    const sqls = writes().map((x) => x.sql);
    expect(sqls).toEqual([
      'DELETE FROM phoneinfo.vmCIDs WHERE phone = ? AND CID = ?',
      'INSERT INTO phoneinfo.vmCIDs (phone, CID) VALUES (?, ?)',
      'UPDATE phoneinfo.features SET state = ? WHERE phone = ? AND feature = \'findme\'',
      'INSERT INTO phoneinfo.findme (phone, followme, active, ordernum, rings) VALUES (?, ?, ?, ?, ?)',
      'UPDATE phoneinfo.findme SET rings = ?, ordernum = ?, active = ? WHERE phone = ? AND followme = ?',
    ]);
    expect(writes()[2].params).toEqual([0, '101']);
    expect(writes()[3].params).toEqual(['101', '5554444', 1, 1, 4]);
    expect(writes()[4].params).toEqual([5, 2, 0, '101', '5552222']);
  });
  it.each([
    [{ phone: { rings: 0 } }, 'Rings'],
    [{ phone: { rings: 21 } }, 'Rings'],
    [{ phone: { rings: 'x' } }, 'Rings'],
    [{ phone: { forward: "5551'; DROP" } }, 'forwarding number'],
    [{ phone: { oncall: '12' } }, 'on-call'],
    [{ voicemail: { password: 'abcd' } }, 'password'],
    [{ voicemail: { email: 'nope' } }, 'email'],
    [{ voicemail: { opexten: 'abc' } }, 'operator extension'],
    [{ voicemail: { operator: true, opexten: '' } }, 'operator extension'],
    [{ voicemail: { caller_ids: ['x'] } }, 'caller ID'],
    [{ findme: { numbers: [{ number: '5551234' }, { number: '555-1234' }] } }, 'twice'],
    [{ findme: { numbers: [{ number: '5551234', rings: 99 }] } }, 'rings'],
  ])('rejects %j before writing anything', async (body, msg) => {
    db();
    await expect(ms.updateMySettings('agent', '101', body)).rejects.toThrow(msg);
    expect(ex).not.toHaveBeenCalled();
  });
  it('refuses a user with no extension and a body that is not an object', async () => {
    db();
    await expect(ms.updateMySettings('agent', null, {})).rejects.toThrow('no extension');
    await expect(ms.updateMySettings('agent', '101', [])).rejects.toThrow('Invalid');
  });
  it('will not change voicemail options when the extension has no voicemail box', async () => {
    db(ALL_ON, { vm: null });
    await expect(ms.updateMySettings('agent', '101', { voicemail: { email: 'a@b.co' } })).rejects.toThrow('no voicemail box');
  });
});
