/**
 * PaperCraft Studio — Google Apps Script Bridge (Code.gs)
 *
 * Connects PaperCraft Studio to Google Sheets, Google Docs, and Gmail
 * with zero Google Cloud OAuth setup required.
 *
 * Supported POST actions:
 *   - ping             : Health check + initializes required sheet tabs
 *   - log_attempt      : Appends a graded exam attempt to "Attempts" (+ optional Gmail score report)
 *   - export_paper_doc : Builds a formatted Google Doc matching PaperCraft's Parts A/B/C layout
 *   - send_email       : Sends a score report or paper summary via Gmail
 *   - push_bank        : Upserts Question Bank items into "QuestionBank"
 *   - pull_bank        : Returns Question Bank rows from "QuestionBank" for two-way sync
 *
 * Optional Security:
 *   In Apps Script -> Project Settings -> Script Properties, add:
 *     Key   : PAPERCRAFT_TOKEN
 *     Value : <a long random secret>
 *   Then paste the same secret in PaperCraft Studio -> Settings -> Google Apps Script.
 */

var PAPERCRAFT_TABS = {
  ATTEMPTS: 'Attempts',
  BANK: 'QuestionBank',
  PAPERS: 'Papers',
  EMAIL_LOG: 'EmailLog',
};

/**
 * Run this once from the Apps Script editor to grant permissions
 * and initialize all tabs in the spreadsheet.
 */
function setupPaperCraft() {
  var ss = getSpreadsheet_();
  ensureTabs_(ss);
  Logger.log('PaperCraft Studio ready! Spreadsheet: ' + ss.getUrl());
  return ss.getUrl();
}

/**
 * Adds a handy menu when attached to a Google Sheet.
 */
function onOpen() {
  try {
    SpreadsheetApp.getUi()
      .createMenu('PaperCraft Studio')
      .addItem('Initialize / Repair Tabs', 'setupPaperCraft')
      .addItem('Show Sheet URL in Log', 'logSheetUrl_')
      .addToUi();
  } catch (err) {
    // Standalone script — no Spreadsheet UI available.
  }
}

function logSheetUrl_() {
  Logger.log(getSpreadsheet_().getUrl());
}

/**
 * Safe public GET endpoint for quick browser health checks.
 * Does NOT expose Question Bank or attempt data.
 */
function doGet() {
  var ss = getSpreadsheet_();
  ensureTabs_(ss);
  return jsonOut_({
    ok: true,
    service: 'PaperCraft Studio Apps Script Bridge',
    sheet_url: ss.getUrl(),
    sheet_name: ss.getName(),
    token_required: !!getExpectedToken_(),
    tabs: [PAPERCRAFT_TABS.ATTEMPTS, PAPERCRAFT_TABS.BANK, PAPERCRAFT_TABS.PAPERS, PAPERCRAFT_TABS.EMAIL_LOG],
    timestamp: new Date().toISOString(),
  });
}

/**
 * Primary POST dispatcher used by PaperCraft Studio.
 */
function doPost(e) {
  try {
    var body = parseBody_(e);
    if (!verifyToken_(body.token)) {
      return jsonOut_({ ok: false, error: 'Unauthorized: invalid or missing PAPERCRAFT_TOKEN.' });
    }

    var action = String(body.action || 'ping').trim();
    var ss = getSpreadsheet_();
    ensureTabs_(ss);

    switch (action) {
      case 'ping':
        return jsonOut_({
          ok: true,
          message: 'Connected to Google Apps Script.',
          sheet_url: ss.getUrl(),
          sheet_name: ss.getName(),
          tabs: [PAPERCRAFT_TABS.ATTEMPTS, PAPERCRAFT_TABS.BANK, PAPERCRAFT_TABS.PAPERS, PAPERCRAFT_TABS.EMAIL_LOG],
        });

      case 'log_attempt':
        return jsonOut_(handleLogAttempt_(ss, body));

      case 'export_paper_doc':
        return jsonOut_(handleExportPaperDoc_(ss, body));

      case 'send_email':
        return jsonOut_(handleSendEmail_(ss, body));

      case 'push_bank':
        return jsonOut_(handlePushBank_(ss, body));

      case 'pull_bank':
        return jsonOut_(handlePullBank_(ss));

      default:
        return jsonOut_({ ok: false, error: 'Unknown action: ' + action });
    }
  } catch (err) {
    return jsonOut_({
      ok: false,
      error: String(err && err.message ? err.message : err),
    });
  }
}

