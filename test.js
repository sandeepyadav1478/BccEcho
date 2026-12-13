// Runs Code.gs against fake Google services. Not uploaded to Google. Run: node test.js
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const CODE = fs.readFileSync(`${__dirname}/Code.gs`, 'utf8');
const YAHOO = 'backup.owner@yahoo.com';
const ME = 'me@gmail.com';

function setup(mail = [], yahoo = YAHOO) {   // yahoo: the YAHOO script property (null = not set)
  const s = {
    msgs: [], labels: {}, hidden: {}, props: yahoo ? {YAHOO: yahoo} : {}, triggers: [], sent: [], reports: [],
    quota: 100, quotaLies: false, autoFwd: {enabled: false}, filters: [], nextId: 1, sizeLimit: 25 * 1024 * 1024,
    sizeError: 'Limit Exceeded: Email Total Attachments Size.',
  };
  const add = m => s.msgs.push({id: `m${s.nextId++}`, from: 'someone@x.com', to: ME, labels: new Set(), ...m});
  mail.forEach(add);
  const find = id => {
    const m = s.msgs.find(x => x.id === id);
    if (!m || m.gone) throw new Error('Invalid argument: id');
    return m;
  };
  const labelId = token => Object.keys(s.labels).find(id => s.labels[id].replace(/[\s/]+/g, '-') === token);
  const store = {
    getProperty: k => (k in s.props ? s.props[k] : null),
    setProperty: (k, v) => { s.props[k] = String(v); },
    setProperties: o => Object.entries(o).forEach(([k, v]) => { s.props[k] = String(v); }),
    getProperties: () => ({...s.props}),
    deleteProperty: k => { delete s.props[k]; },
    deleteAllProperties: () => { s.props = {}; },
  };
  const sink = [];   // every string handed to CardService, so tests can read what the panel shows
  const node = () => new Proxy({}, {get: (_, k) => (k === 'build' ? () => ({texts: sink.splice(0)}) :
    (...a) => { a.forEach(x => typeof x === 'string' && sink.push(x)); return node(); })});
  const builder = fn => {
    const t = {fn, getHandlerFunction: () => fn};
    const b = {timeBased: () => b, everyMinutes: n => (t.every = n, b), onWeekDay: () => b, atHour: () => b,
      create: () => (s.triggers.push(t), t)};
    return b;
  };
  const ctx = vm.createContext({
    console: {error() {}, log: console.log, warn: m => (s.warnings = s.warnings || []).push(m)},
    PropertiesService: {getScriptProperties: () => store},
    LockService: {getScriptLock: () => ({tryLock: () => !s.locked, releaseLock() {}})},    Session: {getEffectiveUser: () => ({getEmail: () => ME}), getScriptTimeZone: () => 'Asia/Kolkata'},
    CardService: new Proxy({}, {get: () => (...a) => { a.forEach(x => typeof x === 'string' && sink.push(x)); return node(); }}),
    ScriptApp: {
      WeekDay: {MONDAY: 'MONDAY'}, newTrigger: builder, getProjectTriggers: () => [...s.triggers],
      deleteTrigger: t => { s.triggers = s.triggers.filter(x => x !== t); },
    },
    MailApp: {
      getRemainingDailyQuota: () => (s.quotaLies ? 100 : s.quota),
      sendEmail: (to, subject, body) => { s.quota--; s.reports.push({to, subject, body}); },
    },
    Utilities: {
      newBlob: (data, type, name) => ({getName: () => name, getBytes: () => ({length: data.length})}),
      formatDate: d => d.toISOString(),
    },
    GmailApp: {
      getMessageById: id => {
        const m = find(id);
        s.lastGot = m;
        return {
          getSubject: () => m.subject || '', getTo: () => m.to, getFrom: () => m.from, getCc: () => m.cc || '',
          getBcc: () => m.bcc || '', getReplyTo: () => '', getDate: () => new Date('2026-12-12T00:00:00Z'),
          getBody: () => (m.html === undefined ? '<p>hi</p>' : m.html), getPlainBody: () => m.text || 'hi',
          getRawContent: () => 'r'.repeat(m.raw || 100),
          getAttachments: () => (m.files || []).map(([name, size]) => ({getName: () => name, getSize: () => size})),
        };
      },
      sendEmail: (to, subject, body, opts) => {
        const m = s.lastGot;
        s.attempts = (s.attempts || 0) + 1;
        if (m.bad || (m.flaky && m.flaky--)) throw new Error('Service error: Gmail');
        if (s.quota <= 0) throw new Error('Service invoked too many times for one day: email.');
        const size = opts.attachments.reduce((n, a) => n + (a.getSize ? a.getSize() : a.getBytes().length), 0);
        if (size > s.sizeLimit) throw new Error(s.sizeError);
        s.quota--;
        s.sent.push({to, subject, body, opts, of: m.id, files: [...opts.attachments].map(a => a.getName())});
        add({subject, to, from: ME, sentCopy: true});   // the copy lands in Sent
      },
    },
    Gmail: {Users: {
      Labels: {
        get: (_, id) => { if (!s.labels[id]) throw new Error('Requested entity was not found.'); return {id, name: s.labels[id]}; },
        list: () => ({labels: Object.entries(s.labels).map(([id, name]) => ({id, name}))}),
        create: ({name}) => { const id = `L${Object.keys(s.labels).length + 1}`; s.labels[id] = name; return {id}; },
        patch: (v, _, id) => { if (!s.labels[id]) throw new Error('Requested entity was not found.'); s.hidden[id] = v; },
      },
      Messages: {
        modify: ({addLabelIds}, _, id) => addLabelIds.forEach(l => find(id).labels.add(l)),
        trash: (_, id) => { find(id).trash = true; },
        get: (_, id) => {
          const m = find(id);
          return {labelIds: [...m.labels, ...(m.spam ? ['SPAM'] : []), ...(m.draft ? ['DRAFT'] : [])],
            internalDate: m.old ? '1000' : String(Date.now())};
        },
        list: (_, {q, pageToken, includeSpamTrash}) => {   // 2 per page, newest first, to exercise paging
          if (s.listError) throw new Error(s.listError);
          const without = [...q.matchAll(/-label:(\S+)/g)].map(x => labelId(x[1]));
          const bounces = q.includes('from:mailer-daemon "');
          const has = token => q.includes(token);    // honour only the exclusions the script actually asks for
          const hits = q.startsWith('in:sent') ? s.msgs.filter(m => !s.searchLag && m.from === ME && !(m.trash && has('-in:trash')) &&
            m.to === YAHOO && (m.subject || '').includes('Gmail backup')).reverse() :
            s.msgs.filter(m => !without.some(l => m.labels.has(l)) && !(m.old && has('after:')) &&
            !((m.spam || m.trash) && !includeSpamTrash) && !(m.spam && has('-in:spam')) &&
            !(m.draft && has('-in:drafts')) &&
            (bounces ? m.daemon && m.aboutYahoo : !(m.daemon && has('-from:mailer-daemon')))).reverse();
          const at = Number(pageToken || 0);
          return {messages: hits.slice(at, at + 2).map(m => ({id: m.id})), nextPageToken: at + 2 < hits.length ? String(at + 2) : undefined};
        },
      },
      Settings: {getAutoForwarding: () => s.autoFwd, Filters: {list: () => ({filter: s.filters})}},
    }},
  });
  vm.runInContext(CODE, ctx);
  const t = {s, ctx, add, done: m => m.labels.has(s.props.done), failed: m => m.labels.has(s.props.failed)};
  t.reload = () => vm.runInContext(CODE, t.ctx = vm.createContext({...ctx}));   // a new run, as Google starts each one
  return t;
}

