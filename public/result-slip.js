/*
 * result-slip.js - the school result slip (same design as the form teacher's slips).
 *
 *   ResultSlip.buildDocument({ kind, school, student, term, session, subjects,
 *                              summary, attendance, comments, verification, photoUrl })
 *     -> a complete HTML document (string) to show in an <iframe srcdoc>.
 *
 * The slip is drawn inside an iframe so no page CSS can change how it looks and so
 * "Print" prints only the slip. Its styles are copied from the form teacher page.
 *
 * kind: 'full' (terminal report) or 'midterm'.
 * verification (optional): { qr: <image data URL>, text: 'Scan to verify ...' }
 */
(function () {
  'use strict';

  var SLIP_CSS = ":root{\n  color-scheme: light;\n  --navy: #176345;\n  --navy-light: #104d36;\n  --gold: #d8ad55;\n  --cream: #f4f7f5;\n  --card: #ffffff;\n  --border: #e2eae5;\n  --text: #1d2c24;\n  --text-soft: #718078;\n  --pass: #18794e;\n  --pass-bg: #e5f5ec;\n  --fail: #b93838;\n  --fail-bg: #fff0ef;\n  --surface-soft: #f8faf8;\n  --shadow-sm: 0 2px 8px rgba(24, 55, 39, .045);\n  --shadow-md: 0 12px 34px rgba(24, 55, 39, .075);\n  --radius-card: 18px;\n  --radius-control: 11px;\n\n  /* motion tokens */\n  --ease-out-expo: cubic-bezier(.16,1,.3,1);\n  --ease-out-back: cubic-bezier(.34,1.56,.64,1);\n  --ease-spring: cubic-bezier(.21,.98,.42,1);\n}\n*{ box-sizing: border-box; }\nlabel{\n  display: block;\n  margin: 0 0 6px;\n  color: #596c61;\n  font-size: 10px;\n  font-weight: 900;\n  letter-spacing: .85px;\n  line-height: 1.4;\n  text-transform: uppercase;\n}\n@media print{.result-slip-page{\n    page-break-after: always;\n    break-after: page;\n    border: none !important;\n    border-radius: 0 !important;\n    padding: 0 !important;\n    margin: 0 !important;\n    box-shadow: none !important;\n  }.result-slip-page:last-child{ page-break-after: auto; break-after: auto; }.result-slip-page table{ font-size: 9pt !important; }.result-slip-page th, .result-slip-page td{\n    border: 1px solid #888 !important;\n    color: #111 !important;\n  }}\n.result-slip-page{position:relative;overflow:hidden;border:1px solid #dce7df!important;border-radius:18px!important;padding:25px!important;box-shadow:0 8px 24px rgba(23,63,45,.055)!important}\n.result-slip-page:before{content:\"\";position:absolute;top:0;left:0;right:0;height:5px;background:linear-gradient(90deg,#174d35,#3b8960,#d8ad55)}\n.slip-school-head{display:grid;grid-template-columns:58px 1fr;align-items:center;gap:13px;text-align:left!important;padding:8px 0 17px!important;margin-bottom:17px!important;border-bottom:2px solid #dce8df!important}\n.slip-crest{width:56px;height:56px;border-radius:15px;background:#174d35;color:#f2d58e;display:flex;align-items:center;justify-content:center;overflow:hidden;font-weight:900;font-size:16px}\n.slip-school-head h2{font-size:20px!important;line-height:1.15;margin:0!important;color:#173f2d!important}\n.slip-school-head p{margin:3px 0 0!important;color:#718078!important}\n.slip-kicker{font-size:9px!important;letter-spacing:1.3px;text-transform:uppercase;color:#8a9a8e!important;font-weight:900}\n.slip-student-head{display:flex;align-items:center;gap:13px;margin:0 0 17px;padding:13px;border-radius:13px;background:#f5f9f6}\n.slip-student-avatar{width:52px;height:52px;flex:0 0 52px;border-radius:14px;background:#dcece1;color:#174d35;display:flex;align-items:center;justify-content:center;overflow:hidden;font-weight:900}\n.slip-student-head h3{margin:0;color:#1d3d2c;font-size:17px}\n.slip-student-head p{margin:3px 0 0;color:#748278;font-size:10px}\n.slip-stat-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:9px;margin:0 0 18px!important}\n.slip-stat{padding:11px 12px;border:1px solid #e1eae3;border-radius:11px;background:#fff}\n.slip-stat span{display:block;color:#7b897f;font-size:9px;font-weight:900;text-transform:uppercase;letter-spacing:.55px}\n.slip-stat strong{display:block;margin-top:4px;color:#173f2d;font-size:17px;font-weight:900}\n.slip-subject-table{width:100%;border-collapse:collapse;font-size:10px!important}\n.slip-subject-table thead th{padding:10px 8px!important;background:#173f2d!important;color:#fff!important;border:0!important;font-size:9px!important;text-transform:uppercase;letter-spacing:.4px}\n.slip-subject-table tbody td{padding:9px 8px!important;border-bottom:1px solid #e8eee9!important}\n.slip-subject-table tbody tr:nth-child(even) td{background:#f7faf8}\n.slip-subject-table td:not(:first-child),.slip-subject-table th:not(:first-child){text-align:right!important;font-variant-numeric:tabular-nums}\n.slip-subject-table td:nth-child(4){font-weight:900;color:#173f2d}\n.slip-grade{display:inline-block;min-width:27px;padding:3px 7px;border-radius:6px;background:#e6f3e9;color:#176345;font-weight:900;text-align:center}\n.slip-comments{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:17px!important}\n.slip-comment{padding:12px;border:1px solid #e2eae4;border-radius:11px;background:#fbfdfb}\n.slip-comment label{margin:0 0 5px;color:#78877d;font-size:9px}\n.slip-comment p{margin:0;font-size:11px;line-height:1.5}\n.slip-footer{display:flex;justify-content:space-between;gap:10px;margin-top:22px;padding-top:10px;border-top:1px solid #e2eae4;color:#87948b;font-size:9px}\n@media(max-width:650px){.slip-stat-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.slip-comments{grid-template-columns:1fr}}\n@media print{.result-slip-page{min-height:0;break-after:page;page-break-after:always;border:0!important;border-radius:0!important;box-shadow:none!important;padding:5mm!important;margin:0!important}.result-slip-page:last-child{break-after:auto;page-break-after:auto}.slip-school-head h2{font-size:17pt!important}.slip-subject-table{font-size:8pt!important}.slip-subject-table thead th,.slip-subject-table tbody td{padding:5px 6px!important}}\n:root{color-scheme:light;--navy:#176b4b;--navy-light:#10553b;--gold:#d6b16d;--cream:#f4f7f5;--card:#fff;--border:#e3ebe6;--text:#182920;--text-soft:#748279;--surface-soft:#f7faf8;--pass:#168653;--pass-bg:#e8f6ee;--fail:#c23f48;--fail-bg:#fff0f0;--warn:#a96e0b;--warn-bg:#fff6e2;--shadow-sm:0 4px 14px rgba(20,54,37,.05);--shadow-md:0 18px 50px rgba(20,54,37,.075);--radius-card:21px;--radius-control:12px;--sec-btn-bg:#f5faf7;--sec-btn-border:#dce9e1}\nlabel{margin-bottom:8px;font-size:10px;letter-spacing:.95px}\n.result-slip-page{border:1px solid var(--border);border-radius:18px;background:#fff;color:#20352a;box-shadow:var(--shadow-sm);margin:0 0 20px;padding:24px}\n.result-slip-page[hidden]{display:none!important}\n@media print{.result-slip-page{display:block!important;break-after:page;page-break-after:always;border:0!important;border-radius:0!important;box-shadow:none!important;padding:3mm!important;margin:0!important}.result-slip-page:last-child{break-after:auto;page-break-after:auto}#allSlipsContainer.print-individual .result-slip-page{display:none!important}#allSlipsContainer.print-individual .result-slip-page.print-target{display:block!important}.result-slip-page table{font-size:8pt!important}.result-slip-page th,.result-slip-page td{border:1px solid #888!important;color:#111!important}}\n.result-slip-page{isolation:isolate;position:relative;background:#fff!important;color:#24372c!important;border:1px solid #d9e5dc!important;border-radius:18px!important;padding:25px 28px 20px!important;box-shadow:0 14px 34px rgba(19,59,38,.075)!important;overflow:hidden}\n.result-slip-page:before{height:7px;background:linear-gradient(90deg,#124a32 0%,#2c8b5d 58%,#d7b46d 100%)}\n.slip-watermark{position:absolute;z-index:-1;right:25px;top:170px;font-size:150px;line-height:1;font-weight:1000;letter-spacing:-12px;color:rgba(26,103,68,.035);pointer-events:none}\n.slip-report-topline{display:flex;justify-content:space-between;gap:12px;padding-bottom:8px;border-bottom:1px solid #e9efe9;color:#89988e;font-size:8px;font-weight:900;letter-spacing:1.15px}\n.slip-school-head{grid-template-columns:70px minmax(0,1fr) auto!important;gap:15px!important;align-items:center!important;padding:17px 0 15px!important;margin-bottom:13px!important;border-bottom:2px solid #1c6444!important}\n.slip-crest{width:68px;height:68px;border-radius:16px;background:#174d35;box-shadow:0 5px 14px rgba(23,77,53,.14);border:3px solid #f0f5f1}\n.slip-crest img{object-fit:contain!important;padding:4px;background:#fff}\n.slip-school-identity{min-width:0}\n.slip-school-head h2{font-family:Georgia,serif!important;font-size:clamp(19px,2.5vw,26px)!important;letter-spacing:-.35px!important}\n.slip-kicker{font-size:8px!important;letter-spacing:1.5px!important;color:#9b7b3d!important}\n.slip-school-head .slip-motto{font-family:Georgia,serif!important;font-size:11px!important;font-style:italic;color:#63786a!important}\n.slip-school-head .slip-contact{font-size:9px!important;line-height:1.45!important;color:#78867d!important}\n.slip-report-stamp{padding:8px 10px;border:1px solid #d6e3d9;border-radius:8px;color:#245b3d;text-align:center;font-size:8px;font-weight:1000;line-height:1.55;letter-spacing:1px}\n.slip-period-banner{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:14px 0;padding:10px 13px;border-radius:8px;background:#173f2d;color:#fff}\n.slip-period-banner span{font-size:8px;font-weight:900;letter-spacing:1.2px;color:#e2c98f}\n.slip-period-banner strong{font-size:11px;letter-spacing:.4px}\n.slip-student-panel{display:grid;grid-template-columns:58px minmax(0,1fr) auto;align-items:center;gap:13px;padding:13px 14px;border:1px solid #e2ebe4;border-radius:12px;background:#f8fbf8}\n.slip-student-avatar{width:56px;height:56px;flex-basis:56px;border:2px solid #fff;box-shadow:0 0 0 1px #dce8df;border-radius:12px}\n.slip-student-avatar img{object-fit:cover}\n.slip-student-name>span,.slip-student-reference>span{display:block;color:#8a978e;font-size:8px;font-weight:900;letter-spacing:.9px}\n.slip-student-name h3{margin:3px 0 0;font-family:Georgia,serif;font-size:18px;line-height:1.2;color:#173f2d}\n.slip-student-reference{text-align:right}\n.slip-student-reference strong{display:block;margin-top:4px;color:#244e35;font-size:11px}\n.slip-meta-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin:11px 0 19px}\n.slip-meta-item{padding:8px 10px;border-bottom:2px solid #e4ece6;background:#fbfcfb}\n.slip-meta-item span{display:block;color:#87948b;font-size:7px;font-weight:900;letter-spacing:.7px}\n.slip-meta-item strong{display:block;margin-top:3px;color:#344c3c;font-size:10px}\n.slip-section{margin-top:8px}\n.slip-section-heading{display:flex;align-items:center;gap:10px;margin:0 0 10px}\n.slip-section-heading>span{display:flex;width:27px;height:27px;align-items:center;justify-content:center;border-radius:8px;background:#eaf3ec;color:#236341;font-size:9px;font-weight:1000}\n.slip-section-heading h4{margin:0;color:#1b4830;font-family:Georgia,serif;font-size:15px}\n.slip-section-heading p{margin:1px 0 0;color:#87948b;font-size:9px}\n.slip-stat-grid{grid-template-columns:repeat(auto-fit,minmax(105px,1fr))!important;gap:7px!important;margin-bottom:13px!important}\n.slip-stat{padding:9px 10px!important;border-color:#e4ece6!important;border-radius:9px!important;background:#fff}\n.slip-stat span{font-size:7px!important;letter-spacing:.55px!important}\n.slip-stat strong{font-size:15px!important;color:#1a5034!important}\n.slip-stat strong small{font-size:9px;color:#87948b}\n.slip-stat-highlight{background:#f6faf7}\n.slip-subject-table{font-size:9px!important;border:1px solid #e0e9e2;border-radius:8px;overflow:hidden}\n.slip-subject-table thead th{padding:9px 7px!important;background:#214f37!important;font-size:7px!important;letter-spacing:.65px}\n.slip-subject-table tbody td{padding:8px 7px!important;color:#34483a}\n.slip-subject-table tbody td:first-child{font-weight:800;color:#263d2e}\n.slip-grade{background:#edf5ef;color:#1c6742}\n.slip-comments{margin-top:14px!important;gap:9px}\n.slip-comment{padding:10px 12px!important;border-radius:8px!important;background:#fbfcfb!important}\n.slip-comment label{font-size:7px!important;letter-spacing:.8px}\n.slip-comment p{font-size:10px!important;color:#34483a}\n.slip-signatures{display:grid;grid-template-columns:1fr .65fr 1fr;align-items:end;gap:20px;margin:23px 0 13px;min-height:65px}\n.slip-signature{text-align:center}\n.slip-sign-line{height:25px;border-bottom:1px solid #87968b;margin-bottom:5px}\n.slip-signature strong{display:block;color:#344b3b;font-size:9px}\n.slip-signature span{display:block;color:#98a39b;font-size:7px}\n.slip-signature-seal{display:flex;justify-content:center;align-items:center}\n.slip-seal{width:52px;height:52px;border:1px dashed #a8b9ad;border-radius:50%;display:flex;align-items:center;justify-content:center;text-align:center;color:#9aa99e;font-size:7px;font-weight:900;letter-spacing:.5px;line-height:1.35;transform:rotate(-12deg)}\n.slip-footer{margin-top:13px!important;padding-top:8px!important;border-top:1px solid #e3ebe5!important;color:#8a978e!important;font-size:7px!important}\n@media(max-width:650px){.slip-school-head{grid-template-columns:54px 1fr!important}.slip-crest{width:52px;height:52px}.slip-report-stamp{display:none}.slip-meta-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.slip-student-panel{grid-template-columns:48px 1fr}.slip-student-avatar{width:46px;height:46px;flex-basis:46px}.slip-student-reference{grid-column:2;text-align:left}.slip-signatures{gap:10px}.slip-watermark{font-size:90px}}\n@media print{.result-slip-page{width:100%!important;min-height:0!important;padding:5mm 5mm 4mm!important;margin:0!important;border:0!important;border-radius:0!important;box-shadow:none!important;break-after:page;page-break-after:always;overflow:visible!important}.result-slip-page:before{height:4px}.slip-school-head{padding:11px 0 10px!important;margin-bottom:9px!important}.slip-period-banner{margin:9px 0;padding:7px 10px}.slip-student-panel{padding:9px 11px}.slip-meta-grid{margin:8px 0 12px;gap:5px}.slip-meta-item{padding:6px 8px}.slip-stat-grid{gap:5px!important;margin-bottom:9px!important}.slip-stat{padding:7px 8px!important}.slip-subject-table thead th,.slip-subject-table tbody td{padding:6px 6px!important}.slip-comments{margin-top:10px!important}.slip-signatures{margin:16px 0 9px;min-height:52px}.slip-sign-line{height:20px}.slip-footer{margin-top:8px!important}.result-slip-page:last-child{break-after:auto;page-break-after:auto}.result-slip-page[hidden]{display:none!important}#allSlipsContainer.print-individual .result-slip-page:not(.print-target){display:none!important}}";

  var EXTRA_CSS = [
    'html,body{margin:0;padding:0;background:transparent}',
    "body{font-family:'Nunito',system-ui,sans-serif;color:#182920;font-size:14px;line-height:1.6;-webkit-font-smoothing:antialiased}",
    '.slip-doc{padding:2px}',
    '@media screen{.slip-school-head h2{font-size:26px!important}}',
    '@media screen and (max-width:650px){.slip-school-head h2{font-size:19px!important}}',
    '.slip-cards{display:none}',
    '.slip-grade.g-A,.slip-grade.g-B{background:#e6f3e9!important;color:#176345!important}',
    '.slip-grade.g-C{background:#fff2cf!important;color:#8a5a00!important}',
    '.slip-grade.g-D,.slip-grade.g-E{background:#ffe6d2!important;color:#a1470a!important}',
    '.slip-grade.g-F{background:#fdecec!important;color:#b93838!important}',
    '@media screen and (max-width:500px){.result-slip-page{padding:22px 16px 16px!important}.slip-stat-grid.slip-stats-many{grid-template-columns:repeat(2,minmax(0,1fr))!important}.slip-subject-table{display:none!important}.slip-cards{display:grid;gap:10px;margin-top:4px}.slip-card{border:1px solid #e2eae4;border-radius:10px;padding:12px 13px;background:#fff;break-inside:avoid}.slip-card-head{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:9px;padding-bottom:8px;border-bottom:1px solid #edf2ee}.slip-card-head strong{font-size:14px;color:#173f2d}.slip-card dl{display:grid;grid-template-columns:repeat(3,1fr);gap:9px 6px;margin:0;text-align:center}.slip-card dt{font-size:9px;letter-spacing:.5px;text-transform:uppercase;color:#78877d;font-weight:800}.slip-card dd{margin:2px 0 0;font-size:15px;font-weight:800;color:#1b3a2a}.slip-card .slip-grade,.slip-card .slip-remark{font-size:13px;min-width:28px;padding:4px 9px}}',
    '.result-slip-page{margin:0!important}',
    '.slip-verify{display:flex;align-items:center;gap:14px;margin-top:14px;padding:10px 12px;border:1px solid #e2eae4;border-radius:8px;background:#fbfcfb;break-inside:avoid}',
    '.slip-verify img{width:84px;height:84px;flex:0 0 84px;display:block;background:#fff;padding:3px;border:1px solid #e2eae4;border-radius:6px}',
    '.slip-verify strong{display:block;color:#1b4830;font-size:10px;letter-spacing:.4px}',
    '.slip-verify span{display:block;margin-top:3px;color:#78877d;font-size:9px;line-height:1.5}',
    '.slip-remark{display:inline-block;min-width:34px;padding:3px 7px;border-radius:6px;font-weight:900;text-align:center}',
    '.slip-remark.pass{background:#e6f3e9;color:#176345}',
    '.slip-remark.fail{background:#fdecec;color:#b93838}',
    '@media print{@page{size:A4 portrait;margin:8mm}html,body{background:#fff!important;-webkit-print-color-adjust:exact;print-color-adjust:exact}.slip-doc{padding:0}}'
  ].join('\n');

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function initials(name) {
    var parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    return (parts.slice(0, 2).map(function (w) { return w[0]; }).join('') || '?').toUpperCase();
  }
  function gradeClass(g) { var l = String(g || '').toUpperCase().replace(/[^A-F]/g, '').charAt(0); return l ? 'g-' + l : ''; }
  function card(name, pill, items) {
    return '<div class="slip-card"><div class="slip-card-head"><strong>' + esc(name) + '</strong>' + pill + '</div><dl>' +
      items.map(function (i) { return '<div><dt>' + i[0] + '</dt><dd>' + esc(dash(i[1])) + '</dd></div>'; }).join('') + '</dl></div>';
  }
  function dash(v) { return v === null || v === undefined || v === '' ? '\u2014' : v; }

  function pageHtml(o) {
    var kind = o.kind === 'midterm' ? 'midterm' : 'full';
    var school = o.school || {};
    var student = o.student || {};
    var subjects = o.subjects || [];
    var summary = o.summary || {};
    var comments = o.comments || {};
    var photoUrl = typeof o.photoUrl === 'function' ? o.photoUrl : function (u) { return u; };
    var schoolName = school.school_name || 'School';
    var term = o.term || '\u2014';
    var session = o.session || '\u2014';

    var logo = school.logo_url
      ? '<img src="' + esc(photoUrl(school.logo_url)) + '" alt="" style="width:100%;height:100%;object-fit:cover">'
      : esc(initials(schoolName));
    var avatar = student.photo_url
      ? '<img src="' + esc(photoUrl(student.photo_url)) + '" alt="" style="width:100%;height:100%;object-fit:cover">'
      : esc(initials(student.name || 'Student'));

    // school address, phone and email on one line (same as the form teacher slip)
    var details = [school.school_address, school.school_phone ? 'Tel: ' + school.school_phone : '', school.school_email]
      .filter(Boolean).map(esc).join(' \u00b7 ');

    var head =
      '<div class="slip-watermark" aria-hidden="true">' + esc(initials(schoolName)) + '</div>' +
      '<div class="slip-report-topline"><span>STUDENT PERFORMANCE REPORT</span><span>OFFICIAL SCHOOL COPY</span></div>' +
      '<header class="slip-school-head">' +
        '<div class="slip-crest">' + logo + '</div>' +
        '<div class="slip-school-identity">' +
          '<div class="slip-kicker">LEARNING \u2022 CHARACTER \u2022 EXCELLENCE</div>' +
          '<h2>' + esc(schoolName) + '</h2>' +
          (school.motto ? '<p class="slip-motto">' + esc(school.motto) + '</p>' : '') +
          (details ? '<p class="slip-contact">' + details + '</p>' : '') +
        '</div>' +
        '<div class="slip-report-stamp">' + (kind === 'midterm' ? 'MID-TERM<br>REPORT' : 'ACADEMIC<br>REPORT') + '</div>' +
      '</header>' +
      '<div class="slip-period-banner"><span>' + (kind === 'midterm' ? 'MID-TERM REPORT' : 'TERMINAL REPORT') + '</span><strong>' +
        esc(term) + ' \u00b7 ' + esc(session) + '</strong></div>' +
      '<section class="slip-student-panel">' +
        '<div class="slip-student-avatar">' + avatar + '</div>' +
        '<div class="slip-student-name"><span>STUDENT NAME</span><h3>' + esc(student.name || 'Student') + '</h3></div>' +
        '<div class="slip-student-reference"><span>STUDENT RECORD</span><strong>' + esc(dash(student.admission_no)) + '</strong></div>' +
      '</section>' +
      '<section class="slip-meta-grid">' + [
        ['CLASS', student.class || '\u2014'],
        ['ADMISSION NO.', student.admission_no || '\u2014'],
        ['TERM', term],
        ['ACADEMIC SESSION', session]
      ].map(function (p) {
        return '<div class="slip-meta-item"><span>' + p[0] + '</span><strong>' + esc(p[1]) + '</strong></div>';
      }).join('') + '</section>';

    var body;
    if (kind === 'midterm') {
      var total = 0, passed = 0, scored = 0;
      subjects.forEach(function (s) {
        if (s.total !== null && s.total !== undefined) { total += Number(s.total) || 0; scored++; }
        if (s.remark === 'Pass') passed++;
      });
      var maxObtainable = scored * 30;
      var avg = maxObtainable ? (total / maxObtainable * 100).toFixed(1) : null;
      var rows = subjects.map(function (s) {
        var cls = s.remark === 'Pass' ? 'pass' : (s.remark === 'Fail' ? 'fail' : '');
        return '<tr><td>' + esc(s.subject_name) + '</td><td>' + esc(dash(s.assignment)) + '</td><td>' + esc(dash(s.test)) +
          '</td><td>' + esc(dash(s.total)) + '</td><td><span class="slip-remark ' + cls + '">' + esc(dash(s.remark)) + '</span></td></tr>';
      }).join('');
      var midCards = subjects.map(function (s) {
        var cls = s.remark === 'Pass' ? 'pass' : (s.remark === 'Fail' ? 'fail' : '');
        return card(s.subject_name, '<span class="slip-remark ' + cls + '">' + esc(dash(s.remark)) + '</span>',
          [['Assignment', s.assignment], ['Test', s.test], ['Total', s.total]]);
      }).join('');
      body =
        '<section class="slip-section">' +
          '<div class="slip-section-heading"><span>01</span><div><h4>Mid-term performance</h4><p>Assignment and test summary (each out of 15)</p></div></div>' +
          '<div class="slip-stat-grid">' +
            '<div class="slip-stat"><span>Total score</span><strong>' + esc(total) + '<small> / ' + esc(maxObtainable) + '</small></strong></div>' +
            '<div class="slip-stat"><span>Average</span><strong>' + (avg === null ? '\u2014' : esc(avg) + '%') + '</strong></div>' +
            '<div class="slip-stat"><span>Subjects passed</span><strong>' + esc(passed) + '<small> / ' + esc(subjects.length) + '</small></strong></div>' +
          '</div>' +
          '<table class="slip-subject-table"><thead><tr><th>Subject</th><th>Assignment</th><th>Test</th><th>Total</th><th>Remark</th></tr></thead>' +
          '<tbody>' + (rows || '<tr><td colspan="5" style="text-align:center">No subject records available</td></tr>') + '</tbody></table>' +
          '<div class="slip-cards">' + midCards + '</div>' +
        '</section>';
    } else {
      var rowsFull = subjects.map(function (s) {
        return '<tr><td>' + esc(s.subject_name) + '</td><td>' + esc(dash(s.ca)) + '</td><td>' + esc(dash(s.exam)) +
          '</td><td>' + esc(dash(s.total)) + '</td><td>' + esc(dash(s.highest)) + '</td><td>' + esc(dash(s.position)) +
          '</td><td><span class="slip-grade ' + gradeClass(s.grade) + '">' + esc(s.grade || '\u2014') + '</span></td></tr>';
      }).join('');
      var fullCards = subjects.map(function (s) {
        return card(s.subject_name, '<span class="slip-grade ' + gradeClass(s.grade) + '">' + esc(s.grade || '\u2014') + '</span>',
          [['CA', s.ca], ['Exam', s.exam], ['Total', s.total], ['Highest', s.highest], ['Position', s.position]]);
      }).join('');
      var att = o.attendance ? esc(dash(o.attendance.present)) + ' / ' + esc(dash(o.attendance.total_days)) : '\u2014';
      var grade = summary.grade ? '<div class="slip-stat slip-stat-highlight"><span>Overall grade</span><strong>' + esc(summary.grade) + '</strong></div>' : '';
      var remark = summary.remark ? '<div class="slip-stat slip-stat-highlight"><span>Overall remark</span><strong>' + esc(summary.remark) + '</strong></div>' : '';
      body =
        '<section class="slip-section">' +
          '<div class="slip-section-heading"><span>01</span><div><h4>Academic performance</h4><p>Subject-by-subject assessment summary</p></div></div>' +
          '<div class="slip-stat-grid slip-stats-many">' +
            '<div class="slip-stat"><span>Total score</span><strong>' + esc(dash(summary.total_score)) + '<small> / ' + esc(dash(summary.max_obtainable)) + '</small></strong></div>' +
            '<div class="slip-stat"><span>Average</span><strong>' + esc(dash(summary.average)) + (summary.average !== undefined && summary.average !== null ? '%' : '') + '</strong></div>' +
            '<div class="slip-stat"><span>Class position</span><strong>' + esc(dash(summary.class_position)) + '<small> / ' + esc(dash(summary.class_size)) + '</small></strong></div>' +
            '<div class="slip-stat"><span>Attendance</span><strong>' + att + '</strong></div>' + grade + remark +
          '</div>' +
          '<table class="slip-subject-table"><thead><tr><th>Subject</th><th>CA</th><th>Exam</th><th>Total</th><th>Highest</th><th>Position</th><th>Grade</th></tr></thead>' +
          '<tbody>' + (rowsFull || '<tr><td colspan="7" style="text-align:center">No subject records available</td></tr>') + '</tbody></table>' +
          '<div class="slip-cards">' + fullCards + '</div>' +
        '</section>' +
        ((comments.form_teacher || comments.principal)
          ? '<section class="slip-comments">' +
              (comments.form_teacher ? '<div class="slip-comment"><label>FORM TEACHER\'S COMMENT</label><p>' + esc(comments.form_teacher) + '</p></div>' : '') +
              (comments.principal ? '<div class="slip-comment"><label>PRINCIPAL\'S COMMENT</label><p>' + esc(comments.principal) + '</p></div>' : '') +
            '</section>'
          : '');
    }

    var verify = o.verification && o.verification.qr
      ? '<section class="slip-verify"><img src="' + esc(o.verification.qr) + '" alt="Result verification QR code">' +
          '<div><strong>VERIFY THIS RESULT</strong><span>' + esc(o.verification.text || '') + '</span></div></section>'
      : '';

    var issued = o.issuedDate || new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
    var foot =
      '<section class="slip-signatures">' +
        '<div class="slip-signature"><div class="slip-sign-line"></div><strong>Form Teacher</strong><span>Signature &amp; date</span></div>' +
        '<div class="slip-signature slip-signature-seal"><div class="slip-seal">SCHOOL<br>SEAL</div></div>' +
        '<div class="slip-signature"><div class="slip-sign-line"></div><strong>Principal</strong><span>Signature &amp; date</span></div>' +
      '</section>' + verify +
      '<footer class="slip-footer"><span>Generated from the school academic record</span><span>' +
        esc(term) + ' \u00b7 ' + esc(session) + ' &nbsp;|&nbsp; Issued ' + esc(issued) + '</span></footer>';

    return '<article class="result-slip-page">' + head + body + foot + '</article>';
  }

  function buildDocument(o) {
    return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<link rel="preconnect" href="https://fonts.googleapis.com">' +
      '<link href="https://fonts.googleapis.com/css2?family=Nunito:wght@400;600;700;800;900&display=swap" rel="stylesheet">' +
      '<style>' + SLIP_CSS + '\n' + EXTRA_CSS + '</style></head><body><div class="slip-doc">' + pageHtml(o) + '</div></body></html>';
  }

  window.ResultSlip = { buildDocument: buildDocument, pageHtml: pageHtml, css: SLIP_CSS + '\n' + EXTRA_CSS };
})();