/* -------------------- Action Handlers -------------------- */

function handleLogAttempt_(ss, body) {
  var a = body.attempt || {};
  var sheet = ss.getSheetByName(PAPERCRAFT_TABS.ATTEMPTS);
  var now = new Date().toISOString();

  var attemptId = String(a.id || '');
  var existingRow = findRowByFirstCol_(sheet, attemptId);
  var rowValues = [
    a.created_at || now,
    attemptId,
    String(a.paper_code || ''),
    String(a.paper_title || ''),
    String(a.tier || 'Custom'),
    String(a.candidate_name || 'Student'),
    String(a.attempt_mode || 'full'),
    Number(a.net_score || 0),
    Number(a.max_marks || 0),
    Number(a.negative_deducted || 0),
    Number(a.score_percent || 0),
    Number(a.accuracy_percent || 0),
    Number(a.correct_count || 0),
    Number(a.wrong_count || 0),
    Number(a.skipped_count || 0),
    Number(a.time_spent_seconds || 0),
    now,
  ];

  if (existingRow > 0) {
    sheet.getRange(existingRow, 1, 1, rowValues.length).setValues([rowValues]);
  } else {
    sheet.appendRow(rowValues);
  }

  var emailed = false;
  if (body.send_email && body.recipient_email) {
    var html = buildAttemptEmailHtml_(a, ss.getUrl());
    var subject = 'PaperCraft Score Report: ' + (a.paper_code || 'Exam') + ' — ' + Number(a.score_percent || 0).toFixed(1) + '%';
    MailApp.sendEmail({
      to: String(body.recipient_email),
      subject: subject,
      htmlBody: html,
    });
    logEmail_(ss, body.recipient_email, subject, 'attempt_report', 'sent');
    emailed = true;
  }

  return {
    ok: true,
    attempt_id: attemptId,
    updated_existing: existingRow > 0,
    sheet_url: ss.getUrl(),
    emailed: emailed,
  };
}

