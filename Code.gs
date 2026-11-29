/**
 * REGISTRO INTERVENTI - backend Google Apps Script
 * Calendario TPC (sola lettura) + archivio Google Sheets + PWA
 *
 * Novità di questa versione:
 * - ogni 10 minuti fotografa gli appuntamenti di oggi e dei prossimi giorni;
 * - se il gestore cancella o sposta un appuntamento, la riga resta nel foglio
 *   con lo stato "Non più presente nel calendario" / "Spostato al gg/mm";
 * - l'app riceve anche gli appuntamenti rimossi (finché non li convalidi)
 *   e quelli dei giorni scorsi rimasti "in sospeso".
 *
 * NON pubblicare questo file su GitHub con gli ID reali.
 */

const CONFIG = {
  CALENDAR_ID: '9u38b72vhm50kmpc60fqa45dl9m8l1id@import.calendar.google.com',
  TIME_ZONE: 'Europe/Rome',
  SPREADSHEET_ID: '1Un9kkc7WlDuEl5YMAH9he6bnJR-yG9CODtpf5NgvuyA',
  EVENTS_SHEET: 'Rilevazioni calendario',
  LOG_SHEET: 'Registro interventi',
  FIRST_HOUR: 5,        // la scansione automatica lavora da quest'ora...
  LAST_HOUR: 22,        // ...fino alle 22:59
  LOOKAHEAD_DAYS: 7,    // quanti giorni futuri fotografare
  PENDING_DAYS: 5,      // per quanti giorni un appuntamento non convalidato resta "in sospeso"
  SCAN_MINUTES: 10      // frequenza del controllo automatico (1, 5, 10, 15 o 30)
};

const STATUS_LIVE = 'Rilevato';
const STATUS_REMOVED = 'Non più presente nel calendario';
const STATUS_MOVED = 'Spostato al ';


/**
 * DA ESEGUIRE UNA VOLTA SOLA dopo aver incollato questa versione:
 * sostituisce il vecchio controllo orario con uno ogni 10 minuti.
 */
function installaTriggerCalendario() {
  ScriptApp.getProjectTriggers().forEach(trigger => {
    if (trigger.getHandlerFunction() === 'scanCalendarToday') {
      ScriptApp.deleteTrigger(trigger);
    }
  });

  ScriptApp.newTrigger('scanCalendarToday')
    .timeBased()
    .everyMinutes(CONFIG.SCAN_MINUTES)
    .create();

  Logger.log('Controllo automatico attivo ogni ' + CONFIG.SCAN_MINUTES + ' minuti.');
}


/**
 * CREA UNA CHIAVE PRIVATA PER LA PWA.
 * Non eseguire nuovamente: il token è già configurato.
 */
function creaTokenPwa() {
  const props = PropertiesService.getScriptProperties();
  let token = props.getProperty('PWA_API_TOKEN');

  if (!token) {
    token = Utilities.getUuid() + Utilities.getUuid();
    props.setProperty('PWA_API_TOKEN', token);
  }

  Logger.log('CHIAVE PRIVATA PWA:');
  Logger.log(token);
}


/**
 * ENDPOINT PWA.
 *
 * Azioni: ping, today, sync, save, history
 *
 * today e sync restituiscono:
 * events         = appuntamenti di oggi (anche quelli rimossi/spostati dal gestore)
 * pending        = appuntamenti dei giorni scorsi non ancora convalidati
 * tomorrowEvents = appuntamenti di domani ancora presenti nel calendario
 * warning        = eventuale problema di lettura del calendario
 */
function doGet(e) {
  const params = (e && e.parameter) ? e.parameter : {};
  const callback = params.callback || '';

  try {
    const token = PropertiesService.getScriptProperties()
      .getProperty('PWA_API_TOKEN');

    if (!token || params.token !== token) {
      throw new Error('Accesso non autorizzato.');
    }

    const action = params.action || '';

    if (action === 'ping') {
      return outputPwa_({ ok: true, message: 'Collegamento attivo' }, callback);
    }

    if (action === 'today' || action === 'sync') {
      let warning = '';

      try {
        captureCalendar_();
      } catch (err) {
        // Se il calendario non risponde, l'app riceve comunque
        // quello che era già stato fotografato nel foglio.
        warning = String(err.message || err);
      }

      const agenda = getAgenda_();

      return outputPwa_({
        ok: true,
        today: agenda.today,
        events: agenda.events,
        pending: agenda.pending,
        tomorrowEvents: agenda.tomorrowEvents,
        warning: warning
      }, callback);
    }

    if (action === 'save') {
      if (!params.payload) {
        throw new Error('Dati intervento mancanti.');
      }

      const record = JSON.parse(params.payload);
      saveIntervention_(record);

      return outputPwa_({
        ok: true,
        message: 'Intervento archiviato',
        id: record.id
      }, callback);
    }

    if (action === 'history') {
      return outputPwa_({ ok: true, records: getHistory_() }, callback);
    }

    throw new Error('Azione non riconosciuta.');

  } catch (error) {
    return outputPwa_({
      ok: false,
      error: String(error.message || error)
    }, callback);
  }
}


