import { useCallback, useEffect, useMemo, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight, Loader2, Mic, Plus, Save, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { api, messageOf } from '../lib/api';
import { Alert, Dropdown, FileUpload, FormField, FormSection, Modal, Page, Toggle, useConfirm } from './ui';
import '../styles/calendar.css';

interface Holiday {
  id: number;
  start_date: string;
  end_date: string;
  cdr: number | null;
  company: string;
  known: boolean;
  recording_id: number | null;
  has_recording: boolean;
}
interface Options { companies: { cdr: number; company: string }[] }

const ALL = 'all';
const DAY_START = '00:00:00';
const DAY_END = '23:59:59';
const MAX_CHIPS = 3;

const pad = (n: number) => String(n).padStart(2, '0');
const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const datePart = (s: string) => s.slice(0, 10);
const timePart = (s: string) => s.slice(11, 19);
const isWholeDay = (h: Pick<Holiday, 'start_date' | 'end_date'>) => timePart(h.start_date) === DAY_START && timePart(h.end_date) === DAY_END;
/** 08:00:00 -> 08:00 */
const hm = (s: string) => timePart(s).slice(0, 5);
/** Browsers give HH:MM; the table wants HH:MM:SS, with a closing minute running to :59. */
const withSeconds = (v: string, end: boolean) => (v.length === 5 ? `${v}:${end ? '59' : '00'}` : v);

/** The 6 weeks (Sunday first) that show a month. */
function gridDays(month: Date): Date[] {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const start = new Date(first.getFullYear(), first.getMonth(), 1 - first.getDay());
  return Array.from({ length: 42 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onerror = () => reject(new Error('Could not read the file'));
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.readAsDataURL(file);
  });
}

/** Admin → Calendar: holidays on a month grid, each for one company or for all, with an optional greeting. */
export function CalendarPanel() {
  const { t, i18n } = useTranslation();
  const [confirm, confirmDialog] = useConfirm();
  const today = dayKey(new Date());

  const [month, setMonth] = useState(() => new Date(new Date().getFullYear(), new Date().getMonth(), 1));
  const [companyFilter, setCompanyFilter] = useState('');
  const [rows, setRows] = useState<Holiday[]>([]);
  const [options, setOptions] = useState<Options>({ companies: [] });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: 'success' | 'warning' | 'error'; text: string } | null>(null);

  const days = useMemo(() => gridDays(month), [month]);

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Holiday | null>(null);
  const [company, setCompany] = useState(ALL);
  const [allDay, setAllDay] = useState(true);
  const [startDate, setStartDate] = useState('');
  const [startTime, setStartTime] = useState('08:00');
  const [endDate, setEndDate] = useState('');
  const [endTime, setEndTime] = useState('17:00');
  const [file, setFile] = useState<File | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const from = `${dayKey(days[0])} ${DAY_START}`;
    const to = `${dayKey(days[days.length - 1])} ${DAY_END}`;
    try {
      const [list, opts] = await Promise.all([
        api<Holiday[]>(`/api/provisioning/holidays?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
        api<Options>('/api/provisioning/holiday-options'),
      ]);
      setRows(list);
      setOptions(opts);
    } catch (e) {
      setLoadError(messageOf(e, t('calendar.loadFailed', 'Could not load the calendar')));
    } finally {
      setLoading(false);
    }
  }, [days, t]);

  useEffect(() => { void load(); }, [load]);

  const shown = useMemo(
    () => rows.filter((h) => !companyFilter || h.cdr === null || String(h.cdr) === companyFilter),
    [rows, companyFilter],
  );
  const byDay = useMemo(() => {
    const map = new Map<string, Holiday[]>();
    for (const d of days) {
      const k = dayKey(d);
      const list = shown.filter((h) => datePart(h.start_date) <= k && k <= datePart(h.end_date));
      if (list.length) map.set(k, list);
    }
    return map;
  }, [days, shown]);

  const companyOptions = useMemo(
    () => [{ value: ALL, label: t('calendar.allCompanies', 'All companies') }, ...options.companies.map((c) => ({ value: String(c.cdr), label: c.company }))],
    [options, t],
  );
  const filterOptions = useMemo(
    () => [{ value: '', label: t('calendar.showEvery', 'Every company') }, ...options.companies.map((c) => ({ value: String(c.cdr), label: c.company }))],
    [options, t],
  );
  // A holiday whose company has since been removed still needs an entry to select.
  const formCompanyOptions = useMemo(
    () => (editing && editing.cdr !== null && !options.companies.some((c) => c.cdr === editing.cdr)
      ? [...companyOptions, { value: String(editing.cdr), label: `#${editing.cdr}` }]
      : companyOptions),
    [companyOptions, editing, options],
  );

  const monthTitle = month.toLocaleDateString(i18n.language || undefined, { month: 'long', year: 'numeric' });
  const weekdays = useMemo(
    () => days.slice(0, 7).map((d) => d.toLocaleDateString(i18n.language || undefined, { weekday: 'short' })),
    [days, i18n.language],
  );

  function openAdd(day: string) {
    setEditing(null);
    setCompany(companyFilter || ALL);
    setAllDay(true);
    setStartDate(day);
    setEndDate(day);
    setStartTime('08:00');
    setEndTime('17:00');
    setFile(null);
    setFormError(null);
    setModalOpen(true);
  }

  function openEdit(h: Holiday) {
    setEditing(h);
    setCompany(h.cdr === null ? ALL : String(h.cdr));
    const whole = isWholeDay(h);
    setAllDay(whole);
    setStartDate(datePart(h.start_date));
    setEndDate(datePart(h.end_date));
    setStartTime(whole ? '08:00' : hm(h.start_date));
    setEndTime(whole ? '17:00' : hm(h.end_date));
    setFile(null);
    setFormError(null);
    setModalOpen(true);
  }

  async function save(e?: React.FormEvent) {
    e?.preventDefault();
    setFormError(null);
    if (!startDate || !endDate) {
      setFormError(t('calendar.datesRequired', 'Choose a start and an end date.'));
      return;
    }
    const start = `${startDate} ${allDay ? DAY_START : withSeconds(startTime || '00:00', false)}`;
    const end = `${endDate} ${allDay ? DAY_END : withSeconds(endTime || '23:59', true)}`;
    if (end < start) {
      setFormError(t('calendar.endBeforeStart', 'The end cannot be before the start.'));
      return;
    }
    setSaving(true);
    let id = editing?.id ?? 0;
    try {
      const body = { start_date: start, end_date: end, cdr: company === ALL ? null : Number(company) };
      const res = editing
        ? await api<{ id: number }>(`/api/provisioning/holidays/${editing.id}`, { method: 'PUT', body })
        : await api<{ id: number }>('/api/provisioning/holidays', { method: 'POST', body });
      id = res.id ?? id;
    } catch (err) {
      setFormError(messageOf(err, t('calendar.saveFailed', 'Could not save the holiday')));
      setSaving(false);
      return;
    }
    let warning: string | null = null;
    if (file) {
      try {
        await api(`/api/provisioning/holidays/${id}/recording`, { method: 'POST', body: { filename: file.name, data: await readAsBase64(file) } });
      } catch (err) {
        warning = t('calendar.uploadFailed', 'The holiday was saved, but the recording was not: {{reason}}', { reason: messageOf(err, '') });
      }
    }
    setSaving(false);
    setModalOpen(false);
    setMessage(warning
      ? { tone: 'warning', text: warning }
      : { tone: 'success', text: editing ? t('calendar.updated', 'Holiday updated') : t('calendar.created', 'Holiday added') });
    await load();
  }

  async function removeHoliday() {
    if (!editing) return;
    const ok = await confirm({
      title: t('calendar.deleteTitle', 'Delete this holiday?'),
      message: t('calendar.deleteConfirm', 'Calls will no longer be treated as a holiday on these dates. Its recording file stays on the server.'),
      confirmLabel: t('common.delete', 'Delete'),
      cancelLabel: t('common.cancel', 'Cancel'),
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await api(`/api/provisioning/holidays/${editing.id}`, { method: 'DELETE' });
      setModalOpen(false);
      setMessage({ tone: 'success', text: t('calendar.deleted', 'Holiday deleted') });
      await load();
    } catch (err) {
      setFormError(messageOf(err, t('calendar.deleteFailed', 'Could not delete the holiday')));
    }
  }

  async function detachRecording() {
    if (!editing) return;
    const ok = await confirm({
      title: t('calendar.detachTitle', 'Remove the recording?'),
      message: t('calendar.detachConfirm', 'This holiday will no longer play it. The file stays on the server.'),
      confirmLabel: t('calendar.detach', 'Remove'),
      cancelLabel: t('common.cancel', 'Cancel'),
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await api(`/api/provisioning/holidays/${editing.id}/recording`, { method: 'DELETE' });
      setEditing({ ...editing, recording_id: null, has_recording: false });
      await load();
    } catch (err) {
      setFormError(messageOf(err, t('calendar.detachFailed', 'Could not remove the recording')));
    }
  }

  function chipText(h: Holiday): string {
    const who = h.cdr === null ? t('calendar.all', 'All') : h.company || `#${h.cdr}`;
    return isWholeDay(h) ? who : `${who} ${hm(h.start_date)}–${hm(h.end_date)}`;
  }

  return (
    <Page icon={CalendarDays} title={t('calendar.title', 'Calendar')} count={rows.length}
      actions={<button type="button" className="btn btn-primary" onClick={() => openAdd(today)}><Plus size={14} /> {t('calendar.add', 'Add holiday')}</button>}>
      {message && <Alert tone={message.tone} onDismiss={() => setMessage(null)}>{message.text}</Alert>}
      {loadError && <Alert tone="error">{loadError}</Alert>}

      <div className="cal-head">
        <button type="button" className="btn btn-icon" aria-label={t('calendar.prev', 'Previous month')} onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}><ChevronLeft size={16} /></button>
        <button type="button" className="btn btn-icon" aria-label={t('calendar.next', 'Next month')} onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}><ChevronRight size={16} /></button>
        <button type="button" className="btn" onClick={() => setMonth(new Date(new Date().getFullYear(), new Date().getMonth(), 1))}>{t('calendar.today', 'Today')}</button>
        <h2 className="cal-title" aria-live="polite">{monthTitle}</h2>
        {loading && <Loader2 size={14} className="spinner" />}
        <span className="u-flex-1" />
        <Dropdown value={companyFilter} onChange={setCompanyFilter} options={filterOptions} ariaLabel={t('calendar.filter', 'Show holidays for')} minWidth={180} />
      </div>

      <div className="cal-grid" role="grid" aria-label={monthTitle}>
        {weekdays.map((w, i) => <div key={i} className="cal-dow" role="columnheader">{w}</div>)}
        {days.map((d) => {
          const k = dayKey(d);
          const list = byDay.get(k) ?? [];
          const open = expanded === k;
          const visible = open ? list : list.slice(0, MAX_CHIPS);
          const cls = ['cal-day', d.getMonth() !== month.getMonth() && 'is-outside', k === today && 'is-today'].filter(Boolean).join(' ');
          return (
            <div key={k} className={cls} role="gridcell" data-day={k} tabIndex={0}
              aria-label={d.toLocaleDateString(i18n.language || undefined, { dateStyle: 'full' })}
              onClick={() => openAdd(k)}
              onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openAdd(k); } }}>
              <span className="cal-num">{d.getDate()}</span>
              {visible.map((h) => (
                <button key={h.id} type="button" className={`cal-chip ${h.cdr === null ? 'is-all' : 'is-company'}`} title={chipText(h)}
                  onClick={(e) => { e.stopPropagation(); openEdit(h); }}>
                  {h.has_recording && <Mic size={10} aria-label={t('calendar.hasRecording', 'Has a recording')} />} {chipText(h)}
                </button>
              ))}
              {list.length > MAX_CHIPS && (
                <button type="button" className="cal-more btn-ghost" onClick={(e) => { e.stopPropagation(); setExpanded(open ? null : k); }}>
                  {open ? t('calendar.less', 'Show less') : t('calendar.more', '+{{n}} more', { n: list.length - MAX_CHIPS })}
                </button>
              )}
            </div>
          );
        })}
      </div>

      <Modal open={modalOpen} onClose={() => !saving && setModalOpen(false)} icon={<CalendarDays size={16} />}
        title={editing ? t('calendar.editTitle', 'Edit holiday') : t('calendar.addTitle', 'Add a holiday')}
        footer={
          <>
            {editing && <button type="button" className="btn btn-ghost btn-danger" onClick={() => void removeHoliday()} disabled={saving}><Trash2 size={14} /> {t('common.delete', 'Delete')}</button>}
            <span className="u-flex-1" />
            <button type="button" className="btn" onClick={() => setModalOpen(false)} disabled={saving}>{t('common.cancel', 'Cancel')}</button>
            <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={saving}>
              {saving ? <Loader2 size={14} className="spinner" /> : editing ? <Save size={14} /> : <Plus size={14} />}
              {editing ? t('common.saveChanges', 'Save changes') : t('calendar.create', 'Add holiday')}
            </button>
          </>
        }>
        <form onSubmit={(e) => void save(e)} className="u-col u-gap-4">
          {formError && <Alert tone="error" onDismiss={() => setFormError(null)}>{formError}</Alert>}
          <FormSection title={t('calendar.section.when', 'Who and when')} first>
            <FormField label={t('calendar.field.company', 'Company')} htmlFor="cal-company">
              <Dropdown value={company} onChange={setCompany} options={formCompanyOptions} ariaLabel={t('calendar.field.company', 'Company')} />
            </FormField>
            <Toggle checked={allDay} onChange={setAllDay} label={t('calendar.allDay', 'All day')}
              description={t('calendar.allDayHint', 'Covers each day from 00:00:00 to 23:59:59.')} />
            <div className="cal-times">
              <FormField label={t('calendar.field.startDate', 'Start date')} htmlFor="cal-start-date" required>
                <input id="cal-start-date" type="date" className="form-input" value={startDate} onChange={(e) => { setStartDate(e.target.value); if (!endDate || endDate < e.target.value) setEndDate(e.target.value); }} />
              </FormField>
              {!allDay && (
                <FormField label={t('calendar.field.startTime', 'Start time')} htmlFor="cal-start-time">
                  <input id="cal-start-time" type="time" className="form-input" value={startTime} onChange={(e) => setStartTime(e.target.value)} />
                </FormField>
              )}
              <FormField label={t('calendar.field.endDate', 'End date')} htmlFor="cal-end-date" required>
                <input id="cal-end-date" type="date" className="form-input" value={endDate} min={startDate} onChange={(e) => setEndDate(e.target.value)} />
              </FormField>
              {!allDay && (
                <FormField label={t('calendar.field.endTime', 'End time')} htmlFor="cal-end-time">
                  <input id="cal-end-time" type="time" className="form-input" value={endTime} onChange={(e) => setEndTime(e.target.value)} />
                </FormField>
              )}
            </div>
          </FormSection>
          <FormSection title={t('calendar.section.recording', 'Recording')}>
            <div className="cal-rec">
              {editing?.recording_id != null && (
                <>
                  <span>{t('calendar.recordingN', 'Recording #{{n}}', { n: editing.recording_id })}</span>
                  {!editing.has_recording && <span className="u-fg-muted">{t('calendar.fileMissing', '(file not found on the server)')}</span>}
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void detachRecording()}><X size={14} /> {t('calendar.detach', 'Remove')}</button>
                </>
              )}
              <FileUpload onFile={setFile} accept="audio/*,.g722,.g729,.sln,.sln16,.ulaw,.alaw,.gsm,.wav"
                label={editing?.recording_id != null ? t('calendar.replace', 'Replace recording') : t('calendar.upload', 'Upload recording')} />
              {file && <span className="u-mono">{file.name}</span>}
            </div>
            <p className="u-text-xs u-fg-muted">{t('calendar.recordingHint', 'Saved on the server exactly as uploaded, as custom/<number> in the sounds folder. It is stored when you save.')}</p>
          </FormSection>
        </form>
      </Modal>
      {confirmDialog}
    </Page>
  );
}