function handleExportPaperDoc_(ss, body) {
  var paper = body.paper || {};
  var template = body.template || {};
  var org = body.organized || { parts: [], unit_rows: [], total_questions: 0, total_marks: 0 };
  var mode = String(body.mode || 'paper'); // paper | solutions | combined
  var showPaper = mode === 'paper' || mode === 'combined';
  var showSols = mode === 'solutions' || mode === 'combined';

  var modeLabel = mode === 'combined' ? 'Combined Packet' : (mode === 'solutions' ? 'Answer Key & Solutions' : 'Student Copy');
  var docTitle = (paper.paper_code || 'PAPER') + ' — ' + (paper.title || 'Question Paper') + ' (' + modeLabel + ')';
  var doc = DocumentApp.create(docTitle);
  var dBody = doc.getBody();
  dBody.setMarginTop(42);
  dBody.setMarginBottom(42);
  dBody.setMarginLeft(48);
  dBody.setMarginRight(48);

  // Header
  var instP = dBody.appendParagraph(String(template.institution || 'PaperCraft Studio'));
  instP.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
  instP.editAsText().setBold(true).setFontSize(14).setForegroundColor('#172554');
  if (template.department) {
    var deptP = dBody.appendParagraph(String(template.department));
    deptP.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
    deptP.editAsText().setFontSize(10).setForegroundColor('#475569');
  }
  var titleP = dBody.appendParagraph(String(paper.title || 'Question Paper'));
  titleP.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
  titleP.setSpacingAfter(8);
  titleP.editAsText().setBold(true).setFontSize(12).setForegroundColor('#1E293B');

  // 5-column Metadata Table
  var statusLabel = paper.status === 'final' ? 'OFFICIAL FINAL' : 'DRAFT — REVIEW COPY';
  var negText = (template.show_negative_marking && Number(paper.negative_marking || 0) > 0)
    ? '-' + paper.negative_marking + ' / wrong'
    : 'None';
  var metaTable = dBody.appendTable([
    ['Paper Code', 'Duration', 'Max Marks', 'Negative Marking', 'Sections / Status'],
    [
      String(paper.paper_code || ''),
      String(paper.duration_minutes || 60) + ' Min',
      String(paper.total_marks || org.total_marks || 0),
      negText,
      (org.parts || []).length + ' Part(s) | ' + (org.total_questions || 0) + ' Qs | ' + statusLabel,
    ],
  ]);
  styleHeaderTable_(metaTable);

  if (showPaper) {
    // Unit Allocation Summary Table
    var allocHeading = dBody.appendParagraph('SECTION & UNIT ALLOCATION SUMMARY');
    allocHeading.setSpacingBefore(10).setSpacingAfter(4);
    allocHeading.editAsText().setBold(true).setFontSize(9).setForegroundColor('#172554');

    var allocRows = [['Unit / Section', 'Questions', 'Marks', 'Weightage %']];
    (org.unit_rows || []).forEach(function (r) {
      allocRows.push([String(r.unit), String(r.count), String(r.marks), Number(r.percent || 0).toFixed(1) + '%']);
    });
    allocRows.push(['Total Blueprint', String(org.total_questions || 0), String(org.total_marks || 0), '100.0%']);
    var allocTable = dBody.appendTable(allocRows);
    styleHeaderTable_(allocTable);

    // General Instructions
    var instr = template.instructions || [];
    if (instr.length) {
      var iHead = dBody.appendParagraph('GENERAL INSTRUCTIONS');
      iHead.setSpacingBefore(10).setSpacingAfter(2);
      iHead.editAsText().setBold(true).setFontSize(9).setForegroundColor('#172554');
      instr.forEach(function (line, idx) {
        var lp = dBody.appendParagraph((idx + 1) + '. ' + String(line));
        lp.setSpacingAfter(1);
        lp.editAsText().setFontSize(9).setForegroundColor('#334155');
      });
    }

    // Parts A / B / C -> Unit headings
    (org.parts || []).forEach(function (part) {
      var pb = dBody.appendParagraph(part.title + '   [' + part.question_count + ' Qs | ' + part.marks + ' Marks]');
      pb.setSpacingBefore(12).setSpacingAfter(2);
      pb.editAsText().setBold(true).setFontSize(10).setForegroundColor('#172554').setBackgroundColor('#EEF2FF');
      if (part.guide) {
        var gp = dBody.appendParagraph(part.guide);
        gp.setSpacingAfter(4);
        gp.editAsText().setItalic(true).setFontSize(8.5).setForegroundColor('#475569');
      }
      (part.units || []).forEach(function (u) {
        var uh = dBody.appendParagraph('Section ' + u.code + ' — ' + u.unit + ' (' + u.question_count + ' Qs, ' + u.marks + ' M)');
        uh.setSpacingBefore(6).setSpacingAfter(3);
        uh.editAsText().setBold(true).setFontSize(9).setForegroundColor('#7C3AED');
        (u.items || []).forEach(function (item) {
          var q = item.q || {};
          var qp = dBody.appendParagraph('Q' + item.n + '. ' + String(q.question_text || '') + '   [' + (q.marks || 0) + ' M]');
          qp.setSpacingBefore(3).setSpacingAfter(1);
          qp.editAsText().setFontSize(9.5).setForegroundColor('#0F172A');
          if (item.word_hint) {
            var hp = dBody.appendParagraph(item.word_hint);
            hp.editAsText().setItalic(true).setFontSize(8).setForegroundColor('#64748B');
          }
          var opts = q.options || [];
          if (opts.length) {
            var labels = ['A', 'B', 'C', 'D'];
            for (var i = 0; i < opts.length; i += 2) {
              var line = '(' + (labels[i] || i + 1) + ') ' + opts[i];
              if (i + 1 < opts.length) {
                line += '      (' + (labels[i + 1] || i + 2) + ') ' + opts[i + 1];
              }
              var op = dBody.appendParagraph('    ' + line);
              op.setSpacingAfter(1);
              op.editAsText().setFontSize(9).setForegroundColor('#334155');
            }
          }
        });
      });
    });
  }

  if (showSols) {
    if (showPaper) dBody.appendPageBreak();
    var sTitle = dBody.appendParagraph('ANSWER KEY & STEP-BY-STEP SOLUTIONS');
    sTitle.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
    sTitle.setSpacingAfter(6);
    sTitle.editAsText().setBold(true).setFontSize(12).setForegroundColor('#172554');

    // Quick Answer Key (6-column grid)
    var flat = [];
    (org.parts || []).forEach(function (p) {
      (p.units || []).forEach(function (u) {
        (u.items || []).forEach(function (item) { flat.push(item); });
      });
    });
    if (flat.length) {
      var kHead = dBody.appendParagraph('QUICK ANSWER KEY');
      kHead.setSpacingAfter(3);
      kHead.editAsText().setBold(true).setFontSize(9).setForegroundColor('#172554');
      var kRows = [];
      for (var fi = 0; fi < flat.length; fi += 6) {
        var r = [];
        for (var ci = 0; ci < 6; ci++) {
          if (fi + ci < flat.length) {
            var it = flat[fi + ci];
            var raw = String((it.q && it.q.answer) || '').trim();
            var m = raw.match(/^([A-D])[\)\.\:\s]?/i);
            var shortAns = (it.q && it.q.question_type === 'MCQ') ? (m ? m[1].toUpperCase() : raw.slice(0, 10)) : 'Rubric';
            r.push('Q' + it.n + ': ' + shortAns);
          } else {
            r.push('');
          }
        }
        kRows.push(r);
      }
      var kTable = dBody.appendTable(kRows);
      kTable.setBorderColor('#CBD5E1');
    }

    (org.parts || []).forEach(function (part) {
      var spb = dBody.appendParagraph(part.title + ' — SOLUTIONS');
      spb.setSpacingBefore(10).setSpacingAfter(3);
      spb.editAsText().setBold(true).setFontSize(9.5).setForegroundColor('#172554').setBackgroundColor('#EEF2FF');
      (part.units || []).forEach(function (u) {
        var suh = dBody.appendParagraph('Section ' + u.code + ' — ' + u.unit);
        suh.setSpacingBefore(4).setSpacingAfter(2);
        suh.editAsText().setBold(true).setFontSize(9).setForegroundColor('#7C3AED');
        (u.items || []).forEach(function (item) {
          var q = item.q || {};
          var ansP = dBody.appendParagraph('Q' + item.n + '. Ans: ' + String(q.answer || '') + '  (' + (q.marks || 0) + ' M)');
          ansP.editAsText().setBold(true).setFontSize(9).setForegroundColor('#0F766E');
          if (q.solution) {
            var solP = dBody.appendParagraph(String(q.solution));
            solP.setSpacingAfter(1);
            solP.editAsText().setFontSize(8.8).setForegroundColor('#334155');
          }
          if (q.shortcut) {
            var tipP = dBody.appendParagraph('Shortcut / Tip: ' + String(q.shortcut));
            tipP.setSpacingAfter(3);
            tipP.editAsText().setItalic(true).setFontSize(8.5).setForegroundColor('#475569');
          }
        });
      });
    });

    // Marking Rubric Table (non-MCQ items)
    var nonMcq = flat.filter(function (x) { return x.q && x.q.question_type !== 'MCQ'; });
    if (nonMcq.length) {
      var rHead = dBody.appendParagraph('MARKING RUBRIC (SHORT & DESCRIPTIVE QUESTIONS)');
      rHead.setSpacingBefore(10).setSpacingAfter(3);
      rHead.editAsText().setBold(true).setFontSize(9).setForegroundColor('#172554');
      var rRows = [['Question', 'Criterion', 'Marks', 'Evaluation Guidance']];
      nonMcq.forEach(function (x) {
        (x.rubric || []).forEach(function (rb, rIdx) {
          rRows.push([
            rIdx === 0 ? 'Q' + x.n + ' (' + (x.q.marks || 0) + ' M)' : '',
            String(rb[0]),
            String(rb[1]),
            String(rb[2]),
          ]);
        });
      });
      var rTable = dBody.appendTable(rRows);
      styleHeaderTable_(rTable);
    }
  }

  var footer = dBody.appendParagraph(String(template.footer_text || 'PaperCraft Studio'));
  footer.setAlignment(DocumentApp.HorizontalAlignment.CENTER);
  footer.setSpacingBefore(14);
  footer.editAsText().setFontSize(8).setForegroundColor('#64748B');

  doc.saveAndClose();
  var docUrl = doc.getUrl();
  var docId = doc.getId();

  // Log created Doc in Papers tab
  var papersSheet = ss.getSheetByName(PAPERCRAFT_TABS.PAPERS);
  papersSheet.appendRow([
    new Date().toISOString(),
    String(paper.paper_code || ''),
    String(paper.title || ''),
    modeLabel,
    statusLabel,
    Number(paper.total_marks || org.total_marks || 0),
    Number(org.total_questions || 0),
    docUrl,
  ]);

  var emailed = false;
  if (body.send_email && body.recipient_email) {
    var subject = 'PaperCraft Document: ' + docTitle;
    var html = '<div style="font-family:sans-serif;color:#172554">'
      + '<h2>' + escapeHtml_(paper.title || 'Question Paper') + '</h2>'
      + '<p><strong>Code:</strong> ' + escapeHtml_(paper.paper_code || '') + ' &middot; <strong>Packet:</strong> ' + escapeHtml_(modeLabel) + '</p>'
      + '<p><a href="' + docUrl + '">Open Google Doc</a> &nbsp;|&nbsp; <a href="' + ss.getUrl() + '">Open Tracking Sheet</a></p>'
      + '</div>';
    MailApp.sendEmail({ to: String(body.recipient_email), subject: subject, htmlBody: html });
    logEmail_(ss, body.recipient_email, subject, 'paper_doc', 'sent');
    emailed = true;
  }

  return {
    ok: true,
    doc_id: docId,
    doc_url: docUrl,
    title: docTitle,
    sheet_url: ss.getUrl(),
    emailed: emailed,
  };
}