const tests = {
  'backs up received, sent, trashed and long-subject mail; skips spam and drafts; no loop'() {
    const long = '😀'.repeat(300);
    const t = setup([{subject: 'hello'}, {subject: 'my reply', from: ME, to: 'a@b.com'}, {subject: 'deleted', trash: true},
      {subject: 'buy now', spam: true}, {subject: 'draft', draft: true}, {subject: long}, {subject: ''}]);
    t.ctx.install();
    assert.deepEqual(t.s.sent.map(x => x.of), ['m1', 'm2', 'm3', 'm6', 'm7']);   // oldest first
    assert.ok(t.s.sent.every(x => x.to === YAHOO && x.subject.startsWith('[Gmail backup] ')));
    assert.equal(Array.from(t.s.sent[3].subject).length, 250);
    assert.equal(t.s.sent[4].subject, '[Gmail backup] (no subject)');
    assert.equal(t.s.triggers.length, 2);
    const copies = t.s.msgs.filter(m => m.sentCopy);
    assert.ok(copies.every(m => m.trash), 'copies leave the conversation in the same run');
    assert.ok(t.s.msgs.filter(m => !m.sentCopy).every(m => !m.trash || m.subject === 'deleted'), 'originals untouched');
    t.ctx.backup();                                   // the 5 copies get labelled, not re-sent
    t.ctx.backup();
    assert.equal(t.s.sent.length, 5);
    assert.ok(copies.every(t.done));
    assert.equal(t.s.props.stat_sent, '5');
  },
  'only the script\'s own copies are trashed, never look-alikes from other people'() {
    const t = setup([{subject: '[Gmail backup] hi', from: 'friend@x.com', to: YAHOO},
      {subject: '[Gmail backup] note to self', from: ME, to: 'other@x.com'},
      {subject: 'Gmail backup plans', from: ME, to: YAHOO}]);   // real Gmail search matches this one too
    t.ctx.install();
    assert.ok(t.s.msgs.slice(0, 3).every(m => !m.trash));
    assert.deepEqual(t.s.sent.map(x => x.of), ['m1', 'm2', 'm3']);
  },
  'copy carries From/To/Cc/Bcc/Date, the text, attachments and original.eml; values are escaped'() {
    const t = setup([{subject: 'q4', from: 'Eve <script>x</script> <eve@x.com>', cc: 'a@x.com, b@x.com',
      bcc: 'boss@x.com', files: [['report.pdf', 1000]]}]);
    t.ctx.install();
    const c = t.s.sent[0];
    for (const v of ['From: Eve <script>', 'To: me@gmail.com', 'Cc: a@x.com, b@x.com', 'Bcc: boss@x.com', 'Date: ', 'Subject: q4']) {
      assert.ok(c.body.includes(v), `plain body has ${v}`);
    }
    assert.match(c.opts.htmlBody, /<b>Cc<\/b><\/td><td>a@x.com, b@x.com/);
    assert.ok(c.opts.htmlBody.includes('Eve &lt;script&gt;') && !c.opts.htmlBody.includes('<script>'));
    assert.ok(c.opts.htmlBody.endsWith('<hr><p>hi</p>'));
    assert.deepEqual(c.files, ['report.pdf', 'original.eml']);
    assert.ok(!c.body.includes('Left out') && !t.s.props.stat_partial);
  },
  'plain-text emails keep their line breaks and are escaped'() {
    const t = setup([{subject: 'p', html: '', text: 'line1\n<b>line2</b>'}]);
    t.ctx.install();
    assert.ok(t.s.sent[0].opts.htmlBody.endsWith('<pre style="white-space:pre-wrap">line1\n&lt;b&gt;line2&lt;/b&gt;</pre>'));
  },
  'too big: drops original.eml first, then attachments (listed), and reports it'() {
    const t = setup([{subject: 'big1', files: [['a.zip', 600]], raw: 800}, {subject: 'big2', files: [['b.zip', 2000]]},
      {subject: 'huge', files: [['c.mov', 30 * 1024 * 1024]]}]);
    t.s.sizeLimit = 1000;                              // Gmail refuses more than this
    t.ctx.install();
    assert.deepEqual(t.s.sent.map(x => x.files), [['a.zip'], [], []]);
    assert.match(t.s.sent[0].body, /Left out: original.eml/);
    assert.match(t.s.sent[1].body, /Left out: attachments, too big to send: b.zip \(0.0 MB\)/);
    assert.match(t.s.sent[2].body, /c.mov \(30.0 MB\)/);
    assert.equal(t.s.props.stat_partial, '3');
    assert.ok(t.s.msgs.slice(0, 3).every(t.done));
    t.ctx.report();
    assert.match(t.s.reports[0].subject, /^⚠ PROBLEM/);
    assert.match(t.s.reports[0].body, /without some parts \(too big\): 3[\s\S]*Backed up without original.eml/);
  },
  'known-too-big parts are dropped before sending, whatever error text Gmail would use'() {
    const t = setup([{subject: 'huge', files: [['c.mov', 30 * 1024 * 1024]]}]);
    t.s.sizeError = 'Unexpected error';
    t.ctx.install();
    assert.deepEqual(t.s.sent.map(x => x.files), [[]]);
  },
  'a passing glitch is retried in full next run, not sent with parts missing'() {
    const t = setup([{subject: 'glitch', flaky: 1, files: [['a.pdf', 10]]}]);
    t.ctx.install();
    assert.equal(t.s.sent.length, 0);
    t.ctx.backup();
    assert.deepEqual(t.s.sent.map(x => x.files), [['a.pdf', 'original.eml']]);
    assert.ok(!t.s.props.stat_partial);
  },
  'if even the smallest copy is refused, the email is never marked backed up'() {
    const t = setup([{subject: 'nope'}]);
    t.s.sizeLimit = -1;                               // Gmail refuses every version
    t.ctx.install();
    t.ctx.backup();
    t.ctx.backup();
    assert.ok(!t.done(t.s.msgs[0]) && t.failed(t.s.msgs[0]));
    assert.equal(t.s.sent.length, 0);
  },
  'a message that keeps failing is labelled failed after 3 runs and reported'() {
    const t = setup([{subject: 'broken', bad: true}]);
    t.ctx.install();
    t.ctx.backup();
    assert.ok(!t.failed(t.s.msgs[0]));
    t.ctx.backup();
    assert.ok(t.failed(t.s.msgs[0]) && !t.done(t.s.msgs[0]));
    assert.equal(t.s.props.stat_failed, '1');
    assert.match(t.s.props.notes, /Service error.*broken/);
    t.ctx.backup();                                   // not retried forever
    assert.equal(t.s.sent.length, 0);
  },
  'stops at the daily quota, keeping 1 for the report, and resumes without duplicates'() {
    const t = setup([1, 2, 3, 4, 5].map(n => ({subject: `n${n}`})));
    t.s.quota = 3;
    t.ctx.install();
    assert.equal(t.s.sent.length, 2);
    t.s.quota = 100;
    t.ctx.backup();
    assert.deepEqual(t.s.sent.map(x => x.of), ['m1', 'm2', 'm3', 'm4', 'm5']);
  },
  'a quota error from Gmail ends the run at once, without marking anything failed'() {
    const t = setup([{subject: 'a'}, {subject: 'b'}]);
    t.s.quota = 0;
    t.s.quotaLies = true;
    t.ctx.install();
    assert.ok(!t.failed(t.s.msgs[0]) && !t.done(t.s.msgs[0]) && !t.s.props.try_m1);
    assert.equal(t.s.attempts, 1);
  },
  'no loop even when Gmail search is slow to show the copy just sent'() {
    const t = setup([{subject: 'a'}]);
    t.s.searchLag = true;                             // the clean-up step can't find the copy yet
    t.ctx.install();
    t.ctx.backup();
    t.ctx.backup();
    assert.equal(t.s.sent.length, 1);
    assert.ok(t.done(t.s.msgs[1]));
  },
  'while a backup is running, add-on buttons say so and send nothing'() {
    const t = setup();
    t.ctx.install();
    t.add({subject: 'x'});
    t.s.locked = true;
    assert.match(t.ctx.onBackupThis({parameters: {id: 'm1'}}).texts.join(' '), /backup is running/);
    assert.match(t.ctx.onBackupNow().texts.join(' '), /already running/);
    assert.equal(t.s.sent.length, 0);
  },
  'deleted label stops the backup instead of re-sending everything'() {
    const t = setup([{subject: 'a'}]);
    t.ctx.install();
    delete t.s.labels[t.s.props.done];
    t.add({subject: 'b'});
    assert.throws(() => t.ctx.backup(), /label was deleted/);
    assert.throws(() => t.ctx.install(), /label was deleted/);
    assert.equal(t.s.sent.length, 1);
  },
  'renamed label keeps working'() {
    const t = setup([{subject: 'a'}]);
    t.ctx.install();
    t.s.labels[t.s.props.done] = 'Backups/My Yahoo';
    t.add({subject: 'b'});
    t.ctx.backup();
    assert.deepEqual(t.s.sent.map(x => x.of), ['m1', 'm3']);   // m2 is the copy of m1
  },
  'refuses to start while Gmail forwards to Yahoo; other forwarding is fine'() {
    const t = setup();
    t.s.autoFwd = {enabled: true, emailAddress: YAHOO.toUpperCase()};
    assert.throws(() => t.ctx.install(), /Turn off Gmail's own forwarding/);
    t.s.autoFwd = {enabled: true, emailAddress: 'boss@work.com'};
    t.s.filters = [{action: {forward: YAHOO}}];
    assert.throws(() => t.ctx.install(), /a Gmail filter/);
    t.s.filters = [{action: {forward: 'boss@work.com'}}];
    t.ctx.install();
  },
  'yahoo bounce is labelled, counted and flagged in the report; counters reset after'() {
    const t = setup([{subject: 'a'}]);
    t.ctx.install();
    t.add({subject: 'Delivery Status Notification (Failure)', from: 'mailer-daemon@googlemail.com', daemon: true, aboutYahoo: true});
    t.ctx.backup();
    assert.ok(t.failed(t.s.msgs.at(-1)));
    assert.equal(t.s.sent.length, 1);                  // the bounce itself is never forwarded
    t.ctx.report();
    const r = t.s.reports[0];
    assert.equal(r.to, ME);
    assert.match(r.subject, /^⚠ PROBLEM/);
    assert.match(r.body, /Bounced by Yahoo: 1/);
    assert.match(r.body, /Waiting to be backed up: 0/);
    t.ctx.report();
    assert.doesNotMatch(t.s.reports[1].subject, /PROBLEM/);
  },
  'other bounce notices are never forwarded (a full Yahoo box would otherwise loop)'() {
    const t = setup([{subject: 'Undeliverable', from: 'mailer-daemon@googlemail.com', daemon: true}]);
    t.ctx.install();
    t.ctx.backup();
    assert.equal(t.s.sent.length, 0);
  },
  'mail deleted forever mid-run is skipped without crashing'() {
    const t = setup([{subject: 'gone', gone: true}, {subject: 'ok'}]);
    t.ctx.install();
    t.ctx.backup();
    t.ctx.backup();
    assert.deepEqual(t.s.sent.map(x => x.of), ['m2']);
    assert.ok(!t.s.props.stat_failed);
  },
  'running install again keeps the start date, labels and a single set of triggers'() {
    const t = setup();
    t.ctx.install();
    t.s.props.start = '1000';                         // an older start must survive, or pending mail is skipped
    const before = {...t.s.props};
    t.ctx.install();
    assert.equal(t.s.props.start, '1000');
    assert.equal(t.s.props.done, before.done);
    assert.deepEqual({...t.s.hidden[before.done]}, {labelListVisibility: 'labelHide', messageListVisibility: 'hide'});
    assert.ok(!t.s.hidden[before.failed], 'failed label stays visible');
    assert.equal(Object.keys(t.s.labels).length, 2);
    assert.equal(t.s.triggers.length, 2);
  },
  'without a YAHOO script property install refuses and sends nothing'() {
    const t = setup([{subject: 'a'}], null);
    assert.throws(() => t.ctx.install(), /Script properties → Add script property/);
    assert.equal(t.s.sent.length + t.s.triggers.length, 0);
    assert.throws(() => setup([], 'not an address').ctx.install(), /is not an email address/);
    assert.throws(() => setup([], ME.toUpperCase()).ctx.install(), /different address from this Gmail/);
  },
  'if the YAHOO property is removed later: nothing sent or marked failed, the report says why'() {
    const t = setup([{subject: 'a'}]);
    t.ctx.install();
    delete t.s.props.YAHOO;
    t.add({subject: 'b'});
    t.reload();
    for (let i = 0; i < 4; i++) assert.throws(() => t.ctx.backup(), /Add your Yahoo address/);
    assert.equal(t.s.sent.length, 1);
    const b = t.s.msgs.find(m => m.subject === 'b');
    assert.ok(!t.failed(b) && !t.s.props[`try_${b.id}`]);
    t.ctx.report();
    assert.match(t.s.reports[0].subject, /PROBLEM/);
    assert.match(t.s.reports[0].body, /Add your Yahoo address/);
    assert.match(t.ctx.onHomepage().texts.join('\n'), /not set/);
  },
  'startOver forgets the state but keeps the Yahoo address'() {
    const t = setup([{subject: 'a'}]);
    t.ctx.install();
    t.ctx.startOver();
    assert.deepEqual({...t.s.props}, {YAHOO});
  },
  'add-on home panel shows status with the Yahoo address masked'() {
    const t = setup([{subject: 'a'}]);
    t.ctx.install();
    t.add({subject: 'b'});
    const shown = t.ctx.onHomepage().texts.join('\n');
    assert.match(shown, /ba•••@yahoo\.com/);
    assert.ok(!shown.includes(YAHOO), 'real address never shown');
    assert.match(shown, /Running every 10 minutes/);
    assert.match(shown, /Waiting to be backed up\n1\n/);
    assert.match(shown, /1 backed up, 0 partial, 0 failed, 0 bounced/);
    t.ctx.uninstall();
    assert.match(t.ctx.onHomepage().texts.join('\n'), /Stopped/);
  },
  'add-on email panel tells the true state and offers the button only when it makes sense'() {
    const t = setup([{subject: 'done'}, {subject: 'spam', spam: true}, {subject: 'draft', draft: true}]);
    t.ctx.install();
    t.add({subject: 'new'});
    t.add({subject: 'old', old: true});
    t.add({subject: 'broken', bad: true});
    [0, 1].forEach(() => t.ctx.backup());
    t.ctx.backup();                                   // 'broken' reaches 3 attempts
    const panel = id => t.ctx.onGmailMessage({gmail: {messageId: id}}).texts.join(' | ');
    const ids = Object.fromEntries(t.s.msgs.map(m => [m.subject, m.id]));
    assert.match(panel(ids.done), /Backed up to Yahoo/);
    assert.doesNotMatch(panel(ids.done), /Back up this email now/);
    assert.match(panel(ids.spam), /Spam is not backed up/);
    assert.doesNotMatch(panel(ids.spam), /Back up this email now/);
    assert.match(panel(ids.draft), /Drafts are not backed up/);
    assert.match(panel(ids.broken), /Could not be backed up.*Back up this email now/);
    assert.match(panel(ids.new), /Backed up to Yahoo/);   // picked up by the runs above
    assert.match(panel(ids.old), /Older than the backup start date.*Back up this email now/);
  },
  'add-on "back up this email" sends it once, with the details block'() {
    const t = setup();
    t.ctx.install();
    t.add({subject: 'old', old: true, cc: 'c@x.com'});
    const r = t.ctx.onBackupThis({commonEventObject: {parameters: {id: 'm1'}}});
    assert.match(r.texts.join(' '), /Sent to Yahoo/);
    assert.equal(t.s.sent.length, 1);
    assert.match(t.s.sent[0].body, /Cc: c@x.com/);
    assert.ok(t.done(t.s.msgs[0]));
    assert.match(t.ctx.onGmailMessage({gmail: {messageId: 'm1'}}).texts.join(' '), /Backed up to Yahoo/);
  },
  'add-on "back up now" runs with the short budget so Google never cuts a send off'() {
    const t = setup();
    t.ctx.install();
    let budget;
    t.ctx.run = b => { budget = b; };
    assert.match(t.ctx.onBackupNow().texts.join(' '), /Backup run finished/);
    assert.equal(budget, 20000);
  },
  'a trigger run keeps the 4.5-minute budget although Google passes it an event object'() {
    const t = setup();
    t.ctx.install();
    let budget;
    t.ctx.run = b => { budget = b; };
    t.ctx.backup({authMode: 'FULL', triggerUid: '123'});
    assert.equal(budget, 4.5 * 60 * 1000);
  },
  'temporary Google errors are retried quietly; an hour of them, or any other error, still alerts'() {
    const t = setup([{subject: 'a'}]);
    t.ctx.install();
    t.add({subject: 'b'});
    t.s.listError = "We're sorry, a server error occurred. Please wait a bit and try again.";
    for (let i = 1; i <= 5; i++) t.ctx.backup();                 // no error reaches Google, so no failure email
    assert.equal(t.s.props.glitches, '5');
    assert.match(t.s.warnings[4], /Temporary Google error \(5 in a row\)/);   // still visible in the Executions log
    assert.throws(() => t.ctx.backup(), /server error/);         // 6th in a row: 1 hour, something is really wrong
    t.s.listError = null;
    t.ctx.backup();
    assert.ok(!('glitches' in t.s.props) && t.done(t.s.msgs.find(m => m.subject === 'b')));
    t.s.listError = 'Authorization is required to perform that action.';
    assert.throws(() => t.ctx.backup(), /Authorization/);        // needs you: reported at once
    assert.ok(!('glitches' in t.s.props));
    assert.throws(() => t.ctx.onBackupNow(), /Authorization/);   // a click shows errors directly
  },
  'report flags a backup that has stopped running'() {
    const t = setup();
    t.ctx.install();
    t.s.props.last_run = '2026-12-01T00:00:00Z';
    t.ctx.report();
    assert.match(t.s.reports[0].body, /has not run for over a day/);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
}
process.exit(failed ? 1 : 0);
