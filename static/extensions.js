/* PaperCraft Studio — Extensions Module
 * - Dual Portal Login Gate (Student Registration + Faculty User ID login via server-side auth)
 * - Explicit Log In & Log Out (revokes server session token & stops active Video Lock)
 * - Student Access Denied guard on all Faculty views (UI + backed by server 403 RBAC)
 * - Faculty Registered Students data log & KPI summary (+ authenticated CSV export)
 * - Fixed Builder Syllabus Identification (PDF/DOCX/TXT upload, live paste detect,
 *   Unit + Topics preview table, synced Total Marks & Live Balance validation)
 * - Complete Video Unlocking bar button + violation overlay + Faculty override audit logging
 * - College Portal, 5-Stage ETL Pipeline, Business Analytics, Bank Edit/PYQ & Review Auto-Correct
 */
(() => {
  "use strict";

  const FACULTY_ONLY_TABS = new Set(["builder", "pipeline", "bank", "analytics", "review", "students", "export"]);
  const TOKEN_KEY = "pc_portal_token";

  const extState = {
    catalog: { courses: {}, patterns: [] },
    college: { course: "BBA Business Analytics", subject: "Business Statistics", sem: "5", units: "" },
    pipelineRaw: "",
    pipelineSyl: "",
    pipelineOut: null,
    analyticsTab: "descriptive",
    analyticsData: null,
    analyticsPaperId: "",
    students: [],
    portalRole: null, // "faculty" | "student" | null (unauthenticated -> show Login Gate)
    portalToken: sessionStorage.getItem(TOKEN_KEY) || "",
    activeStudent: null,
    activeFaculty: null,
    suggestions: {},
    pendingUnits: null,
  };

  function app() {
    return window.PCApp;
  }

  function esc(s) {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function setToken(tok) {
    extState.portalToken = tok || "";
    if (tok) sessionStorage.setItem(TOKEN_KEY, tok);
    else sessionStorage.removeItem(TOKEN_KEY);
    if (app()?.state) app().state.authToken = tok || "";
  }

  async function logStudentEvent(eventText) {
    if (extState.portalRole !== "student" || !extState.activeStudent?.roll) return;
    try {
      await app().api("/api/students/event", {
        method: "POST",
        body: JSON.stringify({ roll: extState.activeStudent.roll, event: eventText }),
      });
    } catch (_) {}
  }

  /* ---------------- Dual Portal Login Gate & Logout ---------------- */

  function ensurePortalGateDom() {
    if (document.getElementById("portal-gate-screen")) return;
    const gate = document.createElement("div");
    gate.id = "portal-gate-screen";
    gate.className = "portal-gate hidden";
    gate.innerHTML = `
      <div class="portal-gate-shell">
        <div class="portal-gate-hero">
          <div>
            <h1>PaperCraft Studio</h1>
            <p>Choose your portal to sign in. Students can attempt published exams with Video Lock protection; Faculty manage blueprints, students, analytics, and exports.</p>
          </div>
          <span class="badge badge-neutral" style="background:rgba(255,255,255,0.2);color:#fff;border-color:rgba(255,255,255,0.35)">Role-Based Access</span>
        </div>

        <div class="portal-gate-grid">
          <form class="portal-card" id="gate-student-form">
            <span class="portal-card-kicker">Student Portal</span>
            <h2>Student Registration &amp; Sign In</h2>
            <p class="field-hint">Register with your roll number to take published practice exams, unlock answer keys after submission, and view your performance. Faculty tools are denied.</p>
            <div class="field"><label for="gs-name">Full Name</label><input id="gs-name" class="input-control" required maxlength="60" placeholder="e.g. Aarav Sharma"></div>
            <div class="field"><label for="gs-roll">Roll Number</label><input id="gs-roll" class="input-control mono" required maxlength="24" placeholder="e.g. 24BBA014"></div>
            <div class="form-row-2">
              <div class="field"><label for="gs-course">Course</label><input id="gs-course" class="input-control" required value="BBA Business Analytics"></div>
              <div class="field"><label for="gs-sem">Semester</label><input id="gs-sem" type="number" min="1" max="8" class="input-control mono" required value="5"></div>
            </div>
            <div class="portal-error hidden" id="gs-error"></div>
            <button type="submit" class="btn btn-primary full-w">Register &amp; Enter Student Portal</button>
          </form>

          <form class="portal-card" id="gate-faculty-form">
            <span class="portal-card-kicker">Faculty Portal</span>
            <h2>Faculty Sign In</h2>
            <p class="field-hint">Restricted to teaching staff. Grants access to Paper Builder, Syllabus Parser, Data Pipeline, Question Bank, Analytics, Review Gate, Registered Students log, and Exports.</p>
            <div class="field"><label for="gf-id">Faculty User ID (or Teacher Email)</label><input id="gf-id" class="input-control mono" required autocomplete="off" placeholder="Enter Faculty User ID"></div>
            <div class="field"><label for="gf-pw">Password</label><input id="gf-pw" type="password" class="input-control" required autocomplete="current-password" placeholder="Enter password"></div>
            <div class="portal-error hidden" id="gf-error"></div>
            <button type="submit" class="btn btn-primary full-w">Sign In to Faculty Portal</button>
          </form>
        </div>
      </div>`;
    document.body.appendChild(gate);

    document.getElementById("gate-student-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = document.getElementById("gs-error");
      errEl.classList.add("hidden");
      try {
        const res = await fetch("/api/students/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: document.getElementById("gs-name").value.trim(),
            roll: document.getElementById("gs-roll").value.trim().toUpperCase(),
            course: document.getElementById("gs-course").value.trim(),
            semester: String(document.getElementById("gs-sem").value),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.detail || "Registration failed.");
        extState.portalRole = "student";
        extState.activeStudent = data.student || data;
        extState.activeFaculty = null;
        setToken(data.token);
        hidePortalGate();
        applyPortalMode();
        await reloadScopedData();
        app()?.switchTab("exams");
        app()?.toast(`Welcome, ${extState.activeStudent.name} (${extState.activeStudent.roll})!`, "ok");
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove("hidden");
      }
    });

    document.getElementById("gate-faculty-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = document.getElementById("gf-error");
      errEl.classList.add("hidden");
      try {
        const res = await fetch("/api/auth/faculty-login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            user_id: document.getElementById("gf-id").value.trim(),
            password: document.getElementById("gf-pw").value,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.detail || "Invalid Faculty User ID or password.");
        document.getElementById("gf-pw").value = "";
        extState.portalRole = "faculty";
        extState.activeFaculty = data.user;
        extState.activeStudent = null;
        setToken(data.token);
        if (app()?.state) app().state.currentUser = data.user;
        hidePortalGate();
        applyPortalMode();
        await reloadScopedData();
        app()?.switchTab("exams");
        app()?.toast(`Signed in to Faculty Portal (${data.user.name}).`, "ok");
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove("hidden");
      }
    });
  }

  function showPortalGate() {
    ensurePortalGateDom();
    document.body.classList.add("portal-locked");
    document.getElementById("portal-gate-screen").classList.remove("hidden");
  }

  function hidePortalGate() {
    document.body.classList.remove("portal-locked");
    document.getElementById("portal-gate-screen")?.classList.add("hidden");
  }

  async function reloadScopedData() {
    const A = app();
    if (!A) return;
    try {
      const [papers, attData, overview] = await Promise.all([
        A.api("/api/papers").catch(() => []),
        A.api("/api/attempts").catch(() => ({ summary: null, attempts: [] })),
        A.api("/api/overview").catch(() => null),
      ]);
      A.state.papers = Array.isArray(papers) ? papers : [];
      if (A.state.papers.length && !A.state.papers.some((p) => p.id === A.state.activePaperId)) {
        A.state.activePaperId = A.state.papers[0].id;
      }
      A.state.attemptsSummary = attData.summary;
      A.state.attempts = attData.attempts || [];
      A.populatePaperSelects();
      if (overview?.counts) {
        const badge = document.getElementById("nav-perf-badge");
        if (badge) badge.textContent = A.state.attempts.length;
      }
    } catch (_) {}
  }

  async function performLogout() {
    window.PCFaceUnlock?.stopCamera?.();
    if (window.PCVideoLock && window.PCVideoLock.getAudit().active) {
      window.PCVideoLock.stop();
    }
    try {
      await fetch("/api/auth/logout", {
        method: "POST",
        headers: extState.portalToken ? { Authorization: `Bearer ${extState.portalToken}` } : {},
      });
    } catch (_) {}
    setToken("");
    extState.portalRole = null;
    extState.activeStudent = null;
    extState.activeFaculty = null;
    document.body.classList.remove("student-portal");
    document.getElementById("origin-account-menu")?.classList.add("hidden");
    showPortalGate();
    app()?.toast("Logged out cleanly.", "info");
  }

  function applyPortalMode() {
    const isStu = extState.portalRole === "student";
    document.body.classList.toggle("student-portal", isStu);
    const badge = document.getElementById("menu-portal-badge");
    if (badge) badge.textContent = isStu ? "Student" : "Faculty";
    const lbl = document.getElementById("current-user-label");
    if (isStu && extState.activeStudent) {
      if (lbl) lbl.textContent = `${extState.activeStudent.name.split(" ")[0]} (${extState.activeStudent.roll})`;
      const nameInp = document.getElementById("take-candidate-name");
      if (nameInp) nameInp.value = extState.activeStudent.name;
      const roleEl = document.getElementById("menu-user-role");
      if (roleEl) roleEl.textContent = `Student · ${extState.activeStudent.roll}`;
      const nmEl = document.getElementById("menu-user-name");
      if (nmEl) nmEl.textContent = extState.activeStudent.name;
    } else if (extState.portalRole === "faculty") {
      const name = extState.activeFaculty?.name || app()?.state?.currentUser?.name || "Faculty Portal";
      if (lbl) lbl.textContent = name;
      const roleEl = document.getElementById("menu-user-role");
      if (roleEl) roleEl.textContent = extState.activeFaculty?.department || "Faculty Portal";
      const nmEl = document.getElementById("menu-user-name");
      if (nmEl) nmEl.textContent = name;
    }
    app()?.renderExamGrid?.();
  }

  function showAccessDenied(attemptedTab) {
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === "panel-access-denied"));
    document.querySelectorAll(".nav-tab, .wf-step, .wf-link").forEach((b) => b.classList.remove("active"));
    const root = document.getElementById("panel-access-denied");
    if (!root) return;
    root.innerHTML = `
      <div class="access-denied-card">
        <span class="access-denied-code">403 &middot; ACCESS DENIED</span>
        <h1 style="font-family:var(--font-serif);color:var(--heading);margin-bottom:8px">Faculty Portal Only</h1>
        <p class="field-hint" style="margin-bottom:18px">
          Signed-in students cannot access <strong>${esc(attemptedTab)}</strong> or any Faculty management data (including registered student logs, question bank edits, analytics, and unpublished papers).
        </p>
        <div class="gas-action-row" style="justify-content:center">
          <button type="button" class="btn btn-primary" id="btn-ad-back">Back to Student Portal</button>
          <button type="button" class="btn btn-secondary" id="btn-ad-logout">Log Out &amp; Sign In as Faculty</button>
        </div>
      </div>`;
    document.getElementById("btn-ad-back").onclick = () => app()?.switchTab("exams");
    document.getElementById("btn-ad-logout").onclick = () => performLogout();
  }

  async function restoreSessionOnBoot() {
    if (!extState.portalToken) {
      showPortalGate();
      return;
    }
    try {
      const res = await fetch("/api/auth/session", {
        headers: { Authorization: `Bearer ${extState.portalToken}` },
      });
      const data = await res.json();
      if (!data.authenticated) {
        setToken("");
        showPortalGate();
        return;
      }
      extState.portalRole = data.role;
      if (data.role === "student") extState.activeStudent = data.student;
      else extState.activeFaculty = data.user;
      if (app()?.state) app().state.authToken = extState.portalToken;
      hidePortalGate();
      applyPortalMode();
      await reloadScopedData();
    } catch (_) {
      showPortalGate();
    }
  }

  /* ---------------- Navigation Hook (with RBAC Guard) ---------------- */

  function activateExtraTab(tab) {
    if (extState.portalRole === "student" && FACULTY_ONLY_TABS.has(tab)) {
      return showAccessDenied(tab);
    }
    if (tab !== "faceunlock") window.PCFaceUnlock?.stopCamera?.();
    if (tab === "faceunlock") window.PCVideoLock?.enterFaceUnlock?.();
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `panel-${tab}`));
    document.querySelectorAll(".nav-tab").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll("[data-ext-tab]").forEach((b) => b.classList.toggle("active", b.dataset.extTab === tab));
    document.querySelectorAll(".wf-step, .wf-link").forEach((b) => b.classList.toggle("active", b.dataset.wfTab === tab || b.dataset.extTab === tab));
    if (tab === "college") renderCollegePanel();
    if (tab === "pipeline") renderPipelinePanel();
    if (tab === "analytics") loadAndRenderAnalytics();
    if (tab === "students") loadAndRenderStudents();
    if (tab === "faceunlock") window.PCFaceUnlock?.renderPanel?.();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  /* ---------------- 1. College & University Portal ---------------- */

  async function ensureCatalog() {
    if (Object.keys(extState.catalog.courses).length) return;
    try {
      extState.catalog = await app().api("/api/college/catalog");
    } catch (_) {}
  }

  function defaultUnitsForCollege() {
    const c = extState.college;
    const list = extState.catalog.courses?.[c.course]?.[c.subject] || ["Unit 1", "Unit 2", "Unit 3", "Unit 4", "Unit 5"];
    return list.join("\n");
  }

  async function renderCollegePanel() {
    const root = document.getElementById("panel-college");
    if (!root || !app()) return;
    await ensureCatalog();
    const A = app();
    const c = extState.college;
    const isStudent = extState.portalRole === "student";
    const courses = Object.keys(extState.catalog.courses);
    if (!courses.includes(c.course) && courses.length) c.course = courses[0];
    const subjects = Object.keys(extState.catalog.courses[c.course] || {});
    if (!subjects.includes(c.subject) && subjects.length) c.subject = subjects[0];

    const collegePapers = A.state.papers.filter((p) => {
      const matchKind = p.paper_kind === "college" || (p.tier === "Custom" && /Sem |Unit Test|Mid-Term|Semester/i.test(`${p.exam_name} ${p.title}`));
      return isStudent ? true : matchKind;
    });

    if (isStudent) {
      root.innerHTML = `
        <div class="page-head">
          <div>
            <h1>All Available Exams &amp; Papers</h1>
            <p class="section-sub">Every competitive, college, and practice exam paper is open to attempt — answer keys and step-by-step solutions unlock after you submit.</p>
          </div>
          <div class="page-head-actions">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-col-browse-exams">Browse All 37 Exam Tracks &rarr;</button>
          </div>
        </div>
        <div class="card-grid-3">
          ${collegePapers.map((p) => `
            <article class="surface aside-block">
              <div class="label-row">
                <span class="badge badge-tier-custom">${esc(p.paper_code)}</span>
                ${p.video_lock_required ? `<span class="badge badge-warn">Video Lock Required</span>` : p.is_published ? `<span class="badge badge-ok">Published</span>` : `<span class="badge badge-ok">Available</span>`}
              </div>
              <h3 style="margin-top:8px">${esc(p.title)}</h3>
              <p class="field-hint">${esc(p.exam_name || "")} · ${p.total_marks} marks · ${p.duration_minutes} min</p>
              <button type="button" class="btn btn-primary btn-sm mt-sm" data-col-open-take="${esc(p.id)}">Take Exam &rarr;</button>
            </article>`).join("") || `<div class="surface aside-block" style="grid-column:1/-1"><h3>No exam papers yet</h3><p class="field-hint">Open the <strong>Exams</strong> directory and tap <strong>Take Exam &rarr;</strong> on any exam track to start immediately.</p></div>`}
        </div>`;
      document.getElementById("btn-col-browse-exams")?.addEventListener("click", () => A.switchTab("exams"));
      root.querySelectorAll("[data-col-open-take]").forEach((b) =>
        b.addEventListener("click", () => {
          A.state.activePaperId = b.dataset.colOpenTake;
          A.switchTab("take");
          A.startTakeExam(b.dataset.colOpenTake);
        })
      );
      return;
    }

    const opt = (arr, val) => arr.map((x) => `<option value="${esc(x)}" ${x === val ? "selected" : ""}>${esc(x)}</option>`).join("");
    root.innerHTML = `
      <div class="page-head">
        <div>
          <h1>College &amp; University Portal</h1>
          <p class="section-sub">Pick a course, subject, semester, and exam pattern to pre-fill the Paper Builder with university units.</p>
        </div>
        <span class="badge badge-tier-custom">Semester Blueprints</span>
      </div>
      <div class="surface aside-block">
        <div class="step-section-head">
          <span class="step-badge">01</span>
          <div><h3>Course &amp; Subject Syllabus</h3></div>
        </div>
        <div class="form-row-3">
          <div class="field"><label for="col-course">Course</label><select id="col-course" class="input-control">${opt(courses, c.course)}</select></div>
          <div class="field"><label for="col-subject">Subject</label><select id="col-subject" class="input-control">${opt(subjects, c.subject)}</select></div>
          <div class="field"><label for="col-sem">Semester</label><select id="col-sem" class="input-control">${opt(["1", "2", "3", "4", "5", "6", "7", "8"], c.sem)}</select></div>
        </div>
        <div class="field mt-sm">
          <label for="col-units">Units (one per line — replace with your university syllabus anytime)</label>
          <textarea id="col-units" class="input-control textarea-sm" rows="5">${esc(c.units || defaultUnitsForCollege())}</textarea>
        </div>
      </div>

      <div class="step-section-head" style="margin-top:18px">
        <span class="step-badge">02</span>
        <div><h3>Select Exam Pattern</h3></div>
      </div>
      <div class="card-grid-3">
        ${(extState.catalog.patterns || []).map((p) => `
          <article class="surface aside-block velocity-tilt-card">
            <span class="badge badge-neutral">${esc(p.scope_label)}</span>
            <h3 style="margin-top:8px">${esc(p.label)}</h3>
            <p class="field-hint">${p.total_questions} questions · ${p.total_marks} marks · ${p.duration_minutes} minutes</p>
            <p class="field-hint">A: ${p.counts[0]}&times;${p.marks_each[0]}M · B: ${p.counts[1]}&times;${p.marks_each[1]}M · C: ${p.counts[2]}&times;${p.marks_each[2]}M</p>
            <button type="button" class="btn btn-primary btn-sm mt-sm" data-col-pattern="${esc(p.id)}">Use Pattern in Builder &rarr;</button>
          </article>`).join("")}
      </div>

      <div class="surface aside-block" style="margin-top:18px">
        <h3>Your College Papers</h3>
        ${collegePapers.length ? collegePapers.map((p) => `
          <div class="ext-row">
            <div>
              <strong>${esc(p.title)}</strong> · <span class="mono">${esc(p.paper_code)}</span>
              <div class="field-hint">${esc(p.exam_name || "")} · ${p.total_marks} marks · ${p.duration_minutes} min</div>
            </div>
            <div style="display:flex;align-items:center;gap:6px">
              ${p.is_published ? `<span class="badge badge-ok">Published</span>` : `<span class="badge badge-neutral">Draft</span>`}
              ${p.video_lock_required ? `<span class="badge badge-warn">Video Lock</span>` : ""}
              <button type="button" class="btn btn-secondary btn-sm" data-col-review="${esc(p.id)}">Review</button>
            </div>
          </div>`).join("") : `<p class="field-hint">No college papers generated yet. Pick an exam pattern above to launch the Builder.</p>`}
      </div>`;

    document.getElementById("col-course")?.addEventListener("change", (e) => {
      c.course = e.target.value;
      c.subject = Object.keys(extState.catalog.courses[c.course] || {})[0] || "";
      c.units = "";
      renderCollegePanel();
    });
    document.getElementById("col-subject")?.addEventListener("change", (e) => {
      c.subject = e.target.value;
      c.units = "";
      renderCollegePanel();
    });
    document.getElementById("col-sem")?.addEventListener("change", (e) => { c.sem = e.target.value; });
    document.getElementById("col-units")?.addEventListener("input", (e) => { c.units = e.target.value; });
    root.querySelectorAll("[data-col-review]").forEach((b) =>
      b.addEventListener("click", () => {
        A.state.activePaperId = b.dataset.colReview;
        A.populatePaperSelects();
        A.switchTab("review");
      })
    );
    root.querySelectorAll("[data-col-pattern]").forEach((b) =>
      b.addEventListener("click", () => {
        const pat = extState.catalog.patterns.find((x) => x.id === b.dataset.colPattern);
        if (!pat) return;
        const unitLines = (c.units || defaultUnitsForCollege()).split("\n").map((s) => s.trim()).filter(Boolean).slice(pat.unit_slice[0], pat.unit_slice[1]);
        if (!unitLines.length) return A.toast("Add at least one unit.", "warn");
        const totalM = pat.total_marks;
        const totalQ = pat.total_questions;
        const baseM = Math.floor(totalM / unitLines.length);
        const remM = totalM - baseM * unitLines.length;
        const baseQ = Math.floor(totalQ / unitLines.length);
        const remQ = totalQ - baseQ * unitLines.length;
        A.state.blueprintUnits = unitLines.map((name, i) => ({
          name,
          marks: baseM + (i < remM ? 1 : 0),
          question_count: Math.max(1, baseQ + (i < remQ ? 1 : 0)),
        }));
        A.state.activePaperKind = "college";
        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        setVal("bp-title-input", `${pat.title} — ${c.subject}`);
        setVal("bp-total-marks", totalM);
        setVal("bp-duration", pat.duration_minutes);
        setVal("bp-neg-marking", 0);
        setVal("bp-exam-select", "custom");
        A.state.customExamName = `${c.course} · Sem ${c.sem} · ${c.subject}`;
        A.renderBlueprintUnits();
        A.validateBlueprintLive?.();
        A.switchTab("builder");
        A.toast(`Loaded ${pat.label} (${unitLines.length} units, ${totalM} marks) into Builder!`, "ok");
      })
    );
  }

  /* ---------------- 2. 5-Stage ETL Data Pipeline ---------------- */

  async function renderPipelinePanel() {
    const root = document.getElementById("panel-pipeline");
    if (!root || !app()) return;
    const A = app();
    if (!extState.pipelineSyl) {
      try {
        const sample = await A.api("/api/pipeline/sample");
        extState.pipelineSyl = sample.syllabus_text;
      } catch (_) {}
    }
    const o = extState.pipelineOut;
    const stageCard = (num, title, bodyHtml) => `
      <details class="surface aside-block ext-stage" ${o ? "open" : ""}>
        <summary><span class="step-badge" style="margin-right:8px">${num}</span><strong>${esc(title)}</strong> <span class="badge ${o ? "badge-ok" : "badge-warn"}" style="margin-left:auto">${o ? "Done" : "Waiting"}</span></summary>
        <div class="mt-sm">${o ? bodyHtml : `<p class="field-hint">Run the pipeline to inspect this stage.</p>`}</div>
      </details>`;
    const renderTable = (head, rows) => `
      <div class="table-wrap"><table class="data-table"><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead>
      <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
    const renderMatrix = (rows, cols) => renderTable(
      ["Unit", ...cols, "Total"],
      rows.map((r) => [r.unit, ...cols.map((k) => r.counts[k] || 0), r.total])
    );

    root.innerHTML = `
      <div class="page-head">
        <div>
          <h1>Data Pipeline (5-Stage ETL)</h1>
          <p class="section-sub">Clean messy CSV/JSON/TXT question archives, fix typos, deduplicate, map syllabus topics, discretise difficulty (1–10), and commit directly into the Question Bank.</p>
        </div>
      </div>
      <div class="ext-flow-ribbon">
        ${["1. Clean", "2. Transform", "3. Integrate", "4. Discretise", "5. Model & Analyse"].map((s) => `<span class="ext-flow-step ${o ? "on" : ""}">${s}</span>`).join('<span class="wf-arrow">&rarr;</span>')}
      </div>
      <div class="surface aside-block">
        <div class="form-row-2">
          <div class="field"><label for="pipe-file">Upload Questions / PYQs (.csv, .json, .txt)</label><input type="file" id="pipe-file" class="input-control" accept=".csv,.json,.txt"></div>
          <div class="field"><label for="pipe-syl-file">Upload Syllabus (.txt, .csv)</label><input type="file" id="pipe-syl-file" class="input-control" accept=".txt,.csv"></div>
        </div>
        <div class="field mt-sm">
          <label for="pipe-raw">Question Data (CSV headers: question, unit, marks, difficulty, answer, year, topic, options separated by |)</label>
          <textarea id="pipe-raw" class="input-control mono textarea-sm" rows="6" placeholder="Paste CSV, JSON array, or one question per line…">${esc(extState.pipelineRaw)}</textarea>
        </div>
        <div class="field mt-sm">
          <label for="pipe-syl">Syllabus Topic Map ("Unit: topic, topic")</label>
          <textarea id="pipe-syl" class="input-control textarea-sm" rows="3">${esc(extState.pipelineSyl)}</textarea>
        </div>
        <div class="gas-action-row mt-sm">
          <button type="button" class="btn btn-primary" id="btn-pipe-run">Run 5-Stage Pipeline</button>
          <button type="button" class="btn btn-secondary" id="btn-pipe-sample">Load Messy Sample</button>
          ${o && o.records.length ? `<button type="button" class="btn btn-secondary" id="btn-pipe-commit">Add ${o.records.length} to Question Bank</button>` : ""}
        </div>
      </div>
      <div class="ext-stages-stack">
        ${stageCard("01", "Data Cleaning", o ? `<ul>${o.logs.clean.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "")}
        ${stageCard("02", "Data Transformation", o ? `<ul>${o.logs.transform.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "")}
        ${stageCard("03", "Data Integration & Topic Mapping", o ? `<ul>${o.logs.integrate.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>${renderTable(["Question", "Unit", "Topic", "Marks", "Source", "Year"], o.records.slice(0, 40).map((r) => [r.question_text, r.unit, r.topic, r.marks, r.source.toUpperCase(), r.year || "–"]))}` : "")}
        ${stageCard("04", "Discretisation (Score 1–10 → Easy/Medium/Hard)", o ? renderTable(["Question", "Score", "Bucket", "Marks Band", "Needs Review"], o.records.slice(0, 40).map((r) => [r.question_text, r.diff_score, r.difficulty, r.marks_band, r.needs_review ? "Yes" : "No"])) : "")}
        ${stageCard("05", "Modelling & Analysis Matrices", o ? `<h4>Unit &times; Difficulty</h4>${renderMatrix(o.matrices.unit_by_difficulty, ["Easy", "Medium", "Hard"])}<h4 class="mt-sm">Unit &times; Marks Band</h4>${renderMatrix(o.matrices.unit_by_marks, ["1 mark", "2-3 marks", "4+ marks"])}` : "")}
      </div>`;

    document.getElementById("pipe-raw")?.addEventListener("input", (e) => { extState.pipelineRaw = e.target.value; });
    document.getElementById("pipe-syl")?.addEventListener("input", (e) => { extState.pipelineSyl = e.target.value; });
    document.getElementById("pipe-file")?.addEventListener("change", async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      if (f.size > 1e6) return A.toast("Use a file under 1 MB.", "warn");
      extState.pipelineRaw = await f.text();
      extState.pipelineOut = null;
      renderPipelinePanel();
    });
    document.getElementById("pipe-syl-file")?.addEventListener("change", async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      extState.pipelineSyl = await f.text();
      extState.pipelineOut = null;
      renderPipelinePanel();
    });
    document.getElementById("btn-pipe-sample")?.addEventListener("click", async () => {
      const sample = await A.api("/api/pipeline/sample");
      extState.pipelineRaw = sample.raw;
      extState.pipelineSyl = sample.syllabus_text;
      extState.pipelineOut = null;
      renderPipelinePanel();
      A.toast("Loaded messy CSV sample.", "info");
    });
    document.getElementById("btn-pipe-run")?.addEventListener("click", async () => {
      try {
        extState.pipelineOut = await A.api("/api/pipeline/run", {
          method: "POST",
          body: JSON.stringify({ raw: extState.pipelineRaw, syllabus_text: extState.pipelineSyl }),
        });
        renderPipelinePanel();
        A.toast(`Processed ${extState.pipelineOut.records.length} clean record(s).`, "ok");
      } catch (err) {
        A.toast(err.message, "error");
      }
    });
    document.getElementById("btn-pipe-commit")?.addEventListener("click", async () => {
      try {
        const res = await A.api("/api/pipeline/commit", {
          method: "POST",
          body: JSON.stringify({ records: extState.pipelineOut.records }),
        });
        extState.pipelineOut = null;
        extState.pipelineRaw = "";
        const bankData = await A.api("/api/questions");
        A.state.units = bankData.units || [];
        A.state.questions = bankData.questions || [];
        A.populateBankFilters();
        A.renderBankList();
        await A.refreshOverviewCounts();
        renderPipelinePanel();
        A.toast(`Added ${res.created} record(s) to the Question Bank!`, "ok");
      } catch (err) {
        A.toast(err.message, "error");
      }
    });
  }

  /* ---------------- 3. Business Analytics Suite ---------------- */

  async function loadAndRenderAnalytics() {
    const root = document.getElementById("panel-analytics");
    if (!root || !app()) return;
    const A = app();
    const pid = extState.analyticsPaperId || A.state.activePaperId || (A.state.papers[0]?.id || "");
    extState.analyticsPaperId = pid;
    try {
      extState.analyticsData = await A.api(`/api/analytics${pid ? `?paper_id=${encodeURIComponent(pid)}` : ""}`);
    } catch (err) {
      root.innerHTML = `<div class="surface aside-block">Could not load analytics: ${esc(err.message)}</div>`;
      return;
    }
    const d = extState.analyticsData;
    const barCard = (title, obj, warnKeys = []) => {
      const entries = Object.entries(obj || {});
      const max = Math.max(1, ...entries.map(([, v]) => Number(v) || 0));
      return `<div class="surface aside-block"><h3>${esc(title)}</h3>${entries.length ? entries.map(([k, v]) => `
        <div class="ext-hbar">
          <span title="${esc(k)}">${esc(k)}</span>
          <i><b class="${warnKeys.includes(k) ? "bad" : ""}" style="width:${Math.round((v / max) * 100)}%"></b></i>
          <em>${v}</em>
        </div>`).join("") : `<p class="field-hint">No data yet.</p>`}</div>`;
    };
    const matTable = (rows, cols) => `
      <div class="table-wrap"><table class="data-table"><thead><tr><th>Unit</th>${cols.map((c) => `<th>${esc(c)}</th>`).join("")}<th>Total</th></tr></thead>
      <tbody>${rows.map((r) => `<tr><td>${esc(r.unit)}</td>${cols.map((c) => `<td>${r.counts[c] || 0}</td>`).join("")}<td><strong>${r.total}</strong></td></tr>`).join("")}</tbody></table></div>`;

    const paperOpts = A.state.papers.map((p) => `<option value="${esc(p.id)}" ${p.id === pid ? "selected" : ""}>${esc(p.paper_code)} · ${esc(p.title)}</option>`).join("");
    let body = "";
    if (extState.analyticsTab === "descriptive") {
      body = `
        <div class="card-grid-3">
          ${barCard("Questions by Unit", d.descriptive.by_unit)}
          ${barCard("By Marks Band", d.descriptive.by_marks)}
          ${barCard("By Difficulty", d.descriptive.by_difficulty)}
          ${barCard("By Source", d.descriptive.by_source)}
          ${barCard("Used vs Available", d.descriptive.by_status)}
        </div>
        <div class="surface aside-block mt-lg"><h3>Unit &times; Difficulty Matrix</h3>${matTable(d.descriptive.unit_by_difficulty, ["Easy", "Medium", "Hard"])}</div>`;
    } else if (extState.analyticsTab === "diagnostic") {
      body = `
        <div class="surface aside-block">
          <h3>Paper Balance Diagnosis (${esc(d.diagnostic.paper_code || "None")})</h3>
          ${d.diagnostic.issues.length ? d.diagnostic.issues.map((i) => `
            <div class="ext-diag-row"><span class="badge ${i.severity === "bad" ? "badge-danger" : "badge-warn"}">${i.severity === "bad" ? "Fix" : "Check"}</span><div><strong>${esc(i.title)}</strong><div class="field-hint">${esc(i.detail)}</div></div></div>`).join("")
            : `<span class="badge badge-ok">Balanced</span> No unit imbalance, drift, or overlap detected.`}
        </div>
        <div class="form-row-2 mt-lg">
          ${barCard("Bank Share by Unit (red = over-represented)", d.diagnostic.bank_unit_share, d.diagnostic.over_represented_units)}
          ${barCard("Top Topics in Bank", d.diagnostic.top_topics)}
        </div>`;
    } else if (extState.analyticsTab === "predictive") {
      const p = d.predictive;
      body = !p.available ? `<div class="surface aside-block"><h3>Not enough PYQ history</h3><p class="field-hint">Import PYQs from at least 2 different years via the Data Pipeline tab.</p></div>` : `
        <div class="inline-alert info">Recency-weighted forecast from <strong>${p.pyq_count} PYQs</strong> across <strong>${p.years.join(", ")}</strong> (0.7<sup>&Delta;yr</sup> decay).${p.has_sample ? " Includes starter sample PYQs — add real PYQs via Pipeline for production forecasting." : ""}</div>
        <div class="form-row-2 mt-sm">
          ${barCard("Expected Difficulty Mix (%)", p.expected_difficulty)}
          ${barCard("Topic Weight (Recency-Adjusted)", p.topic_weights)}
        </div>
        <div class="surface aside-block mt-lg">
          <h3>Highest Repetition Risk Among Bank Questions</h3>
          <div class="table-wrap"><table class="data-table"><thead><tr><th>Code</th><th>Question</th><th>Unit</th><th>Risk</th></tr></thead>
          <tbody>${p.repetition_risks.map((r) => `<tr><td class="mono">${esc(r.code)}</td><td>${esc(r.question_text)}</td><td>${esc(r.unit)}</td><td><span class="badge ${r.risk >= 60 ? "badge-danger" : "badge-warn"}">${r.risk}%</span></td></tr>`).join("")}</tbody></table></div>
        </div>
        <div class="surface aside-block mt-lg"><h3>PYQ Count by Year &amp; Unit</h3>${matTable(p.year_by_unit, p.years.map(String))}</div>`;
    } else if (extState.analyticsTab === "prescriptive") {
      body = `
        <div class="surface aside-block">
          <h3>Recommended Question Swaps (${esc(d.prescriptive.paper_code || "None")})</h3>
          ${d.prescriptive.swaps.length ? d.prescriptive.swaps.map((s) => `
            <div class="ext-row" style="align-items:flex-start">
              <div>
                <span class="badge badge-neutral">Q${s.q_number}</span> <strong>${esc(s.why)}</strong>
                <div class="field-hint">Replace: ${esc(s.replace_text)}</div>
                <div class="field-hint"><strong>With (${esc(s.with_code)}):</strong> ${esc(s.with_text)}</div>
              </div>
              <button type="button" class="btn btn-primary btn-sm" data-an-swap="${esc(s.pq_id)}|${esc(s.with_bank_id)}">Apply Swap</button>
            </div>`).join("") : `<p class="field-hint">No balancing swaps needed for this paper with currently unused bank items.</p>`}
        </div>
        <div class="surface aside-block mt-lg">
          <h3>Bank Gaps to Fill (Unit &times; Difficulty)</h3>
          ${d.prescriptive.gaps.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>Unit</th><th>Missing Difficulty</th></tr></thead><tbody>${d.prescriptive.gaps.map((g) => `<tr><td>${esc(g.unit)}</td><td>${esc(g.difficulty)}</td></tr>`).join("")}</tbody></table></div>` : `<span class="badge badge-ok">Complete</span> Every unit has unused coverage at planned difficulty levels.`}
        </div>`;
    } else {
      body = `
        <div class="card-grid-3">
          <div class="surface aside-block"><div class="metric-value">${d.bda.total_records}</div><div class="field-hint">Question records in SQLite</div></div>
          <div class="surface aside-block"><div class="metric-value">${d.bda.approx_kb} KB</div><div class="field-hint">Serialized bank footprint</div></div>
          <div class="surface aside-block"><div class="metric-value">${d.bda.pyq_years}</div><div class="field-hint">Distinct PYQ years tracked</div></div>
        </div>
        <div class="surface aside-block mt-lg">
          <h3>In-Browser Scale Test (1,00,000 Records)</h3>
          <p class="field-hint">Groups 1,00,000 synthetic exam records by Unit, Year, and Difficulty in memory to measure client aggregation speed (no data saved).</p>
          <div class="gas-action-row mt-sm">
            <button type="button" class="btn btn-primary btn-sm" id="btn-bda-bench">Run 1L Scale Test</button>
            <a href="/api/questions/export/csv?token=${encodeURIComponent(extState.portalToken)}" class="btn btn-secondary btn-sm" download>Download Question Bank CSV</a>
          </div>
          <div id="bda-bench-out" class="field-hint mt-sm"></div>
        </div>`;
    }

    root.innerHTML = `
      <div class="page-head">
        <div>
          <h1>Business Analytics</h1>
          <p class="section-sub">Descriptive, Diagnostic, Predictive, Prescriptive, and Big Data scale benchmarks for your question bank and papers.</p>
        </div>
        <select id="an-paper-select" class="input-control" style="max-width:340px" aria-label="Select paper for analytics">${paperOpts}</select>
      </div>
      <div class="modal-tabs" style="max-width:640px">
        ${[["descriptive", "Descriptive"], ["diagnostic", "Diagnostic"], ["predictive", "Predictive"], ["prescriptive", "Prescriptive"], ["bda", "BDA"]].map(([k, l]) =>
          `<button type="button" class="modal-tab ${extState.analyticsTab === k ? "active" : ""}" data-an-tab="${k}">${l}</button>`
        ).join("")}
      </div>
      ${body}`;

    document.getElementById("an-paper-select")?.addEventListener("change", (e) => {
      extState.analyticsPaperId = e.target.value;
      loadAndRenderAnalytics();
    });
    root.querySelectorAll("[data-an-tab]").forEach((b) =>
      b.addEventListener("click", () => { extState.analyticsTab = b.dataset.anTab; loadAndRenderAnalytics(); })
    );
    root.querySelectorAll("[data-an-swap]").forEach((b) =>
      b.addEventListener("click", async () => {
        const [pq_id, bank_id] = b.dataset.anSwap.split("|");
        try {
          const updated = await A.api("/api/analytics/apply-swap", {
            method: "POST",
            body: JSON.stringify({ paper_id: pid, pq_id, bank_id }),
          });
          A.replacePaper(updated);
          A.toast("Applied prescriptive swap! Review & re-approve the question.", "ok");
          loadAndRenderAnalytics();
        } catch (err) {
          A.toast(err.message, "error");
        }
      })
    );
    document.getElementById("btn-bda-bench")?.addEventListener("click", () => {
      const t0 = performance.now();
      const map = new Map();
      const units = ["Quantitative Aptitude", "Reasoning", "General Awareness"];
      const diffs = ["Easy", "Medium", "Hard"];
      for (let i = 0; i < 100000; i++) {
        const key = `${units[i % 3]}|${2000 + (i % 26)}|${diffs[(i * 7) % 3]}`;
        map.set(key, (map.get(key) || 0) + 1);
      }
      const ms = Math.round(performance.now() - t0);
      document.getElementById("bda-bench-out").textContent = `Grouped 1,00,000 records into ${map.size} cells in ${ms} ms.`;
    });
  }

  /* ---------------- 4. Registered Students Tracker (Faculty Only) ---------------- */

  async function loadAndRenderStudents() {
    const root = document.getElementById("panel-students");
    if (!root || !app()) return;
    if (extState.portalRole !== "faculty") return showAccessDenied("Registered Students");
    const A = app();
    let errMsg = "";
    try {
      const data = await A.api("/api/students");
      extState.students = data.students || [];
    } catch (err) {
      extState.students = [];
      errMsg = err.message;
    }
    const totalEvents = extState.students.reduce((s, x) => s + (x.log || []).length, 0);
    const totalSubs = extState.students.reduce((s, x) => s + (x.log || []).filter((l) => String(l.event).startsWith("Submitted")).length, 0);
    const vlockLogs = extState.students.reduce((s, x) => s + (x.log || []).filter((l) => /Video Lock/i.test(l.event)).length, 0);

    root.innerHTML = `
      <div class="page-head">
        <div>
          <h1>Registered Students Data Log</h1>
          <p class="section-sub">Faculty-only directory of student registrations, sign-in/out activity, exam scores, and Video Lock / Unlock events.</p>
        </div>
        <div class="page-head-actions">
          <button type="button" class="btn btn-secondary btn-sm" id="btn-stu-refresh">Refresh</button>
          <a href="/api/students/export/csv?token=${encodeURIComponent(extState.portalToken)}" class="btn btn-primary btn-sm" download>Download CSV</a>
        </div>
      </div>
      ${errMsg ? `<div class="inline-alert error mb-sm">${esc(errMsg)}</div>` : ""}
      <div class="card-grid-3" style="margin-bottom:16px">
        <div class="surface aside-block"><div class="metric-value">${extState.students.length}</div><div class="field-hint">Registered Students</div></div>
        <div class="surface aside-block"><div class="metric-value">${totalSubs}</div><div class="field-hint">Exam Submissions Logged</div></div>
        <div class="surface aside-block"><div class="metric-value">${vlockLogs}</div><div class="field-hint">Video Lock / Unlock Events</div></div>
      </div>
      ${extState.students.length ? extState.students.map((s) => `
        <details class="surface aside-block ext-stage" open>
          <summary><strong>${esc(s.name)}</strong> · <span class="mono">${esc(s.roll)}</span> <span class="field-hint" style="margin-left:8px">${esc(s.course)} · Sem ${esc(s.semester)}</span><span class="badge badge-neutral" style="margin-left:auto">${(s.log || []).length} events</span></summary>
          <div class="field-hint mt-sm">Joined: ${esc(new Date(s.joined_at).toLocaleString())} · Last active: ${esc(new Date(s.updated_at).toLocaleString())}</div>
          <div class="table-wrap mt-sm"><table class="data-table"><thead><tr><th style="width:190px">When</th><th>Activity</th></tr></thead>
          <tbody>${(s.log || []).map((l) => `<tr><td class="mono">${esc(new Date(l.t).toLocaleString())}</td><td>${esc(l.event)}</td></tr>`).join("")}</tbody></table></div>
        </details>`).join("") : `<div class="surface aside-block"><h3>No students registered yet</h3><p class="field-hint">When a student registers on the Student Portal, their roll number, submissions, Video Lock events, and logout timestamps appear here automatically.</p></div>`}`;

    document.getElementById("btn-stu-refresh")?.addEventListener("click", loadAndRenderStudents);
  }

  /* ---------------- 5. Fixed Builder Syllabus Identification ---------------- */

  function enhanceBuilder() {
    const notesEl = document.getElementById("bp-syllabus-notes");
    if (!notesEl || document.getElementById("ext-syl-upload-bar")) return;
    const bar = document.createElement("div");
    bar.id = "ext-syl-upload-bar";
    bar.className = "ext-syl-bar";
    bar.innerHTML = `
      <div class="form-row-2" style="align-items:end">
        <div class="field">
          <label for="ext-syl-file">Upload Syllabus (.pdf, .docx, .txt)</label>
          <input type="file" id="ext-syl-file" class="input-control" accept=".pdf,.docx,.txt">
        </div>
        <div class="gas-action-row">
          <button type="button" class="btn btn-secondary btn-sm" id="btn-ext-detect-units">Detect Units &amp; Sync Marks</button>
        </div>
      </div>
      <div class="ext-flags-inline mt-sm">
        <label class="squash-toggle squash-toggle-sm" for="ext-bp-allow-pyq">
          <input type="checkbox" id="ext-bp-allow-pyq">
          <span class="squash-track"><span class="squash-thumb"></span></span>
          <span class="squash-label">Allow PYQs in paper</span>
        </label>
        <label class="squash-toggle squash-toggle-sm" for="ext-bp-video-lock">
          <input type="checkbox" id="ext-bp-video-lock">
          <span class="squash-track"><span class="squash-thumb"></span></span>
          <span class="squash-label">Require Video Lock (Webcam Proctor)</span>
        </label>
      </div>
      <div id="ext-syl-detected" class="field-hint mt-sm">Paste or upload your syllabus — detects Unit, Module, Chapter, Section, Week, numbered, or bulleted units automatically.</div>`;
    notesEl.parentNode.parentNode.insertBefore(bar, notesEl.parentNode);

    const renderDetectedTable = (units, applied = true) => {
      const box = document.getElementById("ext-syl-detected");
      if (!box) return;
      if (!units || !units.length) {
        box.innerHTML = `No units found yet. Try lines like <code>Unit 1: Probability</code>, <code>Module 2 - Matrices</code>, or bullet points.`;
        return;
      }
      const rows = units.map((u, i) => `<tr><td class="mono">${i + 1}</td><td><strong>${esc(u.unit)}</strong></td><td>${esc(u.topics || "–")}</td></tr>`).join("");
      box.innerHTML = `
        <div class="ext-detected-box">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px">
            <strong>${applied ? "Applied" : "Detected"} ${units.length} syllabus unit(s)</strong>
            ${applied ? `<span class="badge badge-ok">Blueprint Synced</span>` : `<button type="button" class="btn btn-primary btn-sm" id="btn-ext-apply-pending">Apply to Blueprint</button>`}
          </div>
          <div class="table-wrap"><table class="data-table compact-table"><thead><tr><th style="width:40px">#</th><th>Unit</th><th>Detected Topics</th></tr></thead><tbody>${rows}</tbody></table></div>
        </div>`;
      if (!applied) {
        document.getElementById("btn-ext-apply-pending")?.addEventListener("click", () => applyDetected(units));
      }
    };

    const applyDetected = (units) => {
      const A = app();
      if (!units || !units.length) return renderDetectedTable([], false);

      // Compute clean, EXACTLY matching total marks & question counts (fixes stale Unbalanced bug!)
      const existingTotal = Number(document.getElementById("bp-total-marks")?.value || 20);
      const minTotal = units.length * 4;
      const targetTotal = Math.max(minTotal, existingTotal);
      const evenMarks = Math.floor(targetTotal / units.length);
      const remMarks = targetTotal - evenMarks * units.length;

      A.state.blueprintUnits = units.map((u, i) => {
        const m = evenMarks + (i < remMarks ? 1 : 0);
        return {
          name: u.unit,
          marks: m,
          question_count: Math.max(1, Math.round(m / 2)),
        };
      });

      const totalInp = document.getElementById("bp-total-marks");
      if (totalInp) totalInp.value = targetTotal;
      A.renderBlueprintUnits();
      if (A.validateBlueprintLive) A.validateBlueprintLive();
      renderDetectedTable(units, true);
      A.toast(`Detected ${units.length} unit(s) and balanced ${targetTotal} marks!`, "ok");
    };

    let detectTimer = null;
    const previewDetectFromNotes = async () => {
      const txt = (notesEl.value || "").trim();
      if (txt.length < 12) return;
      try {
        const res = await app().api("/api/syllabus/detect", { method: "POST", body: JSON.stringify({ text: txt }) });
        if (res.units && res.units.length >= 2) {
          extState.pendingUnits = res.units;
          renderDetectedTable(res.units, false);
        }
      } catch (_) {}
    };

    notesEl.addEventListener("paste", () => setTimeout(previewDetectFromNotes, 120));
    notesEl.addEventListener("input", () => {
      clearTimeout(detectTimer);
      detectTimer = setTimeout(previewDetectFromNotes, 650);
    });

    document.getElementById("btn-ext-detect-units")?.addEventListener("click", async () => {
      const txt = (notesEl.value || "").trim();
      if (!txt) return app().toast("Paste or upload syllabus text first.", "warn");
      try {
        const res = await app().api("/api/syllabus/detect", { method: "POST", body: JSON.stringify({ text: txt }) });
        applyDetected(res.units);
      } catch (err) {
        app().toast(`Syllabus detection failed: ${err.message}`, "error");
      }
    });

    document.getElementById("ext-syl-file")?.addEventListener("change", async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      if (f.size > 8 * 1024 * 1024) return app().toast("Use a file under 8 MB.", "warn");
      app().toast(`Reading ${f.name}…`, "info");
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const res = await app().api("/api/syllabus/upload", {
            method: "POST",
            body: JSON.stringify({ filename: f.name, content_base64: String(reader.result || "") }),
          });
          notesEl.value = res.text;
          applyDetected(res.units);
        } catch (err) {
          app().toast(err.message, "error");
        }
      };
      reader.readAsDataURL(f);
    });
  }

  /* ---------------- 6. Bank Edit / PYQ Tagging ---------------- */

  function openEditQuestionModal(qId) {
    const A = app();
    const q = A.state.questions.find((x) => x.id === qId);
    if (!q) return;
    let modal = document.getElementById("ext-edit-q-modal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "ext-edit-q-modal";
      modal.className = "modal-backdrop hidden";
      modal.setAttribute("role", "dialog");
      modal.setAttribute("aria-modal", "true");
      document.body.appendChild(modal);
      modal.addEventListener("click", (e) => { if (e.target === modal) modal.classList.add("hidden"); });
    }
    modal.innerHTML = `
      <div class="modal-card modal-md">
        <div class="modal-head"><h3>Edit Question / Tag PYQ</h3><button type="button" class="icon-close" id="ext-eq-close">&times;</button></div>
        <form id="ext-eq-form" class="compact-form">
          <div class="form-row-3">
            <div class="field"><label for="ext-eq-unit">Unit</label><input id="ext-eq-unit" class="input-control" value="${esc(q.unit)}" required></div>
            <div class="field"><label for="ext-eq-topic">Topic</label><input id="ext-eq-topic" class="input-control" value="${esc(q.topic || "general")}"></div>
            <div class="field"><label for="ext-eq-year">PYQ Year (blank if not)</label><input id="ext-eq-year" class="input-control" value="${esc(q.year || "")}" placeholder="e.g. 2024"></div>
          </div>
          <div class="field"><label for="ext-eq-text">Question</label><textarea id="ext-eq-text" class="input-control textarea-sm" rows="3" required>${esc(q.question_text)}</textarea></div>
          <div class="field"><label for="ext-eq-opts">Options (one per line — MCQ only)</label><textarea id="ext-eq-opts" class="input-control textarea-sm" rows="3">${esc((q.options || []).join("\n"))}</textarea></div>
          <div class="form-row-2">
            <div class="field"><label for="ext-eq-ans">Answer</label><input id="ext-eq-ans" class="input-control" value="${esc(q.answer)}" required></div>
            <div class="field"><label for="ext-eq-diff">Difficulty</label><select id="ext-eq-diff" class="input-control">${["Easy", "Medium", "Hard"].map((d) => `<option ${q.difficulty === d ? "selected" : ""}>${d}</option>`).join("")}</select></div>
          </div>
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary" id="ext-eq-cancel">Cancel</button>
            <button type="submit" class="btn btn-primary">Save Changes</button>
          </div>
        </form>
      </div>`;
    modal.classList.remove("hidden");
    const close = () => modal.classList.add("hidden");
    document.getElementById("ext-eq-close").onclick = close;
    document.getElementById("ext-eq-cancel").onclick = close;
    document.getElementById("ext-eq-form").onsubmit = async (e) => {
      e.preventDefault();
      const opts = document.getElementById("ext-eq-opts").value.split("\n").map((s) => s.trim()).filter(Boolean);
      try {
        const updated = await A.api(`/api/questions/${q.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            unit: document.getElementById("ext-eq-unit").value.trim(),
            topic: document.getElementById("ext-eq-topic").value.trim() || "general",
            year: document.getElementById("ext-eq-year").value.trim(),
            question_text: document.getElementById("ext-eq-text").value.trim(),
            options: opts,
            answer: document.getElementById("ext-eq-ans").value.trim(),
            difficulty: document.getElementById("ext-eq-diff").value,
            needs_review: false,
          }),
        });
        const idx = A.state.questions.findIndex((x) => x.id === q.id);
        if (idx >= 0) A.state.questions[idx] = updated;
        A.populateBankFilters();
        A.renderBankList();
        close();
        A.toast(`Updated ${updated.code}!`, "ok");
      } catch (err) {
        A.toast(err.message, "error");
      }
    };
  }

  /* ---------------- 7. Review Upgrades (Publish / Video Lock) ---------------- */

  function enhanceReviewBar() {
    const sumEl = document.getElementById("review-paper-summary");
    if (!sumEl || !app()) return;
    const A = app();
    const paper = A.getActivePaper();
    if (!paper) return;
    let bar = document.getElementById("ext-review-flags");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "ext-review-flags";
      bar.className = "ext-flags-bar";
      sumEl.parentNode.insertBefore(bar, sumEl.nextSibling);
    }
    bar.innerHTML = `
      <label class="squash-toggle squash-toggle-sm" for="ext-flag-publish">
        <input type="checkbox" id="ext-flag-publish" ${paper.is_published ? "checked" : ""}>
        <span class="squash-track"><span class="squash-thumb"></span></span>
        <span class="squash-label">Publish to Student Portal</span>
      </label>
      <label class="squash-toggle squash-toggle-sm" for="ext-flag-vlock">
        <input type="checkbox" id="ext-flag-vlock" ${paper.video_lock_required ? "checked" : ""}>
        <span class="squash-track"><span class="squash-thumb"></span></span>
        <span class="squash-label">Require Video Lock (Webcam Proctor)</span>
      </label>
      <span class="field-hint" style="margin-left:auto">${paper.is_published ? "Featured in student portal" : "Open to students (unfeatured)"}</span>`;

    const saveFlags = async () => {
      try {
        const updated = await A.api(`/api/papers/${paper.id}/flags`, {
          method: "PATCH",
          body: JSON.stringify({
            is_published: document.getElementById("ext-flag-publish").checked,
            video_lock_required: document.getElementById("ext-flag-vlock").checked,
          }),
        });
        A.replacePaper(updated);
        enhanceReviewBar();
        A.toast("Saved publish & Video Lock settings.", "ok");
      } catch (err) {
        A.toast(err.message, "error");
      }
    };
    document.getElementById("ext-flag-publish").onchange = saveFlags;
    document.getElementById("ext-flag-vlock").onchange = saveFlags;
  }

  /* ---------------- 8. Video Lock & Video Unlock Bar inside Take Exam ---------------- */

  function ensureVideoLockBar() {
    const takePanel = document.getElementById("panel-take");
    if (!takePanel || document.getElementById("ext-vlock-bar")) return;
    const bar = document.createElement("div");
    bar.id = "ext-vlock-bar";
    bar.className = "surface ext-vlock-bar";
    bar.innerHTML = `
      <div class="ext-vlock-info">
        <span class="vl-shield-badge" id="ext-vlock-badge">VIDEO LOCK</span>
        <div>
          <strong>Proctored Exam Lock &amp; Unlock</strong>
          <div class="field-hint" id="ext-vlock-status">Local webcam &amp; fullscreen lock — blocks tab switching, copy/paste, logs strikes, and supports Faculty Video Unlock (0 video uploaded).</div>
        </div>
      </div>
      <div class="gas-action-row">
        <button type="button" class="btn btn-primary btn-sm" id="btn-vl-start-cam">Enable Webcam Lock</button>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-vl-start-demo">Demo Proctor Cam</button>
        <button type="button" class="btn btn-secondary btn-sm" id="btn-vl-open-faceunlock">FaceUnlock AI</button>
        <button type="button" class="btn btn-secondary btn-sm hidden" id="btn-vl-sim-violation">Test Violation Pause</button>
        <button type="button" class="btn btn-secondary btn-sm hidden" id="btn-vl-unlock-bar">Unlock Video Lock</button>
      </div>`;
    const head = takePanel.querySelector(".page-head");
    if (head && head.nextSibling) takePanel.insertBefore(bar, head.nextSibling);
    else takePanel.prepend(bar);

    const statusEl = document.getElementById("ext-vlock-status");
    const badgeEl = document.getElementById("ext-vlock-badge");
    const simBtn = document.getElementById("btn-vl-sim-violation");
    const unlockBarBtn = document.getElementById("btn-vl-unlock-bar");

    const syncStatus = (audit) => {
      if (audit.active) {
        badgeEl.textContent = "LOCKED";
        statusEl.textContent = `LOCKED (${audit.mode === "webcam" ? "Live Webcam" : "Demo Proctor"}) · Strikes: ${audit.violation_count} / 3 · Tab switching & copy/paste guarded.`;
        simBtn.classList.remove("hidden");
        unlockBarBtn.classList.remove("hidden");
      } else if (audit.video_lock_used) {
        badgeEl.textContent = "UNLOCKED";
        statusEl.textContent = `Video Lock unlocked — ${audit.violation_count} violation(s) retained for this attempt.`;
        simBtn.classList.add("hidden");
        unlockBarBtn.classList.add("hidden");
      } else {
        badgeEl.textContent = "VIDEO LOCK";
        statusEl.textContent = "Local webcam & fullscreen lock — blocks tab switching, copy/paste, logs strikes, and supports Faculty Video Unlock (0 video uploaded).";
        simBtn.classList.add("hidden");
        unlockBarBtn.classList.add("hidden");
      }
    };

    const startLock = async (mode) => {
      if (!window.PCVideoLock) return;
      const paper = app()?.getActivePaper?.();
      const res = await window.PCVideoLock.start({
        mode,
        required: !!paper?.video_lock_required && extState.portalRole === "student",
        onStateChange: syncStatus,
        onUnlock: (reason) => logStudentEvent(`Video Lock unlocked: ${reason}`),
        onAutoSubmit: (reason) => {
          app()?.toast(`Max Video Lock strikes reached (${reason}) — auto-submitting exam.`, "warn");
          document.getElementById("btn-submit-exam")?.click();
        },
      });
      if (!res.ok) {
        app()?.toast(`${res.error} Use "Demo Proctor Cam" to test Video Lock without a webcam.`, "warn");
      } else {
        logStudentEvent(`Video Lock started (${res.mode})`);
        app()?.toast(`Video Lock active (${res.mode === "webcam" ? "Webcam" : "Demo Proctor Cam"})!`, "ok");
      }
    };

    document.getElementById("btn-vl-start-cam").addEventListener("click", () => startLock("webcam"));
    document.getElementById("btn-vl-start-demo").addEventListener("click", () => startLock("demo"));
    document.getElementById("btn-vl-open-faceunlock").addEventListener("click", () => activateExtraTab("faceunlock"));
    simBtn.addEventListener("click", () => window.PCVideoLock?.simulateViolation());
    unlockBarBtn.addEventListener("click", () => {
      const audit = window.PCVideoLock?.getAudit();
      if (audit?.required && extState.portalRole === "student") {
        window.PCVideoLock?.simulateViolation();
        const box = document.querySelector(".vl-faculty-box");
        if (box) box.open = true;
        return;
      }
      window.PCVideoLock?.unlock("Unlocked from Exam Bar");
    });
    window.PCVideoLockNotify = (msg) => app()?.toast(msg, "info");
  }

  /* ---------------- Bootstrap ---------------- */

  function init() {
    // Wrap switchTab so students are strictly denied Faculty tabs
    const A = app();
    if (A && A.switchTab && !A._wrappedForRbac) {
      const origSwitch = A.switchTab;
      A.switchTab = function guardedSwitch(tab) {
        if (extState.portalRole === "student" && FACULTY_ONLY_TABS.has(tab)) {
          return showAccessDenied(tab);
        }
        window.PCFaceUnlock?.stopCamera?.();
        if (tab === "take") window.PCVideoLock?.returnFromFaceUnlock?.();
        document.querySelectorAll("[data-ext-tab]").forEach((x) => x.classList.remove("active"));
        origSwitch(tab);
        if (tab === "builder") enhanceBuilder();
        if (tab === "review") setTimeout(enhanceReviewBar, 80);
        if (tab === "take") ensureVideoLockBar();
      };
      A._wrappedForRbac = true;
    }

    document.querySelectorAll("[data-ext-tab]").forEach((btn) =>
      btn.addEventListener("click", () => activateExtraTab(btn.dataset.extTab))
    );
    // Guard core topbar & workflow buttons for students
    document.querySelectorAll(".nav-tab, .wf-step, .wf-link[data-wf-tab]").forEach((btn) =>
      btn.addEventListener("click", (e) => {
        const targetTab = btn.dataset.tab || btn.dataset.wfTab;
        if (extState.portalRole === "student" && FACULTY_ONLY_TABS.has(targetTab)) {
          e.preventDefault();
          e.stopPropagation();
          showAccessDenied(targetTab);
        } else {
          window.PCFaceUnlock?.stopCamera?.();
          if (targetTab === "take") window.PCVideoLock?.returnFromFaceUnlock?.();
          document.querySelectorAll("[data-ext-tab]").forEach((x) => x.classList.remove("active"));
          if (targetTab === "builder") enhanceBuilder();
          if (targetTab === "review") setTimeout(enhanceReviewBar, 80);
          if (targetTab === "take") ensureVideoLockBar();
        }
      }, true)
    );

    document.getElementById("menu-open-faceunlock")?.addEventListener("click", () => {
      document.getElementById("origin-account-menu")?.classList.add("hidden");
      activateExtraTab("faceunlock");
    });
    document.getElementById("menu-open-portal")?.addEventListener("click", () => {
      document.getElementById("origin-account-menu")?.classList.add("hidden");
      showPortalGate();
    });
    document.getElementById("menu-portal-logout")?.addEventListener("click", performLogout);
    document.getElementById("wf-logout-btn")?.addEventListener("click", performLogout);

    // Delegate Edit / PYQ buttons inside Question Bank list
    document.getElementById("bank-list")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-ext-edit-q]");
      if (btn) openEditQuestionModal(btn.dataset.extEditQ);
    });

    // Delegate Auto-correct buttons inside Review list
    document.getElementById("review-questions-list")?.addEventListener("click", async (e) => {
      const acBtn = e.target.closest("[data-ext-autocorrect]");
      if (acBtn) {
        const paper = A.getActivePaper();
        const pqId = acBtn.dataset.extAutocorrect;
        if (!paper) return;
        const res = await A.api(`/api/papers/${paper.id}/questions/${pqId}/auto-correct`, { method: "POST" });
        const box = document.getElementById(`ext-ac-box-${pqId}`);
        if (box) {
          const s = res.suggestion;
          box.innerHTML = `<div class="ext-ac-card"><strong>Suggested Fix:</strong> ${esc(s.note)}<div class="mt-sm">${esc(s.question_text)}</div><div class="field-hint">Answer: ${esc(s.answer)}</div><div class="gas-action-row mt-sm"><button type="button" class="btn btn-primary btn-sm" data-ext-accept-ac="${esc(pqId)}">Accept</button><button type="button" class="btn btn-secondary btn-sm" data-ext-reject-ac="${esc(pqId)}">Dismiss</button></div></div>`;
          extState.suggestions[pqId] = s;
        }
        return;
      }
      const acc = e.target.closest("[data-ext-accept-ac]");
      if (acc) {
        const paper = A.getActivePaper();
        const pqId = acc.dataset.extAcceptAc;
        const s = extState.suggestions[pqId];
        if (!paper || !s) return;
        const updated = await A.api(`/api/papers/${paper.id}/questions/${pqId}`, {
          method: "PATCH",
          body: JSON.stringify({ question_text: s.question_text, answer: s.answer, solution: s.solution, review_status: "pending", reviewer_note: "Applied auto-correct — re-approve to finalize." }),
        });
        A.replacePaper(updated);
        A.renderReviewPanel();
        A.toast("Applied auto-correct suggestion!", "ok");
        return;
      }
      const rej = e.target.closest("[data-ext-reject-ac]");
      if (rej) {
        const box = document.getElementById(`ext-ac-box-${rej.dataset.extRejectAc}`);
        if (box) box.innerHTML = "";
      }
    });

    enhanceBuilder();
    ensureVideoLockBar();
    restoreSessionOnBoot();
  }

  window.PCExt = {
    activateExtraTab,
    enhanceReviewBar,
    applyPortalMode,
    performLogout,
    showPortalGate,
    getActiveStudent: () => extState.activeStudent,
    getPortalRole: () => extState.portalRole,
    openEditQuestionModal,
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else setTimeout(init, 50);
})();