function handleSendEmail_(ss, body) {
  var to = String(body.recipient_email || '').trim();
  if (!to) return { ok: false, error: 'Recipient email is required.' };
  var subject = String(body.subject || 'PaperCraft Studio Notification');
  var html = String(body.html_body || ('<p>' + escapeHtml_(body.text_body || '') + '</p>'));
  MailApp.sendEmail({
    to: to,
    subject: subject,
    htmlBody: html,
  });
  logEmail_(ss, to, subject, String(body.email_type || 'general'), 'sent');
  return { ok: true, recipient_email: to, subject: subject, sheet_url: ss.getUrl() };
}

function handlePushBank_(ss, body) {
  var questions = body.questions || [];
  var sheet = ss.getSheetByName(PAPERCRAFT_TABS.BANK);
  var existingData = sheet.getDataRange().getValues();
  var codeToRow = {};
  for (var i = 1; i < existingData.length; i++) {
    var codeKey = String(existingData[i][0] || '').trim();
    if (codeKey) codeToRow[codeKey] = i + 1;
  }

  var now = new Date().toISOString();
  var inserted = 0;
  var updated = 0;
  var toAppend = [];

  questions.forEach(function (q) {
    var code = String(q.code || '').trim();
    if (!code) return;
    var row = [
      code,
      String(q.unit || ''),
      String(q.tier || 'Custom'),
      String(q.exam_family || 'General'),
      String(q.question_type || 'MCQ'),
      String(q.difficulty || 'Medium'),
      Number(q.marks || 2),
      String(q.question_text || ''),
      JSON.stringify(q.options || []),
      String(q.answer || ''),
      String(q.solution || ''),
      String(q.shortcut || ''),
      Number(q.used_count || 0),
      JSON.stringify(q.used_in_papers || []),
      now,
    ];
    if (codeToRow[code]) {
      sheet.getRange(codeToRow[code], 1, 1, row.length).setValues([row]);
      updated++;
    } else {
      toAppend.push(row);
      inserted++;
    }
  });

  if (toAppend.length) {
    var startRow = sheet.getLastRow() + 1;
    sheet.getRange(startRow, 1, toAppend.length, toAppend[0].length).setValues(toAppend);
  }

  return {
    ok: true,
    inserted: inserted,
    updated: updated,
    total_pushed: inserted + updated,
    sheet_url: ss.getUrl(),
  };
}

