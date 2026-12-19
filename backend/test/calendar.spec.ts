/** Calendar: input checks, the statements issued (pool mocked) and the recording files (temp folder). */

jest.mock('../src/db/pool', () => {
  const actual = jest.requireActual('../src/db/pool');
  return { ...actual, query: jest.fn(), queryOne: jest.fn(), execute: jest.fn() };
});

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as pool from '../src/db/pool';
import { setLogLevel } from '../src/core/logger';
import * as cal from '../src/services/calendar';
import { ProvisioningController } from '../src/api/routes/provisioning.controller';

const q = pool.query as jest.Mock;
const q1 = pool.queryOne as jest.Mock;
const ex = pool.execute as jest.Mock;

beforeAll(() => setLogLevel('ERROR'));
beforeEach(() => {
  jest.resetAllMocks();
  delete process.env.HOLIDAY_TABLE;
});

/** Some bytes standing in for a G.722 file, as the base64 a browser would send. */
const g722 = (n = 800) => Buffer.alloc(n, 0x5a).toString('base64');

describe('normalizeDateTime', () => {
  it.each([
    ['2025-11-28 00:00:00', '2025-11-28 00:00:00'],
    ['2025-11-28T08:30', '2025-11-28 08:30:00'],
    ['2025-11-28T08:30:15', '2025-11-28 08:30:15'],
    ['2025-11-28', '2025-11-28 00:00:00'],
    ['2024-02-29 23:59:59', '2024-02-29 23:59:59'],
  ])('accepts %s', (i, o) => expect(cal.normalizeDateTime(i)).toBe(o));
  it.each(['', 'x', '2025-13-01', '2025-02-30', '2025-11-28 24:00', '2025-11-28 10:61', '2023-02-29', 20251128, null, "2025-11-28' OR 1=1"])('rejects %j', (i) => {
    expect(cal.normalizeDateTime(i)).toBeNull();
  });
});

describe('parseHolidayInput', () => {
  it('reads a whole-day holiday for all companies', () => {
    expect(cal.parseHolidayInput({ start_date: '2025-11-28 00:00:00', end_date: '2025-11-28 23:59:59', cdr: null })).toEqual({
      start_date: '2025-11-28 00:00:00', end_date: '2025-11-28 23:59:59', cdr: null,
    });
  });
  it('treats empty and "all" as all companies, and reads a company number', () => {
    for (const cdr of [undefined, '', 'all']) expect(cal.parseHolidayInput({ start_date: '2025-12-24', end_date: '2025-12-25', cdr }).cdr).toBeNull();
    expect(cal.parseHolidayInput({ start_date: '2025-12-24 12:00', end_date: '2025-12-24 17:00', cdr: '12' }).cdr).toBe(12);
  });
  it.each([
    [{ end_date: '2025-12-25' }, /start/],
    [{ start_date: '2025-12-25' }, /end must/],
    [{ start_date: '2025-12-25 10:00', end_date: '2025-12-25 09:00' }, /before the start/],
    [{ start_date: '2025-12-25', end_date: '2025-12-25', cdr: 'abc' }, /company/],
    [{ start_date: '2025-12-25', end_date: '2025-12-25', cdr: '0' }, /company/],
    [{ start_date: '2025-12-25', end_date: '2025-12-25', cdr: "1;DROP" }, /company/],
    [{ start_date: '2025-12-25', end_date: '2025-12-25', cdr: 99999 }, /company/],
  ])('rejects %j', (body, re) => expect(() => cal.parseHolidayInput(body)).toThrow(re));
});

describe('table name', () => {
  it('is holiday unless HOLIDAY_TABLE says otherwise, and only plain names are accepted', () => {
    expect(cal.holidayTable()).toBe('`holiday`');
    process.env.HOLIDAY_TABLE = 'holidays_2';
    expect(cal.holidayTable()).toBe('`holidays_2`');
    process.env.HOLIDAY_TABLE = 'x`; DROP TABLE y; --';
    expect(() => cal.holidayTable()).toThrow(/valid table name/);
  });
});

