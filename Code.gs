/**
 * Gmail → Yahoo backup. Google Apps Script: runs on Google's servers, free, stores no passwords.
 *
 * Gmail's own auto-forwarding keeps the original sender, so Yahoo refuses mail from senders that don't
 * sign with DKIM (550 5.7.9). Here each message is re-sent *by this Gmail account*, which gmail.com
 * signs, so Yahoo accepts it whoever wrote the original.
 *
 * Each copy carries a From/To/Cc/Bcc/Date block (Apps Script's forward() drops these), the original text,
 * its attachments, and the untouched original as original.eml.
 *
 * Guarantees:
 *  - a message gets DONE_LABEL only after Gmail accepted its copy for sending;
 *  - anything without that label is retried on the next run (every 10 minutes);
 *  - anything failing MAX_ATTEMPTS runs in a row gets FAILED_LABEL and is listed in the weekly report.
 * The worst case is a duplicate copy in Yahoo, never a silent gap.
 */

// ---- settings ----
// Your Yahoo address is kept in Project Settings → Script properties, not here, so updating this file never touches it.
const YAHOO = PropertiesService.getScriptProperties().getProperty('YAHOO') || '';
const yahooProblem = me =>
  !YAHOO ? 'Add your Yahoo address: Project Settings (gear icon) → Script properties → Add script property. ' +
    'Property: YAHOO, Value: your Yahoo address. Save, then run install.' :
  !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(YAHOO) ? `The YAHOO script property "${YAHOO}" is not an email address` :
  YAHOO.toLowerCase() === String(me).toLowerCase() ? 'YAHOO must be a different address from this Gmail' : null;
const BACKFILL_DAYS = 0;   // also back up mail from this many days before install; each email uses 1 of ~100 daily sends
const TAG = '[Gmail backup] ';
const DONE_LABEL = 'yahoo-backup';
const FAILED_LABEL = 'yahoo-backup-failed';

const MAX_ATTEMPTS = 3;                  // failing 3 runs in a row (30 min) is treated as permanent
const RESERVE = 1;                       // daily sends kept back for the weekly report
const TIME_BUDGET_MS = 4.5 * 60 * 1000;  // Google stops a run at 6 min; stop early so no send is cut off half-way
const MAX_ATTACH = 25 * 1024 * 1024;     // Apps Script's documented cap on attachments per email
const MAX_GLITCHES = 6;                  // 6 runs = 1 hour of temporary Google errors before you're told
const TEMPORARY = /server error|service error|service unavailable|try again|timed? ?out|backend error|internal error|rate limit|too many simultaneous|empty response|address unavailable/i;
const LABEL_GONE = `The "${DONE_LABEL}" or "${FAILED_LABEL}" label was deleted. Backup stopped so it doesn't ` +
  're-send every email. To start over on purpose: run startOver(), then install().';

const props = PropertiesService.getScriptProperties();
const q = name => name.replace(/[\s/]+/g, '-');                  // Gmail search spells label spaces and "/" as "-"
const truncate = (s, n) => Array.from(s).slice(0, n).join('');  // by character, so an emoji isn't cut in half
const esc = s => String(s).replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]);

/** Run once by hand. Safe to run again: it never moves the start date forward or recreates labels. */
function install() {
  const me = Session.getEffectiveUser().getEmail();
  if (yahooProblem(me)) throw new Error(yahooProblem(me));
  const fwd = forwardingToYahoo();
  if (fwd) throw new Error(`Turn off Gmail's own forwarding first (${fwd}), or every email reaches Yahoo twice`);

  const p = props.getProperties();
  if (p.done && (!labelName(p.done) || !labelName(p.failed))) throw new Error(LABEL_GONE);
  const start = Math.floor(Date.now() / 1000) - BACKFILL_DAYS * 86400;
  const done = p.done || labelIdFor(DONE_LABEL);
  // it's the script's memory on every backed-up email, so keep it out of the inbox list and sidebar
  Gmail.Users.Labels.patch({labelListVisibility: 'labelHide', messageListVisibility: 'hide'}, 'me', done);
  props.setProperties({
    me,
    done,                                       // stored by ID, so renaming the label is harmless
    failed: p.failed || labelIdFor(FAILED_LABEL),
    start: String(Math.min(Number(p.start) || Infinity, start)),
  });
  uninstall();
  ScriptApp.newTrigger('backup').timeBased().everyMinutes(10).create();
  ScriptApp.newTrigger('report').timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(9).create();
  backup();
}

