/** DIDs: input checks, duplicate handling, the statements issued (pool mocked) and the routes. */

jest.mock('../src/db/pool', () => {
  const actual = jest.requireActual('../src/db/pool');
  return { ...actual, query: jest.fn(), queryOne: jest.fn(), execute: jest.fn() };
});
jest.mock('../src/services/dundi-dids', () => ({
  advertiseDids: jest.fn(async () => []),
  withdrawDids: jest.fn(async () => []),
}));
jest.mock('../src/services/dialplan', () => ({
  subprocessRun: jest.fn(async () => ({ returncode: 0, stdout: '', stderr: '' })),
  SubprocessTimeoutError: class extends Error {},
}));

import * as pool from '../src/db/pool';
import { setLogLevel } from '../src/core/logger';
import * as dids from '../src/services/dids';
import * as dundi from '../src/services/dundi-dids';
import { ProvisioningController } from '../src/api/routes/provisioning.controller';

const q = pool.query as jest.Mock;
const q1 = pool.queryOne as jest.Mock;
const ex = pool.execute as jest.Mock;
const advertise = dundi.advertiseDids as jest.Mock;
const withdraw = dundi.withdrawDids as jest.Mock;

beforeAll(() => setLogLevel('ERROR'));
beforeEach(() => {
  jest.resetAllMocks();
  advertise.mockResolvedValue([]);
  withdraw.mockResolvedValue([]);
});

describe('parseDidInput', () => {
  it('drops formatting and accepts an empty destination', () => {
    expect(dids.parseDidInput({ did: '(256) 555-1234', ext: ' 2001 ' })).toEqual({ did: '2565551234', ext: '2001' });
    expect(dids.parseDidInput({ did: '2565551234' })).toEqual({ did: '2565551234', ext: '' });
    expect(dids.parseDidInput({ did: 2565551234, ext: 2001 })).toEqual({ did: '2565551234', ext: '2001' });
  });
  it.each([
    [null, /required/],
    [{}, /required/],
    [{ did: '256-555-12ab' }, /digits only/],
    [{ did: '+12565551234' }, /digits only/],
    [{ did: '12565551234' }, /3 to 10 digits/],
    [{ did: '12' }, /3 to 10 digits/],
    [{ did: '2565551234', ext: '12' }, /3 to 5 digits/],
    [{ did: '2565551234', ext: '123456' }, /3 to 5 digits/],
    [{ did: '2565551234', ext: "1' OR '1" }, /3 to 5 digits/],
  ])('rejects %j', (body, re) => {
    expect(() => dids.parseDidInput(body)).toThrow(re);
  });
  it('parses ids strictly', () => {
    expect(dids.parseDidId('42')).toBe(42);
    for (const bad of ['0', '-1', 'x', '1;DROP', '', undefined]) expect(() => dids.parseDidId(bad)).toThrow(/Invalid/);
  });
});

describe('listDids', () => {
  it('names the extension and flags a destination that is not an extension', async () => {
    q.mockResolvedValueOnce([
      { id: 1, ext: '2001', DID: '2565551234' },
      { id: 2, ext: '600', DID: '2565551235' },
      { id: 3, ext: null, DID: '2565551236' },
    ]).mockResolvedValueOnce([{ name: '2001', callerid: '"Front Desk" <2001>' }]);
    expect(await dids.listDids()).toEqual([
      { id: 1, did: '2565551234', ext: '2001', name: 'Front Desk', known: true },
      { id: 2, did: '2565551235', ext: '600', name: '', known: false },
      { id: 3, did: '2565551236', ext: '', name: '', known: true },
    ]);
  });
});