describe('listHolidays', () => {
  it('names companies, marks unknown ones and checks recording files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snd-'));
    fs.writeFileSync(path.join(dir, '7.g722'), 'x');
    q.mockResolvedValueOnce([
      { id: 1, start_date: '2025-11-28 00:00:00', end_date: '2025-11-28 23:59:59', cdr: null, recording_id: null },
      { id: 2, start_date: '2025-12-24 12:00:00', end_date: '2025-12-24 17:00:00', cdr: 12, recording_id: 7 },
      { id: 3, start_date: '2025-12-25 00:00:00', end_date: '2025-12-25 23:59:59', cdr: 99, recording_id: 8 },
    ]).mockResolvedValueOnce([{ cdr: 12, company: 'Acme' }]);
    const rows = await cal.listHolidays({ dir });
    expect(rows).toEqual([
      { id: 1, start_date: '2025-11-28 00:00:00', end_date: '2025-11-28 23:59:59', cdr: null, company: '', known: true, recording_id: null, has_recording: false },
      { id: 2, start_date: '2025-12-24 12:00:00', end_date: '2025-12-24 17:00:00', cdr: 12, company: 'Acme', known: true, recording_id: 7, has_recording: true },
      { id: 3, start_date: '2025-12-25 00:00:00', end_date: '2025-12-25 23:59:59', cdr: 99, company: '', known: false, recording_id: 8, has_recording: false },
    ]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('limits to a span with parameters, never by pasting the text in', async () => {
    q.mockResolvedValue([]);
    await cal.listHolidays({ from: '2025-12-01', to: "2025-12-31'; DROP TABLE x" });
    const [sql, params] = q.mock.calls[0];
    expect(sql).toMatch(/WHERE end_date >= \? AND start_date <= \?/);
    expect(sql).not.toMatch(/DROP/);
    expect(params).toEqual(['2025-12-01 00:00:00', '2025-12-31 23:59:59']);
  });
});