/** Stops the backup. Labels and the copies already in Yahoo stay. */
function uninstall() {
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
}

/** Forget all state. Only for starting over after the labels were deleted; then run install(). */
function startOver() {
  uninstall();
  props.deleteAllProperties();
  if (YAHOO) props.setProperty('YAHOO', YAHOO);   // that's a setting, not state
}

/**
 * The 10-minute trigger. A temporary Google error is simply retried by the next run, so it's only logged;
 * Google's failure email is kept for errors that need you, or that keep coming for MAX_GLITCHES runs in a row.
 */
function backup() {   // Google passes the trigger an event object, so the time budget is set here, not taken from it
  try {
    if (runLocked(TIME_BUDGET_MS)) props.deleteProperty('glitches');
  } catch (e) {
    const n = Number(props.getProperty('glitches') || 0) + 1;
    if (!TEMPORARY.test(e.message) || n >= MAX_GLITCHES) throw e;
    props.setProperty('glitches', String(n));
    console.warn(`Temporary Google error (${n} in a row), the next run retries: ${e.message}`);
  }
}

/** Returns false when another run holds the lock. Add-on clicks pass a short budget: Google cuts them off at 30 s. */
function runLocked(budgetMs) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(0)) return false;   // the previous run is still going
  try {
    run(budgetMs);
    return true;
  } finally {
    lock.releaseLock();
  }
}

/** Settings plus current label names; throws when not installed or a label was deleted. */
function ready() {
  const p = props.getProperties();
  if (yahooProblem(p.me)) throw new Error(yahooProblem(p.me));   // never send to, or mark failed for, a bad address
  if (!p.done) throw new Error('Not set up yet: run install() first.');
  p.doneName = labelName(p.done);
  p.failedName = labelName(p.failed);
  if (!p.doneName || !p.failedName) throw new Error(LABEL_GONE);
  return p;
}

function run(budgetMs) {
  const t0 = Date.now();
  const p = ready();

  // Yahoo can still refuse a copy after Gmail sent it; the bounce in Gmail is the only trace.
  for (const id of listIds(`after:${p.start} from:mailer-daemon "${YAHOO}" -label:${q(p.failedName)}`)) {
    label(id, p.failed);
    bump('stat_bounced');
    note(`Yahoo bounced a backup copy; open the "${p.failedName}" label in Gmail to see which.`);
  }

  for (const id of listIds(pendingQuery(p.start, p.doneName, p.failedName)).reverse()) {   // oldest first
    if (Date.now() - t0 > budgetMs || MailApp.getRemainingDailyQuota() <= RESERVE) break;  // rest: next run
    if (processMessage(id, p) === 'quota') break;   // daily send quota used up: carries on tomorrow
  }
  trashOwnCopies(p);
  props.setProperty('last_run', new Date().toISOString());
}

/** Backs up one message and labels it. Returns 'quota' when today's sends are used up. */
function processMessage(id, p) {
  let sent = false;
  try {
    const msg = GmailApp.getMessageById(id);
    if (!isOwnCopy(msg, p.me)) {
      sendCopy(msg);
      sent = true;
    }
  } catch (e) {
    if (/too many times/i.test(e.message)) return 'quota';
    recordFailure(id, e, p.failed);
    return 'failed';
  }
  label(id, p.done);
  props.deleteProperty('try_' + id);
  if (sent) bump('stat_sent');
  return sent ? 'sent' : 'own-copy';
}

/**
 * Sends the backup copy. When it's too big for Gmail, drops original.eml first, then the attachments
 * (listing their names), so who/when/text always get through; such partial copies go in the weekly report.
 */