/**
 * RISPOSTA JSON / JSONP.
 */
function outputPwa_(data, callback) {
  const json = JSON.stringify(data);

  if (callback && /^[A-Za-z_$][\w$]*$/.test(callback)) {
    return ContentService
      .createTextOutput(callback + '(' + json + ');')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }

  return ContentService
    .createTextOutput(json)
    .setMimeType(ContentService.MimeType.JSON);
}


/**
 * CONTROLLO AUTOMATICO (trigger).
 */
function scanCalendarToday() {
  const hour = Number(
    Utilities.formatDate(new Date(), CONFIG.TIME_ZONE, 'H')
  );

  if (hour < CONFIG.FIRST_HOUR || hour > CONFIG.LAST_HOUR) {
    return;
  }

  captureCalendar_();
}


/**
 * FOTOGRAFIA DEL CALENDARIO.
 * Una sola scansione alla volta (trigger e app non si pestano i piedi).
 */
function captureCalendar_() {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);

  try {
    captureCalendarLocked_();
  } finally {
    lock.releaseLock();
  }
}


/**
 * Legge il calendario da oggi a oggi + LOOKAHEAD_DAYS e aggiorna il foglio:
 * - eventi nuovi: aggiunge una riga;
 * - eventi cambiati: aggiorna titolo, descrizione e orari;
 * - eventi spariti: NON cancella la riga, cambia lo stato
 *   ("Spostato al gg/mm" se lo stesso evento è comparso in un altro giorno,
 *    altrimenti "Non più presente nel calendario").
 * I giorni passati non vengono mai toccati.
 */
function captureCalendarLocked_() {
  const now = new Date();
  const todayKey = dateKey_(now);
  const lastKey = addDays_(todayKey, CONFIG.LOOKAHEAD_DAYS);

  const calendar = CalendarApp.getCalendarById(CONFIG.CALENDAR_ID);

  if (!calendar) {
    throw new Error('Calendario TPC non accessibile.');
  }

  const events = calendar.getEvents(
    parseDay_(todayKey),
    parseDay_(addDays_(lastKey, 1))
  );

  const ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  const sheet = ss.getSheetByName(CONFIG.EVENTS_SHEET);

  if (!sheet) {
    throw new Error('Scheda rilevazioni calendario non trovata.');
  }

  const tz = ss.getSpreadsheetTimeZone();

  // 1) Eventi attualmente presenti nel calendario
  const liveByKey = new Map();      // 'data|id' -> evento
  const liveDatesById = new Map();  // id -> date in cui compare (solo eventi non ricorrenti)

  events.forEach(ev => {
    let day = dateKey_(ev.getStartTime());

    if (day < todayKey) day = todayKey;   // evento iniziato prima di oggi
    if (day > lastKey) return;

    const id = String(ev.getId());

    liveByKey.set(day + '|' + id, {
      date: day,
      id: id,
      title: ev.getTitle() || '',
      description: ev.getDescription() || '',
      start: ev.getStartTime(),
      end: ev.getEndTime()
    });

    if (!ev.isRecurringEvent()) {
      if (!liveDatesById.has(id)) liveDatesById.set(id, []);
      liveDatesById.get(id).push(day);
    }
  });

  // 2) Righe già presenti nel foglio per questa finestra di giorni
  const lastRow = sheet.getLastRow();
  const saved = lastRow > 1
    ? sheet.getRange(2, 1, lastRow - 1, 8).getValues()
    : [];

  const existing = new Map();       // 'data|id' -> { row, date, values }

  saved.forEach((values, index) => {
    const day = normDate_(values[1], tz);

    if (day < todayKey || day > lastKey) return;

    existing.set(day + '|' + String(values[2]), {
      row: index + 2,
      date: day,
      values: values
    });
  });

  const capturedAt = Utilities.formatDate(
    now,
    CONFIG.TIME_ZONE,
    "yyyy-MM-dd'T'HH:mm:ss"
  );

  // 3) Nuovi eventi e eventi modificati
  const newRows = [];

  liveByKey.forEach((ev, key) => {
    const ex = existing.get(key);

    if (!ex) {
      newRows.push([
        capturedAt, ev.date, ev.id, ev.title,
        ev.description, ev.start, ev.end, STATUS_LIVE
      ]);
      return;
    }

    const v = ex.values;
    const unchanged =
      String(v[3]) === ev.title &&
      String(v[4]) === ev.description &&
      sameTime_(v[5], ev.start) &&
      sameTime_(v[6], ev.end) &&
      String(v[7]) === STATUS_LIVE;

    if (!unchanged) {
      sheet.getRange(ex.row, 4, 1, 5).setValues([[
        ev.title, ev.description, ev.start, ev.end, STATUS_LIVE
      ]]);
    }
  });

  // 4) Eventi spariti: la riga resta, cambia solo lo stato
  existing.forEach((ex, key) => {
    if (liveByKey.has(key)) return;

    const id = String(ex.values[2]);
    const otherDays = (liveDatesById.get(id) || [])
      .filter(d => d !== ex.date)
      .sort();

    const status = otherDays.length
      ? STATUS_MOVED + dayLabel_(otherDays[0])
      : STATUS_REMOVED;

    if (String(ex.values[7]) !== status) {
      sheet.getRange(ex.row, 8).setValue(status);
    }
  });

  if (newRows.length) {
    sheet
      .getRange(sheet.getLastRow() + 1, 1, newRows.length, 8)
      .setValues(newRows);
  }

  Logger.log(
    'Scansione ' + todayKey + ' → ' + lastKey +
    ': eventi ' + liveByKey.size +
    ', nuovi ' + newRows.length
  );
}