describe('writes', () => {
  it('creates a DID with a parameterized insert', async () => {
    q1.mockResolvedValueOnce(null);
    ex.mockResolvedValueOnce({ insertId: 7, affectedRows: 1 });
    expect(await dids.createDid({ did: '2565551234', ext: '2001' })).toEqual({ id: 7, did: '2565551234', ext: '2001', warnings: [] });
    expect(ex).toHaveBeenCalledWith('INSERT INTO DIDs (ext, DID) VALUES (?, ?)', ['2001', '2565551234'], 'pbx');
  });
  it('refuses a number that already exists, naming where it rings', async () => {
    q1.mockResolvedValueOnce({ id: 3, ext: '2002' });
    await expect(dids.createDid({ did: '2565551234', ext: '2001' })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('rings 2002') });
    expect(ex).not.toHaveBeenCalled();
  });
  it('turns a duplicate-key race into a 409', async () => {
    q1.mockResolvedValueOnce(null);
    ex.mockRejectedValueOnce(Object.assign(new Error('dup'), { errno: 1062, code: 'ER_DUP_ENTRY' }));
    await expect(dids.createDid({ did: '2565551234', ext: '' })).rejects.toMatchObject({ status: 409 });
  });
  it('updates by id, allowing the number to stay as it is', async () => {
    q1.mockResolvedValueOnce({ id: 5 }).mockResolvedValueOnce({ id: 5, ext: '2001' });
    ex.mockResolvedValueOnce({ affectedRows: 1 });
    await dids.updateDid(5, { did: '2565551234', ext: '2003' });
    expect(ex).toHaveBeenCalledWith('UPDATE DIDs SET ext = ?, DID = ? WHERE id = ?', ['2003', '2565551234', 5], 'pbx');
  });
  it('refuses to move a number onto one that belongs to another row', async () => {
    q1.mockResolvedValueOnce({ id: 5 }).mockResolvedValueOnce({ id: 6, ext: '' });
    await expect(dids.updateDid(5, { did: '2565559999', ext: '' })).rejects.toMatchObject({ status: 409 });
    expect(ex).not.toHaveBeenCalled();
  });
  it('404s an unknown id on update and delete', async () => {
    q1.mockResolvedValue(null);
    await expect(dids.updateDid(9, { did: '2565551234', ext: '' })).rejects.toMatchObject({ status: 404 });
    await expect(dids.deleteDid(9)).rejects.toMatchObject({ status: 404 });
    expect(ex).not.toHaveBeenCalled();
  });
  it('deletes by id and reports what it removed', async () => {
    q1.mockResolvedValueOnce({ id: 5, ext: '2001', DID: '2565551234' });
    ex.mockResolvedValueOnce({ affectedRows: 1 });
    expect(await dids.deleteDid(5)).toEqual({ id: 5, did: '2565551234', ext: '2001', warnings: [] });
    expect(ex).toHaveBeenCalledWith('DELETE FROM DIDs WHERE id = ?', [5], 'pbx');
  });
});

describe('ranges', () => {
  it('expands a range and keeps leading zeros', () => {
    expect(dids.expandRange('2565551230', '2565551233')).toEqual(['2565551230', '2565551231', '2565551232', '2565551233']);
    expect(dids.expandRange('0098', '0101')).toEqual(['0098', '0099', '0100', '0101']);
  });
  it('parses a range and applies one destination to it', () => {
    expect(dids.parseDidRangeInput({ start: '(256) 555-1200', end: '256-555-1209', ext: '2001' })).toEqual({
      start: '2565551200', end: '2565551209', ext: '2001', confirmed: false,
    });
    expect(dids.parseDidRangeInput({ start: '2565551200', end: '2565551200', confirmed: true })).toMatchObject({ ext: '', confirmed: true });
    // Only a real true counts as confirmation.
    expect(dids.parseDidRangeInput({ start: '2565551200', end: '2565551201', confirmed: 'yes' }).confirmed).toBe(false);
  });
  it.each([
    [{ start: '2565551209', end: '2565551200' }, /before the first/],
    [{ start: '565551200', end: '2565551209' }, /same number of digits/],
    [{ start: '2565551200', end: '2565552200' }, /at most 1000/],
    [{ start: '2565551200' }, /required/],
    [{ start: '2565551200', end: '2565551210', ext: '1' }, /3 to 5 digits/],
  ])('rejects %j', (body, re) => {
    expect(() => dids.parseDidRangeInput(body)).toThrow(re);
  });
  it('accepts exactly the largest range', () => {
    expect(dids.parseDidRangeInput({ start: '2565550000', end: '2565550999' })).toBeDefined();
    expect(() => dids.parseDidRangeInput({ start: '2565550000', end: '2565551000' })).toThrow(/at most 1000/);
  });
  it('adds a small range in one statement and counts what was skipped', async () => {
    ex.mockResolvedValueOnce({ affectedRows: 2 });
    const r = await dids.createDidRange({ start: '2565551200', end: '2565551203', ext: '2001', confirmed: false });
    expect(r).toEqual({ start: '2565551200', end: '2565551203', ext: '2001', total: 4, added: 2, skipped: 2, warnings: [] });
    expect(ex).toHaveBeenCalledTimes(1);
    expect(ex.mock.calls[0][0]).toBe('INSERT IGNORE INTO DIDs (ext, DID) VALUES (?, ?), (?, ?), (?, ?), (?, ?)');
    expect(ex.mock.calls[0][1]).toEqual(['2001', '2565551200', '2001', '2565551201', '2001', '2565551202', '2001', '2565551203']);
  });
  it('needs confirmation above 100 and writes nothing without it', async () => {
    const range = { start: '2565551000', end: '2565551100', ext: '', confirmed: false }; // 101 numbers
    await expect(dids.createDidRange(range)).rejects.toMatchObject({ status: 400, message: expect.stringContaining('confirm') });
    expect(ex).not.toHaveBeenCalled();
    ex.mockResolvedValueOnce({ affectedRows: 101 });
    expect((await dids.createDidRange({ ...range, confirmed: true })).added).toBe(101);
  });
  it('does not ask for confirmation at exactly 100', async () => {
    ex.mockResolvedValueOnce({ affectedRows: 100 });
    const r = await dids.createDidRange({ start: '2565551000', end: '2565551099', ext: '', confirmed: false });
    expect(r.total).toBe(100);
  });
  it('is routed and audited through the controller', async () => {
    const ctl = new ProvisioningController();
    ex.mockResolvedValueOnce({ affectedRows: 3 });
    const res = (await ctl.createDidRange({ params: {}, headers: {}, body: { start: '2565551200', end: '2565551202', ext: '2001' } } as never)) as { data: dids.DidRangeResult };
    expect(res.data).toMatchObject({ total: 3, added: 3, skipped: 0 });
    await expect(ctl.createDidRange({ params: {}, headers: {}, body: { start: '2565551200', end: '2565551100' } } as never)).rejects.toMatchObject({ status: 400 });
  });
});