function sendCopy(msg) {
  const files = msg.getAttachments({includeInlineImages: true, includeAttachments: true});
  const filesSize = files.reduce((n, f) => n + f.getSize(), 0);
  const eml = Utilities.newBlob(msg.getRawContent(), 'message/rfc822', 'original.eml');
  const list = files.map(f => `${f.getName()} (${(f.getSize() / 1048576).toFixed(1)} MB)`).join(', ');
  const tiers = [
    [files.concat(eml), filesSize + eml.getBytes().length, ''],
    [files, filesSize, 'original.eml (too big to send)'],
    [[], 0, `attachments, too big to send: ${list}`],
  ].filter(([, size]) => size <= MAX_ATTACH);

  const subject = truncate(TAG + (msg.getSubject() || '(no subject)'), 250);
  const html = msg.getBody();
  const original = /<[a-z!][^>]*>/i.test(html) ? html : `<pre style="white-space:pre-wrap">${esc(msg.getPlainBody())}</pre>`;
  for (const [i, [attachments, , left]] of tiers.entries()) {
    const fields = [['From', msg.getFrom()], ['To', msg.getTo()], ['Cc', msg.getCc()], ['Bcc', msg.getBcc()],
      ['Reply-To', msg.getReplyTo()], ['Date', String(msg.getDate())], ['Subject', msg.getSubject()],
      ['Left out', left]].filter(([, v]) => v);
    try {
      GmailApp.sendEmail(YAHOO, subject, fields.map(([k, v]) => `${k}: ${v}`).join('\n') + '\n\n' + msg.getPlainBody(), {
        attachments,
        htmlBody: '<table style="font:13px sans-serif">' +
          fields.map(([k, v]) => `<tr><td style="padding-right:8px"><b>${k}</b></td><td>${esc(v)}</td></tr>`).join('') +
          '</table><hr>' + original,
      });
    } catch (e) {
      if (i === tiers.length - 1 || !/size|limit|large/i.test(e.message)) throw e;   // only size errors step down
      continue;
    }
    if (left) {
      bump('stat_partial');
      note(`Backed up without ${left}: "${msg.getSubject()}"`);
    }
    return;
  }
}

/** Each copy also lands in Sent; it's already in Yahoo, so it only clutters Gmail. */
function trashOwnCopies(p) {
  for (const id of listIds(`in:sent -in:trash to:${YAHOO} subject:"Gmail backup"`)) {
    try {
      if (!isOwnCopy(GmailApp.getMessageById(id), p.me)) continue;
      Gmail.Users.Messages.trash('me', id);   // Trash, not delete: 30 days to undo
      label(id, p.done);                      // so it never counts as waiting
    } catch (e) {
      console.error(`could not move copy ${id} to Trash, retrying next run: ${e.message}`);
    }
  }
}

/** Weekly email to this Gmail account. Subject starts with "⚠ PROBLEM" when anything needs you. */
function report() {
  const lock = LockService.getScriptLock();
  lock.tryLock(4 * 60 * 1000);   // let a running backup finish, so its counts aren't reset mid-run
  try {
    const p = props.getProperties();
    const lines = [
      `Backed up since last report: ${p.stat_sent || 0}`,
      `Backed up without some parts (too big): ${p.stat_partial || 0}`,
      `Failed (label "${FAILED_LABEL}"): ${p.stat_failed || 0}`,
      `Bounced by Yahoo: ${p.stat_bounced || 0}`,
      `Last run: ${p.last_run || 'never'}`,
    ];
    const problems = [];
    if (yahooProblem(p.me)) problems.push(yahooProblem(p.me));
    if (Number(p.stat_failed) || Number(p.stat_bounced) || Number(p.stat_partial)) {
      problems.push('Some emails were not fully backed up; details below.');
    }
    if (!p.last_run || Date.now() - Date.parse(p.last_run) > 86400000) problems.push('Backup has not run for over a day.');
    const names = [labelName(p.done), labelName(p.failed)];
    if (names.includes(null)) {
      problems.push(LABEL_GONE);
    } else {
      const backlog = listIds(pendingQuery(p.start, ...names)).length;
      lines.push(`Waiting to be backed up: ${backlog}`);
      if (backlog > 100) problems.push('More mail arrives than the free ~100 sends a day can keep up with.');
    }
    const fwd = forwardingToYahoo();
    if (fwd) problems.push(`Gmail's own forwarding is on again (${fwd}); turn it off or emails arrive twice.`);

    const notes = JSON.parse(p.notes || '[]');
    const body = [...problems, '', ...lines, '', ...(notes.length ? ['Latest problems (up to 20):', ...notes] : [])];
    MailApp.sendEmail(p.me, `${problems.length ? '⚠ PROBLEM: ' : ''}Gmail → Yahoo backup weekly report`, body.join('\n'));
    props.setProperties({stat_sent: '0', stat_partial: '0', stat_failed: '0', stat_bounced: '0', notes: '[]'});
  } finally {
    lock.releaseLock();
  }
}