function handlePullBank_(ss) {
  var sheet = ss.getSheetByName(PAPERCRAFT_TABS.BANK);
  var values = sheet.getDataRange().getValues();
  if (values.length <= 1) {
    return { ok: true, questions: [], sheet_url: ss.getUrl() };
  }
  var questions = [];
  for (var i = 1; i < values.length; i++) {
    var r = values[i];
    var qText = String(r[7] || '').trim();
    if (!qText) continue;
    var opts = [];
    var usedPapers = [];
    try { opts = r[8] ? JSON.parse(String(r[8])) : []; } catch (e) { opts = String(r[8] || '').split('|').filter(Boolean); }
    try { usedPapers = r[13] ? JSON.parse(String(r[13])) : []; } catch (e) { usedPapers = []; }
    questions.push({
      code: String(r[0] || '').trim(),
      unit: String(r[1] || 'General').trim(),
      tier: String(r[2] || 'Custom').trim(),
      exam_family: String(r[3] || 'General').trim(),
      question_type: String(r[4] || 'MCQ').trim(),
      difficulty: String(r[5] || 'Medium').trim(),
      marks: Number(r[6] || 2),
      question_text: qText,
      options: Array.isArray(opts) ? opts : [],
      answer: String(r[9] || '').trim(),
      solution: String(r[10] || '').trim(),
      shortcut: String(r[11] || '').trim(),
      used_count: Number(r[12] || 0),
      used_in_papers: Array.isArray(usedPapers) ? usedPapers : [],
    });
  }
  return { ok: true, questions: questions, sheet_url: ss.getUrl() };
}

