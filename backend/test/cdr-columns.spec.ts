const queryOne = jest.fn();
const query = jest.fn();
jest.mock('../src/db/pool', () => ({
  ...jest.requireActual('../src/db/pool'),
  queryOne: (...a: unknown[]) => queryOne(...a),
  query: (...a: unknown[]) => query(...a),
  keysetPage: jest.fn(async (...a: unknown[]) => ({ args: a, items: [], next_cursor: null })),
}));

import { recordingColumn, recordingColumnName } from '../src/db/cdr-columns';
import { getCdrRecordingfile, getCallLegs, getRecordingsFromDb } from '../src/db/manager/call-log';
import { keysetPage } from '../src/db/pool';
import { renderRecordingConf } from '../src/services/dialplan';

afterEach(() => { delete process.env.CDR_RECORDING_COLUMN; jest.clearAllMocks(); });

describe('CDR_RECORDING_COLUMN', () => {
  it('defaults to recordingfile', () => {
    expect(recordingColumnName()).toBe('recordingfile');
    expect(recordingColumn()).toBe('`recordingfile`');
  });
  it('takes another column name from .env', () => {
    process.env.CDR_RECORDING_COLUMN = ' recording ';
    expect(recordingColumnName()).toBe('recording');
    expect(recordingColumn()).toBe('`recording`');
  });
  it('refuses anything that is not a plain identifier', () => {
    for (const bad of ['rec; DROP TABLE cdr', 'a b', '`x`', '1abc', 'a-b']) {
      process.env.CDR_RECORDING_COLUMN = bad;
      expect(() => recordingColumn()).toThrow(/not a valid column name/);
    }
  });
});

describe('the recording column in the CDR queries', () => {
  it('looks a call up by the configured column and still answers as recordingfile', async () => {
    process.env.CDR_RECORDING_COLUMN = 'recording';
    queryOne.mockResolvedValueOnce({ recordingfile: '2026/12/21/a.wav' });
    expect(await getCdrRecordingfile('1.1')).toBe('2026/12/21/a.wav');
    const sql = String(queryOne.mock.calls[0][0]);
    expect(sql).toContain('c.`recording`');
    expect(sql).toContain('o.`recording`');
    expect(sql).not.toMatch(/recordingfile`?,/);
    expect(sql).toMatch(/AS recordingfile/);
  });
  it('finds the call of a recording file by the configured column', async () => {
    process.env.CDR_RECORDING_COLUMN = 'recording';
    queryOne.mockResolvedValueOnce(null);
    await getCallLegs({ recordingfile: 'x/a.wav' });
    expect(String(queryOne.mock.calls[0][0])).toContain('`recording` = ?');
  });
  it('lists the Recordings page from the configured column', async () => {
    process.env.CDR_RECORDING_COLUMN = 'recording';
    await getRecordingsFromDb({});
    const args = (keysetPage as jest.Mock).mock.calls[0];
    expect(args[1]).toContain('`recording` AS recordingfile');
    expect(String(args[3])).toContain('`recording` IS NOT NULL');
  });
  it('keeps recordingfile when nothing is configured', async () => {
    queryOne.mockResolvedValueOnce(null);
    await getCdrRecordingfile('1.1');
    expect(String(queryOne.mock.calls[0][0])).toContain('c.`recordingfile`');
  });
});

describe('the recording dialplan', () => {
  it('writes the file name to the configured CDR field, recordingfile by default', () => {
    expect(renderRecordingConf({ format: 'wav', vad: false })).toContain('Set(CDR(recordingfile)=${OPDESK_BASE}.wav)');
    process.env.CDR_RECORDING_COLUMN = 'recording';
    const text = renderRecordingConf({ format: 'wav', vad: false });
    expect(text).toContain('Set(CDR(recording)=${OPDESK_BASE}.wav)');
    expect(text).not.toContain('__RECCOL__');
  });
});