// ---- Gmail add-on: a status panel on the right of Gmail. Addresses are masked so it's safe to show. ----

const ADDON_BUDGET_MS = 20 * 1000;   // Google stops an add-on click after 30 s; stop early so no send is cut off
const mask = s => String(s).replace(/([^@\s<>"]{1,2})[^@\s<>"]*@/g, '$1•••@');
const when = iso => Utilities.formatDate(new Date(iso), Session.getScriptTimeZone(), 'd MMM yyyy, HH:mm');

function onHomepage() {
  return statusCard();
}

function onGmailMessage(e) {
  return messageCard(e.gmail.messageId);
}

function onBackupNow() {
  const ran = runLocked(ADDON_BUDGET_MS);   // a click shows any error at once, so no quiet retry here
  return respond(ran ? 'Backup run finished' : 'A backup is already running; try again in a minute', statusCard());
}

function onBackupThis(e) {
  const id = ((e.commonEventObject && e.commonEventObject.parameters) || e.parameters).id;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(0)) return respond('A backup is running; try again in a minute', messageCard(id));
  let text;
  try {
    const p = ready();
    text = MailApp.getRemainingDailyQuota() <= RESERVE ? "Today's free sends are used up; it goes tomorrow" : {
      sent: 'Sent to Yahoo', 'own-copy': 'This is a backup copy itself', failed: 'Could not send; it retries automatically',
      quota: "Today's free sends are used up; it goes tomorrow",
    }[processMessage(id, p)];
  } finally {
    lock.releaseLock();
  }
  return respond(text, messageCard(id));
}

function statusCard() {
  const p = props.getProperties();
  const running = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'backup');
  let waiting;
  try {
    const r = ready();
    waiting = String(listIds(pendingQuery(r.start, r.doneName, r.failedName)).length);
  } catch (e) {
    waiting = `⚠ ${e.message}`;
  }
  return card('Yahoo backup', [
    ['Backing up to', YAHOO ? mask(YAHOO) : 'not set'],
    ['Status', running ? '✅ Running every 10 minutes' : '⛔ Stopped (run install to start)'],
    ['Last run', p.last_run ? when(p.last_run) : 'never'],
    ['Waiting to be backed up', waiting],
    ['Since the last weekly report', `${p.stat_sent || 0} backed up, ${p.stat_partial || 0} partial, ` +
      `${p.stat_failed || 0} failed, ${p.stat_bounced || 0} bounced`],
  ], 'Back up now', CardService.newAction().setFunctionName('onBackupNow'));
}

function messageCard(id) {
  const p = props.getProperties();
  const m = Gmail.Users.Messages.get('me', id, {format: 'minimal'});
  const labels = m.labelIds || [];
  const blocked = !p.done || ['SPAM', 'DRAFT', p.done].some(l => labels.includes(l));
  const state =
    !p.done ? 'Backup is not set up yet' :
    labels.includes(p.done) ? '✅ Backed up to Yahoo' :
    labels.includes(p.failed) ? '⚠ Could not be backed up (see the weekly report)' :
    labels.includes('SPAM') ? 'Spam is not backed up' :
    labels.includes('DRAFT') ? 'Drafts are not backed up' :
    Number(m.internalDate) / 1000 < Number(p.start) ? 'Older than the backup start date, so not backed up automatically' :
    '⏳ Waiting: the next run is within 10 minutes';
  return card('This email', [['Backup', state]], !blocked && 'Back up this email now',
    CardService.newAction().setFunctionName('onBackupThis').setParameters({id}));
}