/* -------------------- Helpers -------------------- */

function getSpreadsheet_() {
  var active = null;
  try { active = SpreadsheetApp.getActiveSpreadsheet(); } catch (e) { active = null; }
  if (active) return active;

  var props = PropertiesService.getScriptProperties();
  var savedId = props.getProperty('PAPERCRAFT_SHEET_ID');
  if (savedId) {
    try { return SpreadsheetApp.openById(savedId); } catch (e) { /* recreate below */ }
  }
  var ss = SpreadsheetApp.create('PaperCraft Studio — Sync Hub');
  props.setProperty('PAPERCRAFT_SHEET_ID', ss.getId());
  return ss;
}

function ensureTabs_(ss) {
  ensureSheetWithHeaders_(ss, PAPERCRAFT_TABS.ATTEMPTS, [
    'Submitted At', 'Attempt ID', 'Paper Code', 'Paper Title', 'Tier',
    'Candidate', 'Mode', 'Net Score', 'Max Marks', 'Negative Deducted',
    'Score %', 'Accuracy %', 'Correct', 'Wrong', 'Skipped', 'Time (sec)', 'Synced At',
  ]);
  ensureSheetWithHeaders_(ss, PAPERCRAFT_TABS.BANK, [
    'Code', 'Unit', 'Tier', 'Exam Family', 'Type', 'Difficulty', 'Marks',
    'Question Text', 'Options JSON', 'Answer', 'Solution', 'Shortcut',
    'Used Count', 'Used In Papers JSON', 'Updated At',
  ]);
  ensureSheetWithHeaders_(ss, PAPERCRAFT_TABS.PAPERS, [
    'Exported At', 'Paper Code', 'Title', 'Packet Mode', 'Status', 'Max Marks', 'Questions', 'Google Doc URL',
  ]);
  ensureSheetWithHeaders_(ss, PAPERCRAFT_TABS.EMAIL_LOG, [
    'Sent At', 'Recipient', 'Subject', 'Type', 'Status',
  ]);
}