/**
 * AGENDA PER L'APP, costruita dal foglio (non dal calendario in diretta).
 * Gli appuntamenti già convalidati nel Registro interventi non compaiono.
 */
function getAgenda_() {
  const ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  const tz = ss.getSpreadsheetTimeZone();

  const todayKey = dateKey_(new Date());
  const tomorrowKey = addDays_(todayKey, 1);
  const fromKey = addDays_(todayKey, -CONFIG.PENDING_DAYS);

  // Interventi già archiviati: chiave 'data|cal-<id evento>'
  const archived = new Set();
  const logSheet = ss.getSheetByName(CONFIG.LOG_SHEET);

  if (logSheet && logSheet.getLastRow() > 1) {
    logSheet
      .getRange(2, 1, logSheet.getLastRow() - 1, 7)
      .getValues()
      .forEach(row => {
        if (row[6] !== '') {
          archived.add(normDate_(row[0], tz) + '|' + String(row[6]));
        }
      });
  }

  // Rilevazioni degli ultimi giorni e di domani (se ci sono doppioni vale l'ultima riga)
  const byKey = new Map();
  const evSheet = ss.getSheetByName(CONFIG.EVENTS_SHEET);

  if (evSheet && evSheet.getLastRow() > 1) {
    evSheet
      .getRange(2, 1, evSheet.getLastRow() - 1, 8)
      .getValues()
      .forEach(row => {
        const day = normDate_(row[1], tz);

        if (day < fromKey || day > tomorrowKey) return;

        byKey.set(day + '|' + String(row[2]), {
          id: String(row[2]),
          date: day,
          title: String(row[3] || ''),
          description: String(row[4] || ''),
          start: row[5],
          end: row[6],
          status: String(row[7] || STATUS_LIVE)
        });
      });
  }

  const agenda = { today: todayKey, events: [], pending: [], tomorrowEvents: [] };

  byKey.forEach(e => {
    const live = e.status === STATUS_LIVE;

    const item = {
      id: e.id,
      date: e.date,
      client: e.title || 'Appuntamento senza titolo',
      description: e.description,
      start: e.start,
      end: e.end,
      status: e.status,
      removed: !live,
      source: 'calendar'
    };

    if (e.date === tomorrowKey) {
      if (live) agenda.tomorrowEvents.push(item);
      return;
    }

    if (archived.has(e.date + '|cal-' + e.id)) return;

    if (e.date === todayKey) agenda.events.push(item);
    else if (e.date < todayKey) agenda.pending.push(item);
  });

  const byTime = (a, b) => timeValue_(a.start) - timeValue_(b.start);

  agenda.events.sort(byTime);
  agenda.tomorrowEvents.sort(byTime);
  agenda.pending.sort((a, b) =>
    a.date.localeCompare(b.date) || byTime(a, b)
  );

  return agenda;
}


/**
 * SALVA O AGGIORNA UN INTERVENTO CONFERMATO.
 * L'intervento è identificato da ID + data.
 */