describe('DUNDi file', () => {
  it('advertises a created DID and reports a file problem without failing the save', async () => {
    q1.mockResolvedValueOnce(null);
    ex.mockResolvedValueOnce({ insertId: 7, affectedRows: 1 });
    advertise.mockResolvedValueOnce(['file busy']);
    const r = await dids.createDid({ did: '2565551234', ext: '' });
    expect(advertise).toHaveBeenCalledWith(['2565551234']);
    expect(r).toMatchObject({ id: 7, warnings: ['file busy'] });
  });
  it('does not touch the file when the insert fails', async () => {
    q1.mockResolvedValueOnce({ id: 3, ext: '' });
    await expect(dids.createDid({ did: '2565551234', ext: '' })).rejects.toMatchObject({ status: 409 });
    expect(advertise).not.toHaveBeenCalled();
  });
  it('moves the line when the number changes and only re-checks it when it does not', async () => {
    q1.mockResolvedValueOnce({ id: 5, DID: '2565551111' }).mockResolvedValueOnce(null);
    ex.mockResolvedValueOnce({ affectedRows: 1 });
    await dids.updateDid(5, { did: '2565552222', ext: '' });
    expect(withdraw).toHaveBeenCalledWith(['2565551111']);
    expect(advertise).toHaveBeenCalledWith(['2565552222']);
    withdraw.mockClear();
    q1.mockResolvedValueOnce({ id: 5, DID: '2565552222' }).mockResolvedValueOnce({ id: 5, ext: '' });
    ex.mockResolvedValueOnce({ affectedRows: 1 });
    await dids.updateDid(5, { did: '2565552222', ext: '2001' });
    expect(withdraw).not.toHaveBeenCalled();
  });
  it('withdraws a deleted DID', async () => {
    q1.mockResolvedValueOnce({ id: 5, ext: '', DID: '2565551234' });
    ex.mockResolvedValueOnce({ affectedRows: 1 });
    await dids.deleteDid(5);
    expect(withdraw).toHaveBeenCalledWith(['2565551234']);
  });
  it('advertises every number of a range, including ones the table already had', async () => {
    ex.mockResolvedValueOnce({ affectedRows: 1 });
    await dids.createDidRange({ start: '2565551200', end: '2565551202', ext: '', confirmed: false });
    expect(advertise).toHaveBeenCalledWith(['2565551200', '2565551201', '2565551202']);
  });
});

describe('routes', () => {
  const ctl = new ProvisioningController();
  const req = (over: object) => ({ params: {}, body: {}, headers: {}, ...over }) as never;

  it('maps validation and conflict errors to HTTP errors', async () => {
    await expect(ctl.createDid(req({ body: { did: 'abc' } }))).rejects.toMatchObject({ status: 400 });
    await expect(ctl.updateDid(req({ params: { id: 'x' }, body: { did: '2565551234' } }))).rejects.toMatchObject({ status: 400 });
    q1.mockResolvedValueOnce({ id: 1, ext: '' });
    await expect(ctl.createDid(req({ body: { did: '2565551234' } }))).rejects.toMatchObject({ status: 409 });
  });
  it('lists the extensions a DID can ring', async () => {
    q.mockResolvedValueOnce([{ name: '2001', callerid: '"Front Desk" <2001>' }]);
    const res = (await ctl.getDidOptions()) as { data: dids.DidOptions };
    expect(res.data.extensions).toEqual([{ ext: '2001', name: 'Front Desk' }]);
  });
});