function ensureSheetWithHeaders_(ss, name, headers) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(headers);
    sheet.getRange(1, 1, 1, headers.length)
      .setFontWeight('bold')
      .setBackground('#172554')
      .setFontColor('#FFFFFF');
    sheet.setFrozenRows(1);
  }
}

function findRowByFirstCol_(sheet, key) {
  if (!key || sheet.getLastRow() < 2) return -1;
  var vals = sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues();
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][1] || '').trim() === key) return i + 2;
  }
  return -1;
}

function logEmail_(ss, recipient, subject, type, status) {
  var sheet = ss.getSheetByName(PAPERCRAFT_TABS.EMAIL_LOG);
  sheet.appendRow([new Date().toISOString(), String(recipient), String(subject), String(type), String(status)]);
}

function styleHeaderTable_(table) {
  table.setBorderColor('#CBD5E1');
  if (table.getNumRows() > 0) {
    var row0 = table.getRow(0);
    for (var c = 0; c < row0.getNumCells(); c++) {
      row0.getCell(c).setBackgroundColor('#F1F5F9');
      row0.getCell(c).editAsText().setBold(true).setFontSize(8.5).setForegroundColor('#172554');
    }
  }
}

function buildAttemptEmailHtml_(a, sheetUrl) {
  return '<div style="font-family:Arial,sans-serif;max-width:560px;color:#172554;border:1px solid #E2E8F0;border-radius:10px;padding:18px">'
    + '<h2 style="margin:0 0 6px;color:#7C3AED">PaperCraft Studio — Score Report</h2>'
    + '<p style="margin:0 0 14px;color:#475569">' + escapeHtml_(a.paper_title || '') + ' (' + escapeHtml_(a.paper_code || '') + ')</p>'
    + '<table style="width:100%;border-collapse:collapse;font-size:13px">'
    + '<tr><td style="padding:6px;border:1px solid #E2E8F0"><strong>Candidate</strong></td><td style="padding:6px;border:1px solid #E2E8F0">' + escapeHtml_(a.candidate_name || 'Student') + '</td></tr>'
    + '<tr><td style="padding:6px;border:1px solid #E2E8F0"><strong>Net Score</strong></td><td style="padding:6px;border:1px solid #E2E8F0">' + Number(a.net_score || 0) + ' / ' + Number(a.max_marks || 0) + ' (' + Number(a.score_percent || 0).toFixed(1) + '%)</td></tr>'
    + '<tr><td style="padding:6px;border:1px solid #E2E8F0"><strong>Accuracy</strong></td><td style="padding:6px;border:1px solid #E2E8F0">' + Number(a.accuracy_percent || 0).toFixed(1) + '%</td></tr>'
    + '<tr><td style="padding:6px;border:1px solid #E2E8F0"><strong>Breakdown</strong></td><td style="padding:6px;border:1px solid #E2E8F0">' + Number(a.correct_count || 0) + ' Correct · ' + Number(a.wrong_count || 0) + ' Wrong · ' + Number(a.skipped_count || 0) + ' Skipped</td></tr>'
    + '</table>'
    + '<p style="margin:14px 0 0;font-size:12px"><a href="' + sheetUrl + '">View in Google Sheets</a></p>'
    + '</div>';
}

function getExpectedToken_() {
  return String(PropertiesService.getScriptProperties().getProperty('PAPERCRAFT_TOKEN') || '').trim();
}

function verifyToken_(incoming) {
  var expected = getExpectedToken_();
  if (!expected) return true;
  var actual = String(incoming || '').trim();
  if (actual.length !== expected.length) return false;
  var diff = 0;
  for (var i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ actual.charCodeAt(i);
  }
  return diff === 0;
}

function parseBody_(e) {
  if (!e || !e.postData || !e.postData.contents) return {};
  return JSON.parse(e.postData.contents);
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function escapeHtml_(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