function saveIntervention_(record) {
  if (!record || !record.id) {
    throw new Error('ID intervento mancante.');
  }

  if (!record.client || !String(record.client).trim()) {
    throw new Error('Nome cliente mancante.');
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(record.date || '')) {
    throw new Error('Data non valida.');
  }

  const allowedOutcomes = [
    'Effettuato',
    'Saltato',
    'Solo promemoria / non assegnato'
  ];

  if (!allowedOutcomes.includes(record.outcome)) {
    throw new Error('Esito non valido.');
  }

  const types = Array.isArray(record.types) ? record.types : [];

  const ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  const sheet = ss.getSheetByName(CONFIG.LOG_SHEET);

  if (!sheet) {
    throw new Error('Scheda registro non trovata.');
  }

  const tz = ss.getSpreadsheetTimeZone();
  const id = String(record.id);

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);

  try {
    ensureHeaders_(sheet, [
      'Data', 'Cliente', 'Tipi di lavoro', 'Esito', 'Nota',
      'Aggiornato il', 'ID intervento', 'Descrizione Altro'
    ]);

    let targetRow = 0;

    if (sheet.getLastRow() > 1) {
      const rows = sheet
        .getRange(2, 1, sheet.getLastRow() - 1, 7)
        .getValues();

      for (let i = 0; i < rows.length; i++) {
        if (String(rows[i][6]) === id && normDate_(rows[i][0], tz) === record.date) {
          targetRow = i + 2;
          break;
        }
      }
    }

    if (!targetRow) {
      targetRow = sheet.getLastRow() + 1;
    }

    const updatedAt = Utilities.formatDate(
      new Date(),
      CONFIG.TIME_ZONE,
      "yyyy-MM-dd'T'HH:mm:ss"
    );

    sheet.getRange(targetRow, 1, 1, 8).setValues([[
      record.date,
      String(record.client).trim(),
      types.join(', '),
      record.outcome,
      String(record.note || '').slice(0, 1000),
      updatedAt,
      id,
      String(record.other || '').slice(0, 160)
    ]]);
  } finally {
    lock.releaseLock();
  }
}


/**
 * RESTITUISCE LO STORICO DEGLI INTERVENTI.
 */
function getHistory_() {
  const ss = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  const sheet = ss.getSheetByName(CONFIG.LOG_SHEET);

  if (!sheet || sheet.getLastRow() < 2) {
    return [];
  }

  const tz = ss.getSpreadsheetTimeZone();
  const count = sheet.getLastRow() - 1;

  const display = sheet.getRange(2, 1, count, 8).getDisplayValues();
  const raw = sheet.getRange(2, 1, count, 1).getValues();

  return display
    .map((row, i) => ({
      date: normDate_(raw[i][0], tz),
      client: row[1],
      types: row[2],
      outcome: row[3],
      note: row[4],
      updatedAt: row[5],
      id: row[6],
      other: row[7]
    }))
    .filter(r => r.id !== '')
    .reverse();
}


/**
 * AGGIUNGE EVENTUALI INTESTAZIONI MANCANTI
 * SENZA CANCELLARE I DATI ESISTENTI.
 */
function ensureHeaders_(sheet, headers) {
  const current = sheet
    .getRange(1, 1, 1, headers.length)
    .getDisplayValues()[0];

  headers.forEach((header, index) => {
    if (!current[index]) {
      sheet.getRange(1, index + 1).setValue(header);
    }
  });

  sheet.setFrozenRows(1);
}


/* ---------- Utilità per le date ---------- */

// Data (yyyy-MM-dd) nel fuso Europe/Rome
function dateKey_(date) {
  return Utilities.formatDate(date, CONFIG.TIME_ZONE, 'yyyy-MM-dd');
}

// Mezzanotte di quel giorno nel fuso Europe/Rome
function parseDay_(key) {
  return Utilities.parseDate(key + ' 00:00:00', CONFIG.TIME_ZONE, 'yyyy-MM-dd HH:mm:ss');
}

// Somma giorni a una data yyyy-MM-dd
function addDays_(key, n) {
  const p = key.split('-').map(Number);
  const d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + n, 12, 0, 0));
  return Utilities.formatDate(d, 'UTC', 'yyyy-MM-dd');
}

// Etichetta breve: 2026-12-03 -> 03/12
function dayLabel_(key) {
  return key.slice(8, 10) + '/' + key.slice(5, 7);
}

// Il foglio può trasformare "2026-11-29" in una vera data: qui si riporta sempre a yyyy-MM-dd
function normDate_(value, tz) {
  if (value instanceof Date) {
    return Utilities.formatDate(value, tz || CONFIG.TIME_ZONE, 'yyyy-MM-dd');
  }

  const s = String(value || '').trim();
  let m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];

  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) {
    return m[3] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[1]).slice(-2);
  }

  return s;
}

function sameTime_(a, b) {
  return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
}

function timeValue_(v) {
  return v instanceof Date ? v.getTime() : 0;
}