describe('writes', () => {
  it('creates a holiday for a company that exists', async () => {
    q1.mockResolvedValueOnce({ cdr: 12 });
    ex.mockResolvedValueOnce({ insertId: 106 });
    expect(await cal.createHoliday({ start_date: '2025-12-24 12:00:00', end_date: '2025-12-24 17:00:00', cdr: 12 })).toEqual({ id: 106 });
    expect(ex).toHaveBeenCalledWith('INSERT INTO `holiday` (start_date, end_date, cdr) VALUES (?, ?, ?)', ['2025-12-24 12:00:00', '2025-12-24 17:00:00', 12], 'pbx');
  });
  it('creates one for all companies without looking one up', async () => {
    ex.mockResolvedValueOnce({ insertId: 107 });
    await cal.createHoliday({ start_date: '2025-12-25 00:00:00', end_date: '2025-12-25 23:59:59', cdr: null });
    expect(q1).not.toHaveBeenCalled();
  });
  it('refuses a company that does not exist', async () => {
    q1.mockResolvedValueOnce(null);
    await expect(cal.createHoliday({ start_date: '2025-12-25 00:00:00', end_date: '2025-12-25 23:59:59', cdr: 55 })).rejects.toMatchObject({ status: 400 });
    expect(ex).not.toHaveBeenCalled();
  });
  it('updates, allowing an unchanged company that has since been removed', async () => {
    q1.mockResolvedValueOnce({ id: 5, cdr: 99, recording_id: null });
    ex.mockResolvedValueOnce({ affectedRows: 1 });
    await cal.updateHoliday(5, { start_date: '2025-12-25 08:00:00', end_date: '2025-12-25 12:00:00', cdr: 99 });
    expect(ex).toHaveBeenCalledWith('UPDATE `holiday` SET start_date = ?, end_date = ?, cdr = ? WHERE id = ?', ['2025-12-25 08:00:00', '2025-12-25 12:00:00', 99, 5], 'pbx');
  });
  it('404s an unknown holiday on update, delete and recording calls', async () => {
    q1.mockResolvedValue(null);
    const input = { start_date: '2025-12-25 00:00:00', end_date: '2025-12-25 23:59:59', cdr: null };
    await expect(cal.updateHoliday(9, input)).rejects.toMatchObject({ status: 404 });
    await expect(cal.deleteHoliday(9)).rejects.toMatchObject({ status: 404 });
    await expect(cal.clearRecording(9)).rejects.toMatchObject({ status: 404 });
    expect(ex).not.toHaveBeenCalled();
  });
  it('deletes the row and leaves its recording file alone', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snd-'));
    fs.writeFileSync(path.join(dir, '7.g722'), 'x');
    q1.mockResolvedValueOnce({ id: 5, start_date: '2025-12-25 00:00:00', recording_id: 7 });
    ex.mockResolvedValueOnce({ affectedRows: 1 });
    expect(await cal.deleteHoliday(5)).toEqual({ id: 5, start_date: '2025-12-25 00:00:00', recording_id: 7 });
    expect(ex).toHaveBeenCalledWith('DELETE FROM `holiday` WHERE id = ?', [5], 'pbx');
    expect(fs.existsSync(path.join(dir, '7.g722'))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('recordings', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snd-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('takes a new number above every holiday row and every numbered file, and never overwrites one', async () => {
    fs.writeFileSync(path.join(dir, '40.g722'), 'keep');
    fs.writeFileSync(path.join(dir, '41.wav'), 'keep');
    fs.writeFileSync(path.join(dir, 'welcome.wav'), 'keep');
    q1.mockResolvedValueOnce({ id: 5, recording_id: null }).mockResolvedValueOnce({ m: 12 });
    ex.mockResolvedValueOnce({ affectedRows: 1 });
    const r = await cal.setRecording(5, 'greeting.g722', g722(), dir);
    expect(r.recording_id).toBe(42);
    expect(fs.readFileSync(path.join(dir, '40.g722'), 'utf8')).toBe('keep');
    expect(fs.readFileSync(path.join(dir, '41.wav'), 'utf8')).toBe('keep');
    expect(fs.readFileSync(path.join(dir, '42.g722'))).toEqual(Buffer.alloc(800, 0x5a));
    expect(ex).toHaveBeenCalledWith('UPDATE `holiday` SET recording_id = ? WHERE id = ?', [42, 5], 'pbx');
    expect(fs.readdirSync(dir).filter((f) => f.includes('.tmp'))).toEqual([]);
  });
  it('starts at 1 in an empty folder and creates the folder', async () => {
    const sub = path.join(dir, 'custom');
    q1.mockResolvedValueOnce({ id: 5, recording_id: null }).mockResolvedValueOnce({ m: null });
    ex.mockResolvedValueOnce({ affectedRows: 1 });
    expect((await cal.setRecording(5, 'a.g722', g722(), sub)).recording_id).toBe(1);
    expect(fs.existsSync(path.join(sub, '1.g722'))).toBe(true);
  });
  it("replaces the holiday's own file in place", async () => {
    fs.writeFileSync(path.join(dir, '7.g722'), 'old');
    q1.mockResolvedValueOnce({ id: 5, recording_id: 7 }).mockResolvedValueOnce(null);
    ex.mockResolvedValueOnce({ affectedRows: 1 });
    expect((await cal.setRecording(5, 'new.g722', g722(), dir)).recording_id).toBe(7);
    expect(fs.readFileSync(path.join(dir, '7.g722'))).toEqual(Buffer.alloc(800, 0x5a));
  });
  it('keeps the uploaded extension, any format, and drops the holiday\'s own older file in another format', async () => {
    fs.writeFileSync(path.join(dir, '7.g722'), 'old');
    q1.mockResolvedValueOnce({ id: 5, recording_id: 7 }).mockResolvedValueOnce(null);
    ex.mockResolvedValueOnce({ affectedRows: 1 });
    await cal.setRecording(5, 'Holiday.WAV', g722(), dir);
    expect(fs.readdirSync(dir)).toEqual(['7.wav']);
  });
  it('leaves other formats alone when the number is new', async () => {
    fs.writeFileSync(path.join(dir, '3.wav'), 'x');
    q1.mockResolvedValueOnce({ id: 5, recording_id: null }).mockResolvedValueOnce({ m: 0 });
    ex.mockResolvedValueOnce({ affectedRows: 1 });
    expect((await cal.setRecording(5, 'a.ulaw', g722(), dir)).recording_id).toBe(4);
    expect(fs.readdirSync(dir).sort()).toEqual(['3.wav', '4.ulaw']);
  });
  it('does not overwrite a file another holiday also uses', async () => {
    fs.writeFileSync(path.join(dir, '7.g722'), 'shared');
    q1.mockResolvedValueOnce({ id: 5, recording_id: 7 }).mockResolvedValueOnce({ id: 6 }).mockResolvedValueOnce({ m: 7 });
    ex.mockResolvedValueOnce({ affectedRows: 1 });
    expect((await cal.setRecording(5, 'new.g722', g722(), dir)).recording_id).toBe(8);
    expect(fs.readFileSync(path.join(dir, '7.g722'), 'utf8')).toBe('shared');
  });
  it('rejects missing, oversize and unreadable uploads without touching the folder or the table', async () => {
    q1.mockResolvedValue({ id: 5, recording_id: null });
    await expect(cal.setRecording(5, 'a.g722', undefined, dir)).rejects.toMatchObject({ status: 400 });
    await expect(cal.setRecording(5, 'a.g722', '', dir)).rejects.toMatchObject({ status: 400 });
    await expect(cal.setRecording(5, 'a.g722', 'A'.repeat(7 * 1024 * 1024), dir)).rejects.toThrow(/larger than 5 MB/);
    await expect(cal.setRecording(5, 'noextension', g722(), dir)).rejects.toThrow(/needs an extension/);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(ex).not.toHaveBeenCalled();
  });
  it('detaches a recording without deleting the file', async () => {
    fs.writeFileSync(path.join(dir, '7.g722'), 'x');
    q1.mockResolvedValueOnce({ id: 5, recording_id: 7 });
    ex.mockResolvedValueOnce({ affectedRows: 1 });
    expect(await cal.clearRecording(5)).toEqual({ id: 5, recording_id: 7 });
    expect(ex).toHaveBeenCalledWith('UPDATE `holiday` SET recording_id = NULL WHERE id = ?', [5], 'pbx');
    expect(fs.existsSync(path.join(dir, '7.g722'))).toBe(true);
  });
});

describe('routes', () => {
  const ctl = new ProvisioningController();
  const req = (over: object) => ({ params: {}, query: {}, body: {}, headers: {}, ...over }) as never;

  it('maps bad input to 400s', async () => {
    await expect(ctl.createHoliday(req({ body: { start_date: 'x' } }))).rejects.toMatchObject({ status: 400 });
    await expect(ctl.updateHoliday(req({ params: { id: 'x' }, body: {} }))).rejects.toMatchObject({ status: 400 });
    await expect(ctl.uploadHolidayRecording(req({ params: { id: '0' }, body: {} }))).rejects.toMatchObject({ status: 400 });
  });
  it('lists companies for the picker', async () => {
    q.mockResolvedValueOnce([{ cdr: 12, company: 'Acme' }]);
    const res = (await ctl.getHolidayOptions()) as { data: cal.HolidayOptions };
    expect(res.data.companies).toEqual([{ cdr: 12, company: 'Acme' }]);
  });
});