function card(title, rows, buttonText, action) {
  const section = CardService.newCardSection();
  rows.forEach(([k, v]) => section.addWidget(CardService.newDecoratedText().setTopLabel(k).setText(v).setWrapText(true)));
  if (buttonText) section.addWidget(CardService.newTextButton().setText(buttonText).setOnClickAction(action));
  return CardService.newCardBuilder().setHeader(CardService.newCardHeader().setTitle(title)).addSection(section).build();
}

function respond(text, newCard) {
  return CardService.newActionResponseBuilder()
    .setNotification(CardService.newNotification().setText(text))
    .setNavigation(CardService.newNavigation().updateCard(newCard))
    .build();
}

// ---- helpers ----

function pendingQuery(start, doneName, failedName) {
  return `after:${start} -label:${q(doneName)} -label:${q(failedName)} ` +
    '-in:spam -in:drafts -in:scheduled -in:chats -from:mailer-daemon';
}

function listIds(query) {   // includes Trash, so mail deleted before its backup still gets backed up
  const ids = [];
  let pageToken;
  do {
    const r = Gmail.Users.Messages.list('me', {q: query, includeSpamTrash: true, maxResults: 500, pageToken});
    (r.messages || []).forEach(m => ids.push(m.id));
    pageToken = r.nextPageToken;
  } while (pageToken);
  return ids;
}

function isOwnCopy(msg, me) {   // this script's copies: never backed up (would loop), moved to Trash
  return msg.getSubject().startsWith(TAG) && msg.getTo().toLowerCase().includes(YAHOO.toLowerCase()) &&
    msg.getFrom().toLowerCase().includes(me.toLowerCase());
}

function recordFailure(id, e, failedId) {
  const tries = Number(props.getProperty('try_' + id) || 0) + 1;
  console.error(`message ${id}, attempt ${tries}: ${e.message}`);
  if (tries < MAX_ATTEMPTS) return props.setProperty('try_' + id, String(tries));
  props.deleteProperty('try_' + id);
  try {
    label(id, failedId);
  } catch (_) {
    return;   // deleted forever meanwhile: nothing left to back up
  }
  bump('stat_failed');
  note(`Not backed up (${e.message}): ${describe(id)}`);
}

function describe(id) {
  try {
    const m = GmailApp.getMessageById(id);
    return `"${m.getSubject()}" from ${m.getFrom()}, ${m.getDate().toISOString()}`;
  } catch (_) {
    return `message id ${id}`;
  }
}

function forwardingToYahoo() {   // Gmail's own forwarding to Yahoo would duplicate everything and keep bouncing
  const y = YAHOO.toLowerCase();
  const auto = Gmail.Users.Settings.getAutoForwarding('me');
  if (auto.enabled && String(auto.emailAddress).toLowerCase() === y) return 'Settings → Forwarding';
  const filters = Gmail.Users.Settings.Filters.list('me').filter || [];
  return filters.some(f => f.action && String(f.action.forward).toLowerCase() === y) ? 'a Gmail filter' : null;
}

function labelName(id) {   // null only when the label is really gone; other errors propagate and retry next run
  try {
    return Gmail.Users.Labels.get('me', id).name;
  } catch (e) {
    if (/not found/i.test(e.message)) return null;
    throw e;
  }
}

function labelIdFor(name) {
  const existing = (Gmail.Users.Labels.list('me').labels || []).find(l => l.name === name);
  return existing ? existing.id : Gmail.Users.Labels.create({name}, 'me').id;
}

function label(id, labelId) {
  Gmail.Users.Messages.modify({addLabelIds: [labelId]}, 'me', id);
}

function bump(key) {
  props.setProperty(key, String(Number(props.getProperty(key) || 0) + 1));
}

function note(line) {   // a script property holds at most 9 KB, so keep the latest 20 short lines
  const notes = JSON.parse(props.getProperty('notes') || '[]').concat(truncate(line, 120));
  props.setProperty('notes', JSON.stringify(notes.slice(-20)));
}
