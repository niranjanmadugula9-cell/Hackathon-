/* PaperCraft Studio — Frontend Controller */
(() => {
  "use strict";

  const state = {
    activeTab: "exams",
    exams: [],
    tiers: [],
    coreOverlap: [],
    examFilterTier: "All",
    examSearch: "",
    questions: [],
    units: [],
    templates: [],
    papers: [],
    activePaperId: null,
    activeTemplateId: "ssc-cbt",
    exportMode: "paper",
    showReviewKeys: false,
    provider: { active_provider: "demo", gemini_configured: false, openai_configured: false },
    gas: { configured: false, last_status: "not_configured", token_configured: false, webapp_url: "", sheet_url: "", default_email_recipient: "", auto_log_attempts: false, auto_email_reports: false },
    authToken: localStorage.getItem("pc_token") || "",
    currentUser: { name: "Dr. Ananya Rao", email: "ananya@papercraft.edu", role: "teacher" },
    demoAccounts: [],
    chatSessionId: "default",
    blueprintUnits: [],
    editingQuestionId: null,
    // Take Exam CBT state (answers hidden until submit)
    takePaper: null,
    takeIdx: 0,
    takeAnswers: {},
    takeMarked: new Set(),
    takeMode: "full",
    takeElapsedSec: 0,
    takeRemainingSec: 1800,
    takeTimerRunning: false,
    takeTimerHandle: null,
    // Performance Evaluation state
    attemptsSummary: null,
    attempts: [],
    activeAttemptId: null,
    evalFilter: "all",
  };

  /* ---------------- Utilities ---------------- */

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtNum(n) {
    const num = Number(n ?? 0);
    return Number.isInteger(num) ? String(num) : num.toFixed(2).replace(/\.?0+$/, "");
  }

  function renderRichText(text) {
    // Safe markdown-lite for Query Bot replies
    let s = esc(text);
    s = s.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/`([^`]+)`/g, '<code style="background:rgba(27,54,93,0.08);padding:1px 4px;border-radius:3px;font-size:0.8em;">$1</code>');
    s = s.replace(/(^|\n)&gt;\s?(.*)/g, '$1<div style="border-left:2px solid #1B365D;padding-left:8px;margin:4px 0;color:#374151;font-style:italic;">$2</div>');
    s = s.replace(/\*(.+?)\*/g, "<em>$1</em>");
    return s;
  }

  async function api(path, options = {}) {
    const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
    if (state.authToken) headers["Authorization"] = `Bearer ${state.authToken}`;
    const res = await fetch(path, { ...options, headers });
    if (!res.ok) {
      let detail = `Request failed (${res.status})`;
      try {
        const body = await res.json();
        detail = typeof body.detail === "string" ? body.detail : (body.detail?.message || JSON.stringify(body.detail));
      } catch (_) {}
      const err = new Error(detail);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  function toast(msg, kind = "info") {
    const stack = document.getElementById("toast-stack");
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.2s";
      setTimeout(() => el.remove(), 220);
    }, 3200);
  }

  function tierBadgeClass(tier) {
    if (tier === "3-Tier") return "badge-tier-3";
    if (tier === "2-Tier") return "badge-tier-2";
    if (tier === "1-Tier") return "badge-tier-1";
    return "badge-tier-custom";
  }

  /* ---------------- Navigation ---------------- */

  function syncWorkflowStrip(tab) {
    const order = ["exams", "builder", "take", "performance"];
    const activeIdx = order.indexOf(tab);
    document.querySelectorAll(".wf-step").forEach((el) => {
      const idx = order.indexOf(el.dataset.wfTab);
      el.classList.toggle("active", el.dataset.wfTab === tab);
      el.classList.toggle("done", activeIdx > idx && idx !== -1);
    });
    document.querySelectorAll(".wf-link").forEach((el) => {
      el.classList.toggle("active", el.dataset.wfTab === tab);
    });
  }

  function switchTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll(".nav-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `panel-${tab}`));
    syncWorkflowStrip(tab);
    window.PCGA4?.trackPage?.(tab);
    if (window.PCMotion) {
      requestAnimationFrame(() => {
        window.PCMotion.updateAllGliders();
        window.PCMotion.refreshMagnetic();
        window.PCMotion.refreshTilt();
      });
    }
    if (tab === "builder") validateBlueprintLive();
    if (tab === "take") {
      if (!state.takePaper && getActivePaper()) startTakeExam(getActivePaper().id);
      else renderTakeExam();
    }
    if (tab === "performance") loadAttemptsAndRender();
    if (tab === "review") renderReviewPanel();
    if (tab === "export") renderExportPanel();
    if (tab === "bank") renderBankList();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  /* ---------------- Data Bootstrap ---------------- */

  async function loadAllData() {
    const examGrid = document.getElementById("exam-grid");
    if (window.PCMotion && examGrid) {
      examGrid.innerHTML = window.PCMotion.skeletonCardsHtml(6, "exam");
    }
    try {
      const [overview, examData, bankData, templates, papers, attemptData, gasStatus] = await Promise.all([
        api("/api/overview"),
        api("/api/exams"),
        api("/api/questions"),
        api("/api/templates"),
        api("/api/papers"),
        api("/api/attempts"),
        api("/api/settings/apps-script").catch(() => null),
      ]);

      state.provider = overview.provider;
      if (gasStatus) state.gas = gasStatus;
      state.demoAccounts = overview.demo_accounts || [];
      updateStatsUI(overview.counts);
      updateProviderBadge();
      updateGasUI();
      renderDemoAccounts();

      state.tiers = examData.tiers || [];
      state.coreOverlap = examData.core_overlap || [];
      state.exams = examData.exams || [];

      state.units = bankData.units || [];
      state.questions = bankData.questions || [];
      state.templates = templates || [];
      state.papers = papers || [];
      state.attemptsSummary = attemptData.summary;
      state.attempts = attemptData.attempts || [];
      if (!state.activeAttemptId && state.attempts.length > 0) {
        state.activeAttemptId = state.attempts[0].id;
      }

      if (!state.activePaperId && state.papers.length > 0) {
        state.activePaperId = state.papers[0].id;
        state.activeTemplateId = state.papers[0].template_id || "ssc-cbt";
      }

      if (state.authToken) {
        try {
          const me = await api("/api/auth/me");
          if (me.user) state.currentUser = me.user;
        } catch (_) {}
      }
      document.getElementById("current-user-label").textContent = state.currentUser.name;
      syncMenuUser();
      const candInp = document.getElementById("take-candidate-name");
      if (candInp && !candInp.value) candInp.value = state.currentUser.name;

      renderTierOverview();
      renderExamGrid();
      if (window.PCMotion && examGrid) window.PCMotion.revealHandoff(examGrid);
      populateBuilderControls();
      populateBankFilters();
      renderBankList();
      populatePaperSelects();
      renderReviewPanel();
      renderExportPanel();
      renderPerformancePage();
      await loadChatHistory();
      if (window.PCMotion) {
        requestAnimationFrame(() => {
          window.PCMotion.updateAllGliders();
          window.PCMotion.refreshMagnetic();
          window.PCMotion.refreshTilt();
        });
      }
    } catch (err) {
      toast(`Failed to load studio data: ${err.message}`, "error");
    }
  }

  function syncMenuUser() {
    const nm = document.getElementById("menu-user-name");
    const rl = document.getElementById("menu-user-role");
    const sv = document.getElementById("menu-saved-count");
    if (nm) nm.textContent = state.currentUser.name;
    if (rl) rl.textContent = `${state.currentUser.role || "Teacher"} · ${state.currentUser.department || "Examination Cell"}`;
    if (sv && window.PCMotion) sv.textContent = String(window.PCMotion.savedCount());
  }

  async function refreshOverviewCounts() {
    const ov = await api("/api/overview");
    updateStatsUI(ov.counts);
    state.provider = ov.provider;
    updateProviderBadge();
  }

  function updateStatsUI(c) {
    document.getElementById("stat-exams").textContent = c.exams_total;
    document.getElementById("stat-available").textContent = c.questions_available;
    document.getElementById("stat-used").textContent = c.questions_used;
    document.getElementById("stat-review").textContent = c.papers_review;
    document.getElementById("stat-templates").textContent = c.templates_total;
    document.getElementById("nav-review-badge").textContent = c.papers_review;
    const perfBadge = document.getElementById("nav-perf-badge");
    if (perfBadge) perfBadge.textContent = c.attempts_total ?? state.attempts.length;
  }

  function updateProviderBadge() {
    const dot = document.getElementById("provider-dot");
    const lbl = document.getElementById("provider-label");
    const p = state.provider.active_provider;
    if (p === "gemini") {
      lbl.textContent = state.provider.gemini_configured ? "Gemini Live" : "Gemini (No Key)";
      dot.classList.toggle("live", state.provider.gemini_configured);
    } else if (p === "openai") {
      lbl.textContent = state.provider.openai_configured ? "OpenAI Live" : "OpenAI (No Key)";
      dot.classList.toggle("live", state.provider.openai_configured);
    } else {
      lbl.textContent = "Demo Mode";
      dot.classList.remove("live");
    }
  }

  function updateGasUI() {
    const gas = state.gas || {};
    const badge = document.getElementById("menu-gas-badge");
    if (badge) {
      if (gas.last_status === "connected") {
        badge.textContent = "Live";
        badge.className = "badge badge-ok mono";
      } else if (gas.configured) {
        badge.textContent = gas.last_status === "error" ? "Error" : "Saved";
        badge.className = `badge ${gas.last_status === "error" ? "badge-danger" : "badge-warn"} mono`;
      } else {
        badge.textContent = "Setup";
        badge.className = "badge badge-neutral mono";
      }
    }
    const card = document.getElementById("gas-status-card");
    const text = document.getElementById("gas-status-text");
    const link = document.getElementById("gas-sheet-link");
    if (card && text) {
      card.classList.remove("connected", "error");
      if (gas.last_status === "connected") {
        card.classList.add("connected");
        text.textContent = `Connected${gas.sheet_name ? ` to "${gas.sheet_name}"` : " to Google Apps Script"}.`;
      } else if (gas.last_status === "error") {
        card.classList.add("error");
        text.textContent = gas.last_error || "Connection failed. Check Web App URL and access setting.";
      } else if (gas.configured) {
        text.textContent = "Web App URL saved — click Test Connection to verify.";
      } else {
        text.textContent = "Not configured yet. Paste your Apps Script Web App URL below.";
      }
    }
    if (link) {
      if (gas.sheet_url) {
        link.href = gas.sheet_url;
        link.classList.remove("hidden");
      } else {
        link.classList.add("hidden");
      }
    }
    const tokenHint = document.getElementById("gas-token-hint");
    if (tokenHint) {
      tokenHint.textContent = gas.token_configured
        ? "Token configured in server memory (leave blank to keep unchanged)."
        : "Optional — recommended if your Web App URL is public.";
    }
    const exportEmail = document.getElementById("gas-export-email");
    if (exportEmail && !exportEmail.value && gas.default_email_recipient) {
      exportEmail.value = gas.default_email_recipient;
    }
    const expSetupBtn = document.getElementById("btn-export-open-gas");
    if (expSetupBtn) {
      expSetupBtn.textContent = gas.last_status === "connected" ? "Connected" : "Setup";
    }
  }

  function switchSettingsTab(tab) {
    document.querySelectorAll("[data-settings-tab]").forEach((btn) => {
      const active = btn.dataset.settingsTab === tab;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    document.getElementById("spane-llm")?.classList.toggle("hidden", tab !== "llm");
    document.getElementById("spane-gas")?.classList.toggle("hidden", tab !== "gas");
    document.getElementById("spane-ga4")?.classList.toggle("hidden", tab !== "ga4");
  }

  /* ---------------- Tab 1: Exams & Selection Guide ---------------- */

  function renderTierOverview() {
    const tbody = document.getElementById("tier-overview-body");
    tbody.innerHTML = state.tiers
      .map(
        (t) => `
      <tr>
        <td><span class="badge ${tierBadgeClass(t.tier)}">${esc(t.tier)}</span></td>
        <td><strong>${esc(t.flow)}</strong><div class="field-hint">${esc(t.summary)}</div></td>
        <td><span class="badge ${t.interview ? "badge-warn" : "badge-ok"}">${t.interview ? "Yes" : "No"}</span></td>
        <td>${esc(t.major_examples)}</td>
      </tr>`
      )
      .join("");

    document.getElementById("overlap-tags").innerHTML = state.coreOverlap
      .map((s) => `<span class="badge badge-neutral">${esc(s)}</span>`)
      .join("");
  }

  function renderExamGrid() {
    const grid = document.getElementById("exam-grid");
    const q = state.examSearch.trim().toLowerCase();
    const filtered = state.exams.filter((e) => {
      if (state.examFilterTier === "Saved") {
        if (!window.PCMotion || !window.PCMotion.isSaved(`exam:${e.id}`)) return false;
      } else if (state.examFilterTier !== "All" && e.tier !== state.examFilterTier) {
        return false;
      }
      if (!q) return true;
      return `${e.name} ${e.short_name} ${e.category} ${e.flow} ${e.posts} ${e.notes}`.toLowerCase().includes(q);
    });

    if (!filtered.length) {
      grid.innerHTML = `<div class="surface" style="text-align:center;color:var(--ink-muted)">${state.examFilterTier === "Saved" ? "No saved exams yet — tap the liquid heart on any exam card to bookmark it." : "No examinations match your filter. Try clearing the search box."}</div>`;
      return;
    }

    const tierMeta = {
      "3-Tier": { title: "Part I · Three-Tier Selection (Prelims → Mains → Interview)", badge: "badge-tier-3", note: "Group A, Group B & officer-level roles" },
      "2-Tier": { title: "Part II · Two-Tier Selection (Tier 1 + Tier 2, No Interview)", badge: "badge-tier-2", note: "Screening + merit + skill/typing test" },
      "1-Tier": { title: "Part III · One-Tier Selection (Single Written / CBT Exam)", badge: "badge-tier-1", note: "Direct CBT/written exam + skill/DV" },
      "Custom": { title: "Part IV · College & Custom Syllabus Assessments", badge: "badge-tier-custom", note: "University & custom IGNITE-2026 presets" },
    };
    const tierOrder = ["3-Tier", "2-Tier", "1-Tier", "Custom"];
    const isStu = document.body.classList.contains("student-portal");
    const cardHtml = (ex) => `
      <article class="exam-card">
        <div class="exam-card-top">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <span class="badge ${tierBadgeClass(ex.tier)}">${esc(ex.tier)}</span>
            <span class="badge ${ex.interview ? "badge-warn" : "badge-ok"}">${ex.interview ? "Interview: Yes" : "No Interview"}</span>
          </div>
          ${window.PCMotion ? window.PCMotion.liquidHeartButtonHtml(`exam:${ex.id}`, `Bookmark ${ex.short_name}`) : ""}
        </div>
        <h3>${esc(ex.name)}</h3>
        <div class="exam-flow">${esc(ex.flow)}</div>
        <div class="exam-meta"><strong>Roles:</strong> ${esc(ex.posts)}</div>
        <div class="exam-meta">${esc(ex.notes)}</div>
        <div class="exam-card-foot">
          <span class="field-hint mono">${ex.units.length} units &middot; ${ex.default_marks} marks</span>
          <button type="button" class="btn btn-primary btn-sm magnetic-target" data-pick-exam="${esc(ex.id)}">${isStu ? "Take Exam &rarr;" : "Create Paper &rarr;"}</button>
        </div>
      </article>`;

    let html = "";
    for (const t of tierOrder) {
      const tItems = filtered.filter((e) => e.tier === t);
      if (!tItems.length) continue;
      const cats = new Map();
      for (const item of tItems) {
        if (!cats.has(item.category)) cats.set(item.category, []);
        cats.get(item.category).push(item);
      }
      const meta = tierMeta[t];
      html += `
        <div class="exam-tier-group">
          <div class="exam-tier-banner">
            <div>
              <h3>${esc(meta.title)}</h3>
              <span class="field-hint">${esc(meta.note)}</span>
            </div>
            <span class="badge ${meta.badge} mono">${tItems.length} exam${tItems.length === 1 ? "" : "s"}</span>
          </div>
          ${Array.from(cats.entries())
            .map(
              ([catName, catItems]) => `
            <details class="exam-cat-accordion" open>
              <summary class="exam-cat-summary">
                <span style="display:inline-flex;align-items:center;gap:8px"><span class="exam-cat-chevron">&#9656;</span>${esc(catName)}</span>
                <span class="badge badge-neutral mono">${catItems.length}</span>
              </summary>
              <div class="exam-cat-body">${catItems.map(cardHtml).join("")}</div>
            </details>`
            )
            .join("")}
        </div>`;
    }

    grid.innerHTML = html;

    grid.querySelectorAll("[data-pick-exam]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const examId = btn.dataset.pickExam;
        if (document.body.classList.contains("student-portal")) {
          const origLabel = btn.innerHTML;
          btn.disabled = true;
          btn.textContent = "Preparing…";
          try {
            const res = await api(`/api/exams/${encodeURIComponent(examId)}/practice`, { method: "POST" });
            const paper = res.paper;
            if (paper) {
              replacePaper(paper);
              state.activePaperId = paper.id;
              populatePaperSelects();
              switchTab("take");
              await startTakeExam(paper.id);
              toast(res.existing ? `Opened ${paper.title}.` : `Prepared practice exam: ${paper.title}.`, "ok");
            }
          } catch (err) {
            toast(`Could not open exam: ${err.message}`, "error");
          } finally {
            btn.disabled = false;
            btn.innerHTML = origLabel;
          }
          return;
        }
        applyExamPreset(examId);
        switchTab("builder");
        toast("Exam preset loaded into Paper Builder.", "ok");
      });
    });

    if (window.PCMotion) {
      window.PCMotion.bindLiquidHearts(grid, (_id, loved, total) => {
        syncMenuUser();
        toast(loved ? `Saved to bookmarks (${total} total).` : "Removed from bookmarks.", loved ? "ok" : "info");
        if (state.examFilterTier === "Saved") renderExamGrid();
      });
      window.PCMotion.refreshTilt(".exam-card");
      window.PCMotion.refreshMagnetic();
    }
  }

  /* ---------------- Tab 2: Paper Builder ---------------- */

  function populateBuilderControls() {
    const exSel = document.getElementById("bp-exam-select");
    exSel.innerHTML = state.exams
      .map((e) => `<option value="${esc(e.id)}">[${esc(e.tier)}] ${esc(e.short_name)} — ${esc(e.name.slice(0, 48))}</option>`)
      .join("");

    const tplSel = document.getElementById("bp-template-select");
    tplSel.innerHTML = state.templates
      .map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`)
      .join("");

    if (!state.blueprintUnits.length) {
      applyExamPreset("ssc-cgl");
    }
  }

  function applyExamPreset(examId) {
    const ex = state.exams.find((e) => e.id === examId) || state.exams[0];
    if (!ex) return;
    document.getElementById("bp-exam-select").value = ex.id;
    document.getElementById("bp-title-input").value = `${ex.short_name} — Practice Paper (${new Date().getFullYear()})`;
    document.getElementById("bp-total-marks").value = ex.default_marks;
    document.getElementById("bp-duration").value = ex.duration_minutes;
    document.getElementById("bp-neg-marking").value = ex.negative_marking;
    document.getElementById("bp-question-type").value = ex.question_type || "Mixed";
    document.getElementById("bp-template-select").value = ex.recommended_template || "college-semester";
    state.blueprintUnits = ex.units.map((u) => ({ ...u }));
    renderBlueprintUnits();
    validateBlueprintLive();
  }

  function renderBlueprintUnits() {
    const tbody = document.getElementById("bp-units-body");
    const totalMarks = Number(document.getElementById("bp-total-marks").value) || 1;
    tbody.innerHTML = state.blueprintUnits
      .map((u, idx) => {
        const share = Math.round(((Number(u.marks) || 0) / totalMarks) * 100);
        return `
      <tr>
        <td><input type="text" class="input-control" data-u-field="name" data-u-idx="${idx}" value="${esc(u.name)}"></td>
        <td><input type="number" class="input-control mono" min="0" max="50" data-u-field="question_count" data-u-idx="${idx}" value="${u.question_count}"></td>
        <td><input type="number" class="input-control mono" min="0" max="200" data-u-field="marks" data-u-idx="${idx}" value="${u.marks}"></td>
        <td class="mono field-hint">${share}%</td>
        <td><button type="button" class="icon-close" data-u-del="${idx}" title="Remove unit">&times;</button></td>
      </tr>`;
      })
      .join("");

    tbody.querySelectorAll("[data-u-field]").forEach((inp) => {
      inp.addEventListener("input", () => {
        const i = Number(inp.dataset.uIdx);
        const f = inp.dataset.uField;
        state.blueprintUnits[i][f] = f === "name" ? inp.value : Math.max(0, Number(inp.value) || 0);
        validateBlueprintLive();
        if (f === "marks") {
          const totalM = Number(document.getElementById("bp-total-marks").value) || 1;
          inp.closest("tr").children[3].textContent = `${Math.round((state.blueprintUnits[i].marks / totalM) * 100)}%`;
        }
      });
    });

    tbody.querySelectorAll("[data-u-del]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (state.blueprintUnits.length <= 1) {
          toast("Keep at least one unit in the blueprint.", "warn");
          return;
        }
        state.blueprintUnits.splice(Number(btn.dataset.uDel), 1);
        renderBlueprintUnits();
        validateBlueprintLive();
      });
    });
  }

  function getDifficultyMix() {
    return {
      Easy: Math.max(0, Number(document.getElementById("diff-easy").value) || 0),
      Medium: Math.max(0, Number(document.getElementById("diff-medium").value) || 0),
      Hard: Math.max(0, Number(document.getElementById("diff-hard").value) || 0),
    };
  }

  let validateTimer = null;
  function validateBlueprintLive() {
    clearTimeout(validateTimer);
    const diff = getDifficultyMix();
    const diffSum = diff.Easy + diff.Medium + diff.Hard;
    const sumEl = document.getElementById("diff-sum-label");
    sumEl.textContent = `Sum: ${diffSum}%`;
    sumEl.style.color = diffSum === 100 ? "var(--ok)" : "var(--danger)";

    validateTimer = setTimeout(async () => {
      const totalMarks = Math.max(1, Number(document.getElementById("bp-total-marks").value) || 1);
      try {
        const res = await api("/api/blueprint/validate", {
          method: "POST",
          body: JSON.stringify({
            total_marks: totalMarks,
            units: state.blueprintUnits.map((u) => ({
              name: u.name || "Untitled",
              marks: Math.max(0, Number(u.marks) || 0) || 1,
              question_count: Math.max(0, Number(u.question_count) || 0) || 1,
            })),
            difficulty_mix: diff,
          }),
        });
        // Check locally for zero values since Pydantic validates gt=0
        const zeroUnits = state.blueprintUnits.filter((u) => (Number(u.marks) || 0) <= 0 || (Number(u.question_count) || 0) <= 0);
        const rawAlloc = state.blueprintUnits.reduce((acc, u) => acc + (Number(u.marks) || 0), 0);
        const rawDelta = rawAlloc - totalMarks;
        const ok = res.is_valid && zeroUnits.length === 0 && rawDelta === 0;

        document.getElementById("bp-marks-readout").textContent = `${rawAlloc} / ${totalMarks}`;
        document.getElementById("bp-units-readout").textContent = `${state.blueprintUnits.length - zeroUnits.length} / ${state.blueprintUnits.length} Units`;

        const bar = document.getElementById("bp-marks-bar");
        const pct = Math.min(100, Math.round((rawAlloc / totalMarks) * 100));
        bar.style.width = `${pct}%`;
        bar.className = "progress-fill" + (rawDelta === 0 ? "" : rawDelta > 0 ? " danger" : " warn");

        const badge = document.getElementById("bp-status-badge");
        badge.textContent = ok ? "Balanced" : "Needs Fix";
        badge.className = `status-badge ${ok ? "ok" : "fail"}`;

        const list = document.getElementById("bp-issues-list");
        const items = [];
        zeroUnits.forEach((u) => items.push(`<li class="error">Unit "${esc(u.name)}" must have at least 1 question and positive marks.</li>`));
        res.issues.forEach((i) => items.push(`<li class="error">${esc(i.message)}</li>`));
        res.warnings.forEach((w) => items.push(`<li class="warn">${esc(w.message)}</li>`));
        if (ok && !items.length) {
          items.push(`<li class="ok">All ${state.blueprintUnits.length} units appear, exact marks match (${totalMarks}), and difficulty sums to 100%.</li>`);
        }
        list.innerHTML = items.join("");
        document.getElementById("btn-generate-paper").disabled = !ok;
      } catch (e) {
        document.getElementById("bp-issues-list").innerHTML = `<li class="error">${esc(e.message)}</li>`;
        document.getElementById("btn-generate-paper").disabled = true;
      }
    }, 120);
  }

  async function handleAutoBalance() {
    const totalMarks = Math.max(2, Number(document.getElementById("bp-total-marks").value) || 40);
    const sanitized = state.blueprintUnits.map((u) => ({
      name: u.name || "Unit",
      marks: Math.max(1, Number(u.marks) || 1),
      question_count: Math.max(1, Number(u.question_count) || 1),
    }));
    const res = await api("/api/blueprint/auto-balance", {
      method: "POST",
      body: JSON.stringify({ total_marks: totalMarks, units: sanitized, difficulty_mix: getDifficultyMix() }),
    });
    state.blueprintUnits = res.units;
    renderBlueprintUnits();
    validateBlueprintLive();
    toast("Marks evenly balanced across all syllabus units.", "ok");
  }

  async function handleGeneratePaper() {
    const btn = document.getElementById("btn-generate-paper");
    const runTask = async () => {
      const exId = document.getElementById("bp-exam-select").value;
      const ex = state.exams.find((e) => e.id === exId);
      const paperKind = state.activePaperKind || "competitive";
      const customName = state.customExamName || "";
      return api("/api/papers/generate", {
        method: "POST",
        body: JSON.stringify({
          title: document.getElementById("bp-title-input").value.trim() || "Generated Question Paper",
          exam_id: ex?.id || null,
          exam_name: ex?.name || customName || "Custom Syllabus Paper",
          tier: ex?.tier || "Custom",
          source_mode: document.getElementById("bp-syllabus-notes").value.trim() ? "notes" : "preset",
          syllabus_notes: document.getElementById("bp-syllabus-notes").value.trim(),
          template_id: document.getElementById("bp-template-select").value,
          total_marks: Number(document.getElementById("bp-total-marks").value),
          duration_minutes: Number(document.getElementById("bp-duration").value) || 60,
          negative_marking: Number(document.getElementById("bp-neg-marking").value) || 0,
          similarity_threshold: (Number(document.getElementById("bp-sim-threshold").value) || 65) / 100,
          exclude_used: document.getElementById("bp-exclude-used").checked,
          allow_pyq: !!document.getElementById("ext-bp-allow-pyq")?.checked,
          video_lock_required: !!document.getElementById("ext-bp-video-lock")?.checked,
          paper_kind: paperKind,
          preferred_type: document.getElementById("bp-question-type").value,
          units: state.blueprintUnits.map((u) => ({
            name: u.name.trim(),
            marks: Number(u.marks),
            question_count: Number(u.question_count),
          })),
          difficulty_mix: getDifficultyMix(),
          provider: state.provider.active_provider,
        }),
      });
    };

    try {
      const res = window.PCMotion
        ? await window.PCMotion.runButtonProgress(btn, runTask, { busy: "Generating…", done: "Paper Ready ✓", holdMs: 420 })
        : await runTask();
      state.papers.unshift(res.paper);
      state.activePaperId = res.paper.id;
      state.activeTemplateId = res.paper.template_id;
      populatePaperSelects();
      await refreshOverviewCounts();
      toast(
        res.fallback_note
          ? `${res.fallback_note} Starting exam — answers unlock after submit.`
          : `Generated ${res.paper.questions.length} balanced questions! Solutions unlock after you submit.`,
        res.fallback_note ? "warn" : "ok"
      );
      await startTakeExam(res.paper.id);
      switchTab("take");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  /* ---------------- Tab 3: Question Bank & Similarity ---------------- */

  function populateBankFilters() {
    const sel = document.getElementById("bank-unit-filter");
    const current = sel.value || "All";
    const units = Array.from(new Set(state.questions.map((q) => q.unit))).sort();
    sel.innerHTML = `<option value="All">All Units (${units.length})</option>` + units.map((u) => `<option value="${esc(u)}">${esc(u)}</option>`).join("");
    if (units.includes(current)) sel.value = current;
  }

  function renderBankList() {
    const unit = document.getElementById("bank-unit-filter").value;
    const diff = document.getElementById("bank-diff-filter").value;
    const status = document.getElementById("bank-status-filter").value;
    const search = document.getElementById("bank-search-input").value.trim().toLowerCase();

    const filtered = state.questions.filter((q) => {
      if (unit !== "All" && q.unit !== unit) return false;
      if (diff !== "All" && q.difficulty !== diff) return false;
      if (status === "available" && q.used_count > 0) return false;
      if (status === "used" && q.used_count === 0) return false;
      if (!search) return true;
      return `${q.code} ${q.question_text} ${q.unit} ${q.exam_family} ${q.solution}`.toLowerCase().includes(search);
    });

    const el = document.getElementById("bank-list");
    if (!filtered.length) {
      el.innerHTML = `<div class="surface" style="text-align:center;color:var(--ink-muted)">No questions match these filters.</div>`;
      return;
    }

    const buildQCard = (q) => {
      const isUsed = q.used_count > 0;
      const usedTag = isUsed
        ? `<span class="badge badge-danger">Used (${q.used_count}): ${esc(q.used_in_papers.join(", "))}</span>`
        : `<span class="badge badge-ok">Available</span>`;
      const optsHtml =
        q.options && q.options.length
          ? `<div class="q-options">${q.options.map((o, i) => `<div><strong>${"ABCD"[i] || i + 1})</strong> ${esc(o)}</div>`).join("")}</div>`
          : "";
      return `
      <article class="q-card ${isUsed ? "is-used" : ""}">
        <div class="q-card-head">
          <div class="q-tags">
            <span class="q-code">${esc(q.code)}</span>
            <span class="badge badge-neutral">${esc(q.unit)}</span>
            <span class="badge badge-neutral">${esc(q.question_type)}</span>
            <span class="badge ${q.difficulty === "Hard" ? "badge-warn" : "badge-neutral"}">${esc(q.difficulty)}</span>
            <span class="badge badge-neutral mono">${fmtNum(q.marks)} M</span>
            ${q.source === "pyq" ? `<span class="badge badge-tier-2">PYQ ${esc(q.year || "")}</span>` : ""}
            ${q.needs_review ? `<span class="badge badge-danger">Needs Review</span>` : ""}
          </div>
          <div style="display:flex;align-items:center;gap:8px">
            ${usedTag}
            ${window.PCMotion ? window.PCMotion.liquidHeartButtonHtml(`q:${q.id}`, `Save ${q.code}`) : ""}
          </div>
        </div>
        <div class="q-prompt">${esc(q.question_text)}</div>
        ${optsHtml}
        <details>
          <summary style="cursor:pointer;font-size:0.82rem;font-weight:600;color:var(--accent);">View Verified Answer &amp; Step-by-Step Solution</summary>
          <div class="solution-drawer"><strong>Answer:</strong> ${esc(q.answer)}\n\n${esc(q.solution)}${q.shortcut ? `<div class="solution-shortcut">Shortcut / Tip: ${esc(q.shortcut)}</div>` : ""}</div>
        </details>
        <div class="q-card-foot">
          <span class="field-hint">${esc(q.exam_family)} &middot; ${esc(q.tier)}${q.topic && q.topic !== "general" ? ` &middot; ${esc(q.topic)}` : ""}</span>
          <div class="review-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-ext-edit-q="${esc(q.id)}">Edit / PYQ</button>
            ${
              isUsed
                ? `<button type="button" class="btn btn-secondary btn-sm" data-reset-q="${esc(q.id)}">Mark Available</button>`
                : `<button type="button" class="btn btn-secondary btn-sm" data-use-q="${esc(q.id)}">Mark Used</button>`
            }
            <button type="button" class="btn btn-ghost btn-sm hold-btn btn-danger-hold" data-del-q="${esc(q.id)}" style="color:var(--danger)" title="Hold 0.8s to delete">Hold: Del</button>
          </div>
        </div>
      </article>`;
    };

    const groupToggle = document.getElementById("bank-group-toggle");
    if (groupToggle && groupToggle.checked) {
      const unitMap = new Map();
      for (const q of filtered) {
        if (!unitMap.has(q.unit)) unitMap.set(q.unit, []);
        unitMap.get(q.unit).push(q);
      }
      el.innerHTML = Array.from(unitMap.entries())
        .map(([uName, uItems]) => {
          const usedCnt = uItems.filter((x) => x.used_count > 0).length;
          return `
        <div class="bank-unit-group">
          <div class="bank-unit-header">
            <span>${esc(uName)}</span>
            <span style="display:inline-flex;gap:6px">
              <span class="badge badge-ok mono">${uItems.length - usedCnt} available</span>
              ${usedCnt ? `<span class="badge badge-danger mono">${usedCnt} used</span>` : ""}
            </span>
          </div>
          <div class="bank-list">${uItems.map(buildQCard).join("")}</div>
        </div>`;
        })
        .join("");
    } else {
      el.innerHTML = filtered.map(buildQCard).join("");
    }

    el.querySelectorAll("[data-use-q]").forEach((b) =>
      b.addEventListener("click", async () => {
        const updated = await api(`/api/questions/${b.dataset.useQ}/usage`, { method: "POST", body: JSON.stringify({ paper_code: "MANUAL-CHECK" }) });
        replaceBankItem(updated);
        toast(`${updated.code} marked as Used (will be excluded from new papers).`, "warn");
      })
    );
    el.querySelectorAll("[data-reset-q]").forEach((b) =>
      b.addEventListener("click", async () => {
        const updated = await api(`/api/questions/${b.dataset.resetQ}/usage`, { method: "POST", body: JSON.stringify({ reset: true }) });
        replaceBankItem(updated);
        toast(`${updated.code} restored to Available.`, "ok");
      })
    );
    el.querySelectorAll("[data-del-q]").forEach((b) => {
      if (window.PCMotion) {
        window.PCMotion.attachHoldToConfirm(
          b,
          async () => {
            await api(`/api/questions/${b.dataset.delQ}`, { method: "DELETE" });
            state.questions = state.questions.filter((x) => x.id !== b.dataset.delQ);
            renderBankList();
            await refreshOverviewCounts();
            toast("Question deleted.", "info");
          },
          { duration: 750, title: "Hold to delete question" }
        );
      } else {
        b.addEventListener("click", async () => {
          if (!confirm("Delete this question from the bank?")) return;
          await api(`/api/questions/${b.dataset.delQ}`, { method: "DELETE" });
          state.questions = state.questions.filter((x) => x.id !== b.dataset.delQ);
          renderBankList();
          await refreshOverviewCounts();
          toast("Question deleted.", "info");
        });
      }
    });
    if (window.PCMotion) {
      window.PCMotion.bindLiquidHearts(el, (_id, loved) => {
        syncMenuUser();
        toast(loved ? "Question bookmarked." : "Bookmark removed.", loved ? "ok" : "info");
      });
    }
  }

  function replaceBankItem(updated) {
    const idx = state.questions.findIndex((x) => x.id === updated.id);
    if (idx !== -1) state.questions[idx] = updated;
    renderBankList();
    refreshOverviewCounts();
  }

  async function runSimilarityCheck() {
    const text = document.getElementById("sim-input-text").value.trim();
    const out = document.getElementById("sim-results-area");
    if (!text) {
      toast("Paste a question first to check similarity.", "warn");
      return;
    }
    const res = await api("/api/questions/similarity-check", {
      method: "POST",
      body: JSON.stringify({ text, threshold: 0.65 }),
    });
    out.classList.remove("hidden");
    const statusHtml = res.is_duplicate
      ? `<div class="inline-alert error"><strong>Duplicate / High Overlap Detected (${res.max_percent}% similarity)</strong> — Exceeds the 65% threshold. Do not add directly without rewriting.</div>`
      : `<div class="inline-alert info"><strong>Unique enough to add (${res.max_percent}% max overlap)</strong> — Below the 65% repeat threshold.</div>`;

    const matchesHtml = res.matches
      .map(
        (m) => `
      <div class="sim-match-row ${m.flagged ? "flagged" : ""}">
        <div class="sim-match-top">
          <span>${esc(m.code)} &middot; ${esc(m.unit)} ${m.is_used ? '<span class="badge badge-danger">USED</span>' : '<span class="badge badge-ok">BANK</span>'}</span>
          <span class="mono">${Math.round(m.score * 100)}% overlap</span>
        </div>
        <div>${esc(m.question_text)}</div>
        <div class="field-hint mt-sm">Cosine: ${Math.round(m.token_cosine * 100)}% &middot; Bigram: ${Math.round(m.bigram_jaccard * 100)}% &middot; Char-4g: ${Math.round(m.char_jaccard * 100)}% ${m.shared_terms.length ? `&middot; Shared: ${esc(m.shared_terms.join(", "))}` : ""}</div>
      </div>`
      )
      .join("");
    out.innerHTML = statusHtml + (matchesHtml || `<div class="field-hint">No closely related questions found in the bank.</div>`);
  }

  /* ---------------- Tab 4: Teacher Review Gate ---------------- */

  function populatePaperSelects() {
    const html = state.papers.length
      ? state.papers.map((p) => {
          const shortTitle = p.title.length > 44 ? p.title.slice(0, 43) + "…" : p.title;
          return `<option value="${esc(p.id)}">${esc(p.paper_code)} · ${esc(shortTitle)} (${p.status === "final" ? "Final" : "Review"})</option>`;
        }).join("")
      : `<option value="">No papers generated yet</option>`;
    ["review-paper-select", "export-paper-select", "take-paper-select"].forEach((id) => {
      const sel = document.getElementById(id);
      if (!sel) return;
      sel.innerHTML = html;
      if (state.activePaperId && state.papers.some((p) => p.id === state.activePaperId)) {
        sel.value = state.activePaperId;
      }
    });
    const active = getActivePaper();
    document.getElementById("bot-context-label").textContent = active
      ? `Exams Guide · Bank · ${active.paper_code}`
      : "Exams Guide & Question Bank";
  }

  /* ---------------- Tab: Take Exam (Answers Hidden Until Submit) ---------------- */

  function formatMMSS(sec) {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function stopExamTimer() {
    if (state.takeTimerHandle) {
      clearInterval(state.takeTimerHandle);
      state.takeTimerHandle = null;
    }
    state.takeTimerRunning = false;
  }

  function startExamTimer() {
    stopExamTimer();
    state.takeTimerRunning = true;
    const btn = document.getElementById("btn-toggle-timer");
    if (btn) btn.textContent = "Pause";
    state.takeTimerHandle = setInterval(() => {
      if (!state.takeTimerRunning) return;
      state.takeElapsedSec += 1;
      state.takeRemainingSec = Math.max(0, state.takeRemainingSec - 1);
      updateTimerDisplay();
      if (state.takeRemainingSec === 0) {
        stopExamTimer();
        toast("Time is up! Submitting your exam to unlock solutions…", "warn");
        submitTakeExam(true);
      }
    }, 1000);
  }

  function updateTimerDisplay() {
    const el = document.getElementById("exam-timer-display");
    const pill = document.getElementById("exam-timer-pill");
    if (!el || !pill) return;
    el.textContent = formatMMSS(state.takeRemainingSec);
    pill.classList.toggle("low", state.takeRemainingSec <= 120 && state.takeRemainingSec > 0);
  }

  async function startTakeExam(paperId, retryIds = null) {
    if (!paperId) return;
    const stage = document.getElementById("take-question-stage");
    if (window.PCMotion && stage) {
      stage.innerHTML = window.PCMotion.skeletonCardsHtml(1, "take");
    }
    try {
      const qs = retryIds && retryIds.length ? `?ids=${encodeURIComponent(retryIds.join(","))}` : "";
      const data = await api(`/api/papers/${paperId}/take${qs}`);
      state.activePaperId = paperId;
      state.takePaper = data;
      state.takeIdx = 0;
      state.takeAnswers = {};
      state.takeMarked = new Set();
      state.takeMode = retryIds && retryIds.length ? "wrong_retry" : "full";
      state.takeElapsedSec = 0;
      state.takeRemainingSec = retryIds && retryIds.length
        ? Math.max(120, data.questions.length * 90)
        : Math.max(60, (Number(data.duration_minutes) || 30) * 60);

      const banner = document.getElementById("take-retry-banner");
      if (state.takeMode === "wrong_retry") {
        banner.textContent = `Retry Mode: Attempting ${data.questions.length} previously missed question(s). Keys unlock again after you submit.`;
        banner.classList.remove("hidden");
      } else {
        banner.classList.add("hidden");
      }

      const sel = document.getElementById("take-paper-select");
      if (sel) sel.value = paperId;
      updateTimerDisplay();
      startExamTimer();
      renderTakeExam();
      if (window.PCMotion && stage) window.PCMotion.revealHandoff(stage);
    } catch (err) {
      if (stage) stage.innerHTML = `<div class="take-empty">Could not load exam paper. Try another paper from the dropdown above.</div>`;
      toast(`Could not load exam: ${err.message}`, "error");
    }
  }

  function renderTakeExam() {
    const stage = document.getElementById("take-question-stage");
    const palette = document.getElementById("take-palette-grid");
    const metaBox = document.getElementById("take-meta-summary");
    const paper = state.takePaper;

    if (!paper || !paper.questions || !paper.questions.length) {
      stage.innerHTML = `<div class="take-empty">No paper loaded yet. Generate one in <strong>Builder</strong> or select an existing paper above.</div>`;
      palette.innerHTML = "";
      metaBox.innerHTML = "";
      document.getElementById("take-progress-badge").textContent = "0 / 0";
      return;
    }

    const total = paper.questions.length;
    const q = paper.questions[state.takeIdx] || paper.questions[0];
    const currentAns = state.takeAnswers[q.id] || "";
    const isMarked = state.takeMarked.has(q.id);
    const answeredCount = paper.questions.filter((item) => (state.takeAnswers[item.id] || "").trim() !== "").length;

    document.getElementById("take-progress-badge").textContent = `${answeredCount} / ${total}`;

    let responseHtml = "";
    if (q.question_type === "MCQ" && q.options && q.options.length) {
      const letters = ["A", "B", "C", "D"];
      responseHtml = `
        <div class="option-buttons-grid" role="radiogroup" aria-label="Answer options">
          ${q.options
            .map((opt, oi) => {
              const key = letters[oi] || String(oi + 1);
              const selected = currentAns === key;
              return `
            <button type="button" class="option-btn ${selected ? "selected" : ""}" data-opt-key="${key}" aria-pressed="${selected}">
              <span class="option-key">${key}</span>
              <span class="option-label">${esc(opt)}</span>
            </button>`;
            })
            .join("")}
        </div>`;
    } else {
      responseHtml = `
        <div class="field" style="margin-bottom:20px">
          <label for="take-text-answer">Your Written Response (compared with Model Answer &amp; Rubric after submit)</label>
          <textarea id="take-text-answer" class="input-control" rows="6" placeholder="Write your answer, key steps, or points here...">${esc(currentAns)}</textarea>
        </div>`;
    }

    stage.innerHTML = `
      <div class="take-q-header">
        <div class="q-tags">
          <strong class="mono" style="font-size:0.95rem">Question ${state.takeIdx + 1} of ${total}</strong>
          <span class="badge badge-neutral">${esc(q.unit)}</span>
          <span class="badge badge-neutral">${esc(q.difficulty)}</span>
          <span class="badge badge-neutral mono">+${fmtNum(q.marks)} M</span>
          ${Number(paper.negative_marking) > 0 && q.question_type === "MCQ" ? `<span class="badge badge-danger mono">-${fmtNum(paper.negative_marking)} wrong</span>` : ""}
        </div>
        <button type="button" class="btn btn-sm ${isMarked ? "btn-primary" : "btn-secondary"}" id="btn-mark-review">
          ${isMarked ? "Marked for Review ★" : "Mark for Review"}
        </button>
      </div>

      <div class="take-q-prompt">${esc(q.question_text)}</div>
      ${responseHtml}

      <div class="field-hint" style="margin-bottom:14px">Answer key &amp; step-by-step solution are locked until you submit the exam.</div>

      <div class="take-nav-footer">
        <div class="review-actions">
          <button type="button" class="btn btn-secondary" id="btn-take-prev" ${state.takeIdx === 0 ? "disabled" : ""}>&larr; Previous</button>
          <button type="button" class="btn btn-ghost" id="btn-clear-resp">Clear Response</button>
        </div>
        <div class="review-actions">
          ${
            state.takeIdx < total - 1
              ? `<button type="button" class="btn btn-primary" id="btn-take-next">Save &amp; Next &rarr;</button>`
              : `<button type="button" class="btn btn-success" id="btn-take-finish">Submit Exam &amp; View Solutions</button>`
          }
        </div>
      </div>`;

    // Wire option buttons
    stage.querySelectorAll("[data-opt-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.optKey;
        if (state.takeAnswers[q.id] === key) delete state.takeAnswers[q.id];
        else state.takeAnswers[q.id] = key;
        renderTakeExam();
      });
    });

    const textBox = document.getElementById("take-text-answer");
    if (textBox) {
      textBox.addEventListener("input", () => {
        state.takeAnswers[q.id] = textBox.value;
        updatePaletteOnly();
      });
    }

    document.getElementById("btn-mark-review").addEventListener("click", () => {
      if (state.takeMarked.has(q.id)) state.takeMarked.delete(q.id);
      else state.takeMarked.add(q.id);
      renderTakeExam();
    });
    document.getElementById("btn-clear-resp").addEventListener("click", () => {
      delete state.takeAnswers[q.id];
      renderTakeExam();
    });
    const prev = document.getElementById("btn-take-prev");
    if (prev) prev.addEventListener("click", () => { state.takeIdx = Math.max(0, state.takeIdx - 1); renderTakeExam(); });
    const next = document.getElementById("btn-take-next");
    if (next) next.addEventListener("click", () => { state.takeIdx = Math.min(total - 1, state.takeIdx + 1); renderTakeExam(); });
    const finish = document.getElementById("btn-take-finish");
    if (finish) finish.addEventListener("click", () => submitTakeExam(false));

    metaBox.innerHTML = `
      <div><strong>Paper:</strong> ${esc(paper.paper_code)}</div>
      <div><strong>Max Marks:</strong> ${fmtNum(paper.total_marks)} &middot; <strong>Neg. Marking:</strong> ${Number(paper.negative_marking) > 0 ? `-${fmtNum(paper.negative_marking)}` : "None"}</div>
      <div><strong>Tip:</strong> Click option buttons or press <code>A–D</code>, then <code>&larr;/&rarr;</code> to move.</div>`;

    updatePaletteOnly();
  }

  function updatePaletteOnly() {
    const palette = document.getElementById("take-palette-grid");
    const paper = state.takePaper;
    if (!paper || !palette) return;
    const answeredCount = paper.questions.filter((item) => (state.takeAnswers[item.id] || "").trim() !== "").length;
    document.getElementById("take-progress-badge").textContent = `${answeredCount} / ${paper.questions.length}`;

    const groups = [
      { label: "Part A · Objective", items: [] },
      { label: "Part B · Short Answer", items: [] },
      { label: "Part C · Descriptive", items: [] },
    ];
    paper.questions.forEach((item, idx) => {
      if (item.question_type === "MCQ") groups[0].items.push({ item, idx });
      else if (item.question_type === "Descriptive" || Number(item.marks) >= 8) groups[2].items.push({ item, idx });
      else groups[1].items.push({ item, idx });
    });

    const nonEmpty = groups.filter((g) => g.items.length > 0);
    palette.style.display = "block";
    palette.innerHTML = nonEmpty
      .map(
        (g) => `
      <div class="palette-part-label">${esc(g.label)} (${g.items.length})</div>
      <div class="palette-grid">${g.items
        .map(({ item, idx }) => {
          const ans = (state.takeAnswers[item.id] || "").trim() !== "";
          const mk = state.takeMarked.has(item.id);
          const cur = idx === state.takeIdx;
          return `<button type="button" class="pal-btn ${ans ? "answered" : ""} ${mk ? "marked" : ""} ${cur ? "current" : ""}" data-jump-idx="${idx}">${idx + 1}</button>`;
        })
        .join("")}</div>`
      )
      .join("");

    palette.querySelectorAll("[data-jump-idx]").forEach((b) =>
      b.addEventListener("click", () => {
        state.takeIdx = Number(b.dataset.jumpIdx);
        renderTakeExam();
      })
    );
  }

  async function submitTakeExam(autoSubmitted = false) {
    const paper = state.takePaper;
    if (!paper) return toast("Load an exam paper first.", "warn");
    const answeredCount = paper.questions.filter((item) => (state.takeAnswers[item.id] || "").trim() !== "").length;
    const unanswered = paper.questions.length - answeredCount;
    if (!autoSubmitted && unanswered > 0) {
      const ok = confirm(`You still have ${unanswered} unanswered question(s). Submit now and unlock the Answer Key & Performance Evaluation?`);
      if (!ok) return;
    }

    stopExamTimer();
    const candidateName = (document.getElementById("take-candidate-name")?.value || "").trim() || state.currentUser.name;
    const vlAudit = window.PCVideoLock ? window.PCVideoLock.getAudit() : { video_lock_used: false, violation_count: 0, proctor_log: [] };
    const activeStu = window.PCExt ? window.PCExt.getActiveStudent() : null;
    if (window.PCVideoLock && vlAudit.active) window.PCVideoLock.stop();
    try {
      const attempt = await api(`/api/papers/${paper.id}/submit-attempt`, {
        method: "POST",
        body: JSON.stringify({
          candidate_name: candidateName,
          student_roll: activeStu?.roll || "",
          answers: state.takeAnswers,
          time_spent_seconds: state.takeElapsedSec,
          attempt_mode: state.takeMode,
          question_ids: paper.questions.map((q) => q.id),
          video_lock_used: !!vlAudit.video_lock_used,
          violation_count: vlAudit.violation_count || 0,
          proctor_log: vlAudit.proctor_log || [],
        }),
      });
      if (window.PCVideoLock) window.PCVideoLock.resetAudit();
      state.activeAttemptId = attempt.id;
      state.evalFilter = "all";
      await loadAttemptsAndRender();
      await refreshOverviewCounts();
      const syncNote = attempt.apps_script_sync
        ? (attempt.apps_script_sync.ok ? " Synced to Google Sheet." : " (Sheet sync failed.)")
        : "";
      toast(`Submitted! Scored ${fmtNum(attempt.net_score)} / ${fmtNum(attempt.max_marks)} — Answer Key & Solutions unlocked.${syncNote}`, "ok");
      switchTab("performance");
    } catch (err) {
      toast(`Submission failed: ${err.message}`, "error");
    }
  }

  /* ---------------- Tab: Performance Evaluation Page ---------------- */

  async function loadAttemptsAndRender() {
    try {
      const data = await api("/api/attempts");
      state.attemptsSummary = data.summary;
      state.attempts = data.attempts || [];
      if (state.attempts.length && !state.attempts.some((a) => a.id === state.activeAttemptId)) {
        state.activeAttemptId = state.attempts[0].id;
      }
      renderPerformancePage();
    } catch (err) {
      toast(`Could not load performance data: ${err.message}`, "error");
    }
  }

  function renderPerformancePage() {
    const sum = state.attemptsSummary || { total_attempts: 0, avg_score_percent: 0, avg_accuracy_percent: 0, best_score_percent: 0, total_correct: 0 };
    document.getElementById("perf-stat-attempts").textContent = sum.total_attempts;
    document.getElementById("perf-stat-avg-score").textContent = `${sum.avg_score_percent}%`;
    document.getElementById("perf-stat-avg-acc").textContent = `${sum.avg_accuracy_percent}%`;
    document.getElementById("perf-stat-best").textContent = `${sum.best_score_percent}%`;
    document.getElementById("perf-stat-correct").textContent = sum.total_correct;

    const sel = document.getElementById("perf-attempt-select");
    const retryBtn = document.getElementById("btn-retry-wrong");
    const retakeBtn = document.getElementById("btn-retake-full");
    const content = document.getElementById("perf-content-area");
    const historyBody = document.getElementById("perf-history-body");

    if (!state.attempts.length) {
      sel.innerHTML = `<option value="">No completed attempts yet</option>`;
      retryBtn.disabled = true;
      retakeBtn.disabled = true;
      content.innerHTML = `
        <div class="surface" style="text-align:center;padding:42px 24px">
          <h2>No completed exams yet</h2>
          <p class="section-sub" style="margin:8px auto 18px">Complete any paper in the <strong>Take Exam</strong> hall to unlock the Answer Key, step-by-step solutions, negative marking breakdown, and unit-wise strengths here.</p>
          <button type="button" class="btn btn-primary" id="btn-empty-go-take">Start Practice Exam &rarr;</button>
        </div>`;
      historyBody.innerHTML = `<tr><td colspan="9" style="text-align:center;color:var(--ink-muted)">Attempt history will appear here after your first submission.</td></tr>`;
      const goBtn = document.getElementById("btn-empty-go-take");
      if (goBtn) goBtn.addEventListener("click", () => switchTab("take"));
      return;
    }

    sel.innerHTML = state.attempts
      .map((a) => `<option value="${esc(a.id)}">${esc(a.paper_code)} — ${fmtNum(a.net_score)}/${fmtNum(a.max_marks)} (${a.score_percent}%) · ${esc(a.candidate_name)}</option>`)
      .join("");
    sel.value = state.activeAttemptId || state.attempts[0].id;

    const att = state.attempts.find((a) => a.id === sel.value) || state.attempts[0];
    const ev = att.evaluation || {};
    const wrongIds = (ev.items || []).filter((it) => it.status === "wrong" || it.status === "skipped").map((it) => it.pq_id);
    retryBtn.disabled = wrongIds.length === 0;
    retakeBtn.disabled = false;

    const bandClass = ev.readiness_band === "Exam Ready" || ev.readiness_band === "Strong" ? "badge-ok" : ev.readiness_band === "Developing" ? "badge-warn" : "badge-danger";

    const unitBarsHtml = (ev.unit_breakdown || [])
      .map((u) => {
        const barCls = u.score_percent >= 70 ? "" : u.score_percent >= 45 ? "warn" : "danger";
        return `
      <div class="unit-bar-row">
        <div class="unit-bar-meta">
          <strong>${esc(u.unit)}</strong>
          <span class="mono">${fmtNum(u.earned)} / ${fmtNum(u.max_marks)} M &middot; ${u.accuracy_percent}% acc (${u.correct}✓ ${u.wrong}✗ ${u.skipped}–)</span>
        </div>
        <div class="progress-track"><div class="progress-fill ${barCls}" style="width:${Math.max(2, u.score_percent)}%"></div></div>
      </div>`;
      })
      .join("");

    const diffCardsHtml = (ev.difficulty_breakdown || [])
      .map(
        (d) => `
      <div class="perf-mini-stat">
        <span>${esc(d.difficulty)}</span>
        <strong>${d.accuracy_percent}%</strong>
        <span>${d.correct}/${d.total} correct</span>
      </div>`
      )
      .join("");

    const items = (ev.items || []).filter((it) => {
      if (state.evalFilter === "all") return true;
      if (state.evalFilter === "descriptive") return it.question_type !== "MCQ";
      return it.status === state.evalFilter;
    });

    const evalCardsHtml = items.length
      ? items
          .map((it) => {
            const stBadge =
              it.status === "correct"
                ? `<span class="badge badge-ok">CORRECT (+${fmtNum(it.awarded_marks)} M)</span>`
                : it.status === "wrong"
                  ? `<span class="badge badge-danger">WRONG (${it.penalty > 0 ? `-${fmtNum(it.penalty)}` : "0"} M)</span>`
                  : it.status === "manual_graded"
                    ? `<span class="badge badge-ok">SELF-GRADED (${fmtNum(it.awarded_marks)}/${fmtNum(it.marks)} M)</span>`
                    : it.status === "pending_manual"
                      ? `<span class="badge badge-warn">COMPARE WITH RUBRIC</span>`
                      : `<span class="badge badge-neutral">SKIPPED (0 M)</span>`;

            let optsHtml = "";
            if (it.options && it.options.length) {
              const letters = ["A", "B", "C", "D"];
              optsHtml = `<div style="display:flex;flex-direction:column;gap:5px;margin:10px 0">
                ${it.options
                  .map((o, i) => {
                    const key = letters[i] || String(i + 1);
                    const isCorr = key === it.correct_letter;
                    const isUser = key === (it.user_answer || "").toUpperCase();
                    const cls = isCorr ? "is-correct" : isUser && !isCorr ? "is-wrong" : "";
                    const tag = isCorr && isUser ? "Your pick ✓" : isCorr ? "Correct Key" : isUser ? "Your pick ✗" : "";
                    return `<div class="eval-opt-row ${cls}"><span><strong>(${key})</strong> ${esc(o)}</span><span>${tag}</span></div>`;
                  })
                  .join("")}
              </div>`;
            } else {
              optsHtml = `
                <div class="inline-alert info mt-sm"><strong>Your Written Response:</strong> ${it.user_answer ? esc(it.user_answer) : "<em>(Blank / Skipped)</em>"}</div>
                <div class="self-score-box">
                  <span><strong>Self-Evaluation:</strong> Award marks out of ${fmtNum(it.marks)} after reading the rubric:</span>
                  <input type="number" min="0" max="${it.marks}" step="0.5" value="${it.status === "manual_graded" ? it.awarded_marks : ""}" placeholder="0–${fmtNum(it.marks)}" class="input-control mono" style="width:90px" data-self-inp="${esc(it.pq_id)}">
                  <button type="button" class="btn btn-primary btn-sm" data-self-save="${esc(it.pq_id)}" data-max="${it.marks}">Save Score</button>
                </div>`;
            }

            return `
          <article class="eval-q-card ${it.status}">
            <div class="q-card-head">
              <div class="q-tags">
                <strong class="mono">Q${it.number}</strong>
                <span class="q-code">${esc(it.code)}</span>
                <span class="badge badge-neutral">${esc(it.unit)}</span>
                <span class="badge badge-neutral">${esc(it.difficulty)}</span>
              </div>
              ${stBadge}
            </div>
            <div class="q-prompt">${esc(it.question_text)}</div>
            ${optsHtml}
            <div class="solution-drawer"><strong>Answer Key:</strong> ${esc(it.correct_answer)}\n\n${esc(it.solution)}${it.shortcut ? `<div class="solution-shortcut">Shortcut / Tip: ${esc(it.shortcut)}</div>` : ""}</div>
            <div class="q-card-foot">
              <span class="field-hint">${it.status === "wrong" ? "Review this concept before your next retry." : "Step-by-step solution unlocked after exam completion."}</span>
              <button type="button" class="btn btn-ghost btn-sm" data-eval-bot="Explain Q${it.number} step by step with a shortcut">Ask Query Bot to Explain</button>
            </div>
          </article>`;
          })
          .join("")
      : `<div class="surface" style="text-align:center;color:var(--ink-muted)">No questions in this filter category.</div>`;

    content.innerHTML = `
      <div class="surface perf-hero-card">
        <div class="perf-score-dial">
          <div class="perf-score-big">${fmtNum(att.net_score)} <span style="font-size:1.1rem;color:var(--ink-muted)">/ ${fmtNum(att.max_marks)}</span></div>
          <div class="perf-score-sub mono">${att.score_percent}% Score</div>
          <div style="margin-top:10px"><span class="badge ${bandClass}">${esc(ev.readiness_band || "Evaluated")}</span></div>
        </div>
        <div>
          <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:12px">
            <div>
              <h3>${esc(att.paper_title)}</h3>
              <div class="field-hint">${esc(att.paper_code)} &middot; Candidate: ${esc(att.candidate_name)} &middot; Time: ${formatMMSS(att.time_spent_seconds)}</div>
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              ${att.video_lock_used ? `<span class="badge ${att.violation_count > 0 ? "badge-warn" : "badge-ok"}">Video Lock · ${att.violation_count} Flag(s)</span>` : ""}
              <span class="badge badge-neutral">${att.attempt_mode === "wrong_retry" ? "Retry Wrong Mode" : "Full Paper"}</span>
            </div>
          </div>
          ${att.video_lock_used && (att.proctor_log || []).length ? `<details class="mb-sm" style="margin-bottom:10px"><summary style="cursor:pointer;font-size:0.78rem;color:var(--ai-primary);font-weight:600">View Video Lock Audit Log (${att.proctor_log.length} event(s))</summary><div class="vl-ov-log mt-sm">${att.proctor_log.map((l) => `<div><span class="mono">${esc(l.ts || "")}</span> · <strong>${esc(l.type || "")}</strong> — ${esc(l.detail || "")}</div>`).join("")}</div></details>` : ""}
          <div class="perf-stats-grid">
            <div class="perf-mini-stat ok"><strong>${att.correct_count}</strong><span>Correct</span></div>
            <div class="perf-mini-stat danger"><strong>${att.wrong_count}</strong><span>Wrong</span></div>
            <div class="perf-mini-stat"><strong>${att.skipped_count}</strong><span>Skipped</span></div>
            <div class="perf-mini-stat"><strong>${att.accuracy_percent}%</strong><span>Accuracy</span></div>
            <div class="perf-mini-stat"><strong>+${fmtNum(att.raw_score)}</strong><span>Raw Marks</span></div>
            <div class="perf-mini-stat danger"><strong>-${fmtNum(att.negative_deducted)}</strong><span>Neg. Deducted</span></div>
            <div class="perf-mini-stat warn"><strong>${att.pending_manual_count}</strong><span>Needs Self-Score</span></div>
            <div class="perf-mini-stat"><strong>${formatMMSS(att.time_spent_seconds)}</strong><span>Time Taken</span></div>
          </div>
        </div>
      </div>

      <div class="perf-analytics-grid">
        <div class="surface">
          <h3 style="margin-bottom:14px">Unit-Wise Performance Breakdown</h3>
          ${unitBarsHtml}
        </div>
        <div class="surface">
          <h3>Difficulty Breakdown &amp; Insights</h3>
          <div class="diff-card-grid">${diffCardsHtml}</div>
          <div class="divider-rule"></div>
          <div class="field">
            <label>Strong Units (≥70%)</label>
            <div class="insight-pills">${(ev.strong_units || []).length ? ev.strong_units.map((u) => `<span class="badge badge-ok">${esc(u)}</span>`).join("") : `<span class="field-hint">Keep practicing to build strong units.</span>`}</div>
          </div>
          <div class="field mt-md">
            <label>Focus Areas (&lt;50%)</label>
            <div class="insight-pills">${(ev.weak_units || []).length ? ev.weak_units.map((u) => `<span class="badge badge-danger">${esc(u)}</span>`).join("") : `<span class="badge badge-ok">No weak units detected!</span>`}</div>
          </div>
        </div>
      </div>

      <div class="section-block">
        <div class="filter-toolbar">
          <div>
            <h2>Unlocked Answer Key &amp; Step-by-Step Solutions</h2>
            <p class="field-hint">Revealed because this attempt has been completed and submitted.</p>
          </div>
          <div class="filter-group">
            ${["all", "wrong", "skipped", "correct", "descriptive"]
              .map((f) => `<button type="button" class="filter-pill ${state.evalFilter === f ? "active" : ""}" data-eval-filter="${f}">${f.charAt(0).toUpperCase() + f.slice(1)}</button>`)
              .join("")}
          </div>
        </div>
        ${evalCardsHtml}
      </div>`;

    content.querySelectorAll("[data-eval-filter]").forEach((b) =>
      b.addEventListener("click", () => {
        state.evalFilter = b.dataset.evalFilter;
        renderPerformancePage();
      })
    );

    content.querySelectorAll("[data-self-save]").forEach((b) =>
      b.addEventListener("click", async () => {
        const pqId = b.dataset.selfSave;
        const inp = content.querySelector(`[data-self-inp="${pqId}"]`);
        const val = Number(inp?.value);
        if (Number.isNaN(val) || val < 0 || val > Number(b.dataset.max)) {
          return toast(`Enter a score between 0 and ${b.dataset.max}.`, "warn");
        }
        try {
          const updated = await api(`/api/attempts/${att.id}/self-score`, {
            method: "PATCH",
            body: JSON.stringify({ pq_id: pqId, awarded_marks: val }),
          });
          const idx = state.attempts.findIndex((x) => x.id === updated.id);
          if (idx !== -1) state.attempts[idx] = updated;
          await loadAttemptsAndRender();
          toast("Self-evaluation saved and total score updated.", "ok");
        } catch (err) {
          toast(err.message, "error");
        }
      })
    );

    content.querySelectorAll("[data-eval-bot]").forEach((b) =>
      b.addEventListener("click", () => {
        state.activePaperId = att.paper_id;
        openBotDrawer();
        sendChatMessage(b.dataset.evalBot);
      })
    );

    // Attempt History table
    historyBody.innerHTML = state.attempts
      .map((a) => {
        const dt = new Date(a.created_at).toLocaleDateString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
        const bnd = a.evaluation?.readiness_band || "Evaluated";
        const bCls = bnd === "Exam Ready" || bnd === "Strong" ? "badge-ok" : bnd === "Developing" ? "badge-warn" : "badge-danger";
        return `
      <tr>
        <td class="mono field-hint">${esc(dt)}</td>
        <td><strong>${esc(a.paper_code)}</strong><div class="field-hint">${esc(a.paper_title)}</div></td>
        <td>${esc(a.candidate_name)}</td>
        <td><span class="badge badge-neutral">${a.attempt_mode === "wrong_retry" ? "Retry" : "Full"}</span></td>
        <td class="mono"><strong>${fmtNum(a.net_score)}/${fmtNum(a.max_marks)}</strong> (${a.score_percent}%)</td>
        <td class="mono">${a.accuracy_percent}%</td>
        <td class="mono">${formatMMSS(a.time_spent_seconds)}</td>
        <td><span class="badge ${bCls}">${esc(bnd)}</span></td>
        <td>
          <div class="review-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-view-att="${esc(a.id)}">View</button>
            <button type="button" class="btn btn-ghost btn-sm" style="color:var(--danger)" data-del-att="${esc(a.id)}">Del</button>
          </div>
        </td>
      </tr>`;
      })
      .join("");

    historyBody.querySelectorAll("[data-view-att]").forEach((b) =>
      b.addEventListener("click", () => {
        state.activeAttemptId = b.dataset.viewAtt;
        state.evalFilter = "all";
        renderPerformancePage();
        window.scrollTo({ top: 0, behavior: "smooth" });
      })
    );
    historyBody.querySelectorAll("[data-del-att]").forEach((b) =>
      b.addEventListener("click", async () => {
        if (!confirm("Delete this attempt record?")) return;
        await api(`/api/attempts/${b.dataset.delAtt}`, { method: "DELETE" });
        await loadAttemptsAndRender();
        await refreshOverviewCounts();
        toast("Attempt deleted.", "info");
      })
    );

    if (window.PCMotion) {
      requestAnimationFrame(() => {
        window.PCMotion.updateAllGliders();
        window.PCMotion.refreshTilt(".perf-score-dial, .metric-item");
      });
    }
  }

  function getActivePaper() {
    return state.papers.find((p) => p.id === state.activePaperId) || state.papers[0] || null;
  }

  function replacePaper(updated) {
    const idx = state.papers.findIndex((p) => p.id === updated.id);
    if (idx !== -1) state.papers[idx] = updated;
    else state.papers.unshift(updated);
    populatePaperSelects();
    refreshOverviewCounts();
  }

  function setHoldButtonLabel(btn, text) {
    if (!btn) return;
    let lbl = btn.querySelector(":scope > .hold-text");
    if (!lbl) {
      const fill = btn.querySelector(":scope > .hold-fill");
      btn.textContent = "";
      if (fill) btn.appendChild(fill);
      lbl = document.createElement("span");
      lbl.className = "hold-text";
      btn.appendChild(lbl);
    }
    lbl.textContent = text;
  }

  function renderReviewPanel() {
    const paper = getActivePaper();
    const sumEl = document.getElementById("review-paper-summary");
    const listEl = document.getElementById("review-questions-list");
    const keysBtn = document.getElementById("btn-toggle-review-keys");
    if (keysBtn) keysBtn.textContent = state.showReviewKeys ? "Hide Keys & Solutions" : "Show Keys & Solutions";
    if (!paper) {
      sumEl.innerHTML = `<div>No paper selected. Go to <strong>Builder</strong> to generate one first.</div>`;
      listEl.innerHTML = "";
      return;
    }

    const rev = paper.review_summary || { total: paper.questions.length, approved: 0, flagged: 0, pending: 0, ready_to_finalize: false };
    const pct = rev.total ? Math.round((rev.approved / rev.total) * 100) : 0;
    const isFinal = paper.status === "final";
    const finBtn = document.getElementById("btn-finalize-paper");
    setHoldButtonLabel(finBtn, isFinal ? "Official Final Paper ✓" : "Hold to Finalize");
    finBtn.disabled = isFinal;

    sumEl.innerHTML = `
      <div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span class="q-code">${esc(paper.paper_code)}</span>
          <span class="badge ${isFinal ? "badge-ok" : "badge-warn"}">${isFinal ? "OFFICIAL FINAL" : "NEEDS REVIEW"}</span>
          <span class="badge badge-neutral mono">${fmtNum(paper.total_marks)} Marks</span>
          <span class="badge badge-neutral">${esc(paper.llm_provider)} engine</span>
        </div>
        <h3 style="margin-top:4px">${esc(paper.title)}</h3>
        ${paper.reviewer_name ? `<div class="field-hint">Reviewer: ${esc(paper.reviewer_name)}</div>` : ""}
      </div>
      <div class="review-progress-wrap">
        <div class="meter-row">
          <span>Approval Progress</span>
          <strong class="mono">${rev.approved} / ${rev.total} Approved${rev.flagged ? ` &middot; ${rev.flagged} Flagged` : ""}</strong>
        </div>
        <div class="progress-track">
          <div class="progress-fill ${rev.flagged ? "danger" : pct < 100 ? "warn" : ""}" style="width:${pct}%"></div>
        </div>
      </div>`;

    listEl.innerHTML = paper.questions
      .map((q, idx) => {
        const rs = q.review_status || "pending";
        const isEditing = state.editingQuestionId === q.id;
        const simBadge = q.similarity_flagged
          ? `<span class="badge badge-danger mono">Overlap ${q.similarity_percent}%</span>`
          : `<span class="badge badge-ok mono">Unique (${q.similarity_percent}% max)</span>`;
        const opts =
          q.options && q.options.length
            ? `<div class="q-options">${q.options.map((o, i) => `<div><strong>${"ABCD"[i] || i + 1})</strong> ${esc(o)}</div>`).join("")}</div>`
            : "";

        const solBlock = state.showReviewKeys
          ? `<div class="solution-drawer"><strong>Answer Key:</strong> ${esc(q.answer)}\n\n${esc(q.solution)}${q.shortcut ? `<div class="solution-shortcut">Shortcut: ${esc(q.shortcut)}</div>` : ""}</div>`
          : `<details><summary style="cursor:pointer;font-size:0.82rem;font-weight:600;color:var(--accent);">Reveal Answer Key &amp; Solution (Faculty Check)</summary><div class="solution-drawer"><strong>Answer Key:</strong> ${esc(q.answer)}\n\n${esc(q.solution)}${q.shortcut ? `<div class="solution-shortcut">Shortcut: ${esc(q.shortcut)}</div>` : ""}</div></details>`;

        return `
      <article class="review-card ${rs}">
        <div class="q-card-head">
          <div class="q-tags">
            <strong class="mono">Q${idx + 1}</strong>
            <span class="q-code">${esc(q.code || "GEN")}</span>
            <span class="badge badge-neutral">${esc(q.unit)}</span>
            <span class="badge badge-neutral">${esc(q.difficulty)}</span>
            <span class="badge badge-neutral mono">${fmtNum(q.marks)} M</span>
            ${simBadge}
          </div>
          <span class="badge ${rs === "approved" ? "badge-ok" : rs === "flagged" ? "badge-danger" : "badge-warn"}">${rs.toUpperCase()}</span>
        </div>

        <div class="q-prompt">${esc(q.question_text)}</div>
        ${opts}

        ${solBlock}

        ${q.flag_reason ? `<div class="inline-alert error mt-md"><strong>Flagged Reason:</strong> ${esc(q.flag_reason)}</div>` : ""}
        ${q.reviewer_note && !q.flag_reason ? `<div class="field-hint mt-md">Reviewer note: ${esc(q.reviewer_note)}</div>` : ""}

        <div class="q-card-foot">
          <button type="button" class="btn btn-ghost btn-sm" data-ask-bot="Explain Q${idx + 1} step by step and check whether the answer key looks correct">Ask Query Bot to Verify</button>
          <div class="review-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-ext-autocorrect="${esc(q.id)}">Auto-correct</button>
            <button type="button" class="btn btn-secondary btn-sm" data-toggle-edit="${esc(q.id)}">${isEditing ? "Cancel Edit" : "Edit"}</button>
            <button type="button" class="btn btn-secondary btn-sm" data-regen="${esc(q.id)}">Regenerate Swap</button>
            <button type="button" class="btn btn-danger-outline btn-sm" data-flag="${esc(q.id)}">Flag Issue</button>
            <button type="button" class="btn btn-success btn-sm" data-approve="${esc(q.id)}">${rs === "approved" ? "Approved ✓" : "Approve"}</button>
          </div>
        </div>
        <div id="ext-ac-box-${esc(q.id)}"></div>

        ${
          isEditing
            ? `
          <form class="inline-edit-panel" data-save-edit="${esc(q.id)}">
            <div class="field">
              <label>Question Wording</label>
              <textarea name="question_text" class="input-control" rows="2">${esc(q.question_text)}</textarea>
            </div>
            <div class="form-row-2">
              <div class="field">
                <label>Answer Key</label>
                <input name="answer" class="input-control" value="${esc(q.answer)}">
              </div>
              <div class="field">
                <label>Marks</label>
                <input name="marks" type="number" step="0.5" class="input-control mono" value="${q.marks}">
              </div>
            </div>
            <div class="field">
              <label>Step-by-Step Solution</label>
              <textarea name="solution" class="input-control" rows="3">${esc(q.solution)}</textarea>
            </div>
            <div class="modal-actions">
              <button type="submit" class="btn btn-primary btn-sm">Save &amp; Re-Check Similarity</button>
            </div>
          </form>`
            : ""
        }
      </article>`;
      })
      .join("");

    listEl.querySelectorAll("[data-approve]").forEach((b) =>
      b.addEventListener("click", async () => {
        const updated = await api(`/api/papers/${paper.id}/questions/${b.dataset.approve}`, {
          method: "PATCH",
          body: JSON.stringify({ review_status: "approved", flag_reason: "", reviewer_note: `Verified by ${state.currentUser.name}` }),
        });
        replacePaper(updated);
        renderReviewPanel();
        toast("Question approved.", "ok");
      })
    );

    listEl.querySelectorAll("[data-flag]").forEach((b) =>
      b.addEventListener("click", async () => {
        const reason = prompt("Reason for flagging (e.g. Wrong Answer Key, Ambiguous Wording, Out of Syllabus):", "Needs answer key verification");
        if (reason === null) return;
        const updated = await api(`/api/papers/${paper.id}/questions/${b.dataset.flag}`, {
          method: "PATCH",
          body: JSON.stringify({ review_status: "flagged", flag_reason: reason.trim() || "Flagged by reviewer" }),
        });
        replacePaper(updated);
        renderReviewPanel();
        toast("Question flagged — paper locked until resolved.", "warn");
      })
    );

    listEl.querySelectorAll("[data-regen]").forEach((b) =>
      b.addEventListener("click", async () => {
        b.disabled = true;
        b.textContent = "Swapping…";
        try {
          const updated = await api(`/api/papers/${paper.id}/questions/${b.dataset.regen}/regenerate`, { method: "POST" });
          replacePaper(updated);
          renderReviewPanel();
          toast("Replaced with a fresh non-duplicate question (queued for review).", "ok");
        } catch (err) {
          toast(err.message, "error");
        }
      })
    );

    listEl.querySelectorAll("[data-toggle-edit]").forEach((b) =>
      b.addEventListener("click", () => {
        state.editingQuestionId = state.editingQuestionId === b.dataset.toggleEdit ? null : b.dataset.toggleEdit;
        renderReviewPanel();
      })
    );

    listEl.querySelectorAll("[data-save-edit]").forEach((form) =>
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const fd = new FormData(form);
        const updated = await api(`/api/papers/${paper.id}/questions/${form.dataset.saveEdit}`, {
          method: "PATCH",
          body: JSON.stringify({
            question_text: fd.get("question_text"),
            answer: fd.get("answer"),
            marks: Number(fd.get("marks")),
            solution: fd.get("solution"),
            review_status: "pending",
            reviewer_note: `Edited by ${state.currentUser.name} — re-approve to finalize.`,
          }),
        });
        state.editingQuestionId = null;
        replacePaper(updated);
        renderReviewPanel();
        toast("Saved edits and re-ran similarity & balance checks.", "ok");
      })
    );

    listEl.querySelectorAll("[data-ask-bot]").forEach((b) =>
      b.addEventListener("click", () => {
        openBotDrawer();
        sendChatMessage(b.dataset.askBot);
      })
    );
    if (window.PCExt && window.PCExt.enhanceReviewBar) {
      window.PCExt.enhanceReviewBar();
    }
  }

  /* ---------------- Tab 5: Templates & Export Studio ---------------- */

  function renderExportPanel() {
    const paper = getActivePaper();
    const tplList = document.getElementById("template-list");
    tplList.innerHTML = state.templates
      .map(
        (t) => `
      <button type="button" class="tpl-option ${t.id === state.activeTemplateId ? "active" : ""}" data-select-tpl="${esc(t.id)}">
        <strong>${esc(t.name)}</strong>
        <span>${esc(t.institution)}</span>
      </button>`
      )
      .join("");

    tplList.querySelectorAll("[data-select-tpl]").forEach((b) =>
      b.addEventListener("click", async () => {
        state.activeTemplateId = b.dataset.selectTpl;
        if (paper) {
          const updated = await api(`/api/papers/${paper.id}/template`, {
            method: "PATCH",
            body: JSON.stringify({ template_id: state.activeTemplateId }),
          });
          replacePaper(updated);
        }
        renderExportPanel();
      })
    );

    const tpl = state.templates.find((t) => t.id === state.activeTemplateId) || state.templates[0];
    if (tpl) {
      document.getElementById("tpl-id").value = tpl.id;
      document.getElementById("tpl-name").value = tpl.name;
      document.getElementById("tpl-institution").value = tpl.institution;
      document.getElementById("tpl-department").value = tpl.department || "";
      document.getElementById("tpl-instructions").value = (tpl.instructions || []).join("\n");
      document.getElementById("tpl-footer").value = tpl.footer_text || "";
      document.getElementById("tpl-show-marks").checked = !!tpl.show_marks_column;
      document.getElementById("tpl-show-unit").checked = !!tpl.show_unit_tags;
      document.getElementById("tpl-show-diff").checked = !!tpl.show_difficulty_tags;
      document.getElementById("tpl-show-neg").checked = !!tpl.show_negative_marking;
    }

    renderA4Preview(paper, tpl);
  }

  function wordLimitHint(q) {
    if (q.question_type === "MCQ") return "";
    const m = Number(q.marks || 0);
    if (m >= 15) return "Indicative length: 250–400 words";
    if (m >= 8) return "Indicative length: 150–250 words";
    return "Indicative length: 60–120 words";
  }

  function rubricRows(marks) {
    const m = Number(marks || 0);
    const m1 = Math.round(m * 0.3 * 10) / 10;
    const m2 = Math.round(m * 0.4 * 10) / 10;
    const m3 = Math.round((m - m1 - m2) * 10) / 10;
    return [
      ["Concept & Definition", `${fmtNum(m1)} M`, "Accurate statement of core rule, term, or context."],
      ["Analysis / Key Steps", `${fmtNum(m2)} M`, "Logical derivation, technical points, or steps."],
      ["Example & Clarity", `${fmtNum(m3)} M`, "Concrete illustration, structure, and concise conclusion."],
    ];
  }

  function organizePaperStructure(paper) {
    const questions = paper.questions || [];
    const unitMap = new Map();
    const buckets = { A: [], B: [], C: [] };

    questions.forEach((q) => {
      const unit = (q.unit || "General").trim() || "General";
      const marks = Number(q.marks || 0);
      if (!unitMap.has(unit)) unitMap.set(unit, { unit, count: 0, marks: 0 });
      const row = unitMap.get(unit);
      row.count += 1;
      row.marks += marks;

      if (q.question_type === "MCQ") buckets.A.push(q);
      else if (q.question_type === "Descriptive" || marks >= 8) buckets.C.push(q);
      else buckets.B.push(q);
    });

    const meta = {
      A: ["PART A — OBJECTIVE / MULTIPLE CHOICE QUESTIONS", "Choose the single most appropriate option for each question."],
      B: ["PART B — SHORT ANSWER QUESTIONS", "Answer concisely with clear steps, formulas, or key points."],
      C: ["PART C — LONG ANSWER & DESCRIPTIVE QUESTIONS", "Structure responses with introduction, core analysis, and conclusion."],
    };

    const parts = [];
    let seq = 1;
    ["A", "B", "C"].forEach((code) => {
      const raw = buckets[code];
      if (!raw.length) return;
      const uGroups = new Map();
      raw.forEach((q) => {
        const u = (q.unit || "General").trim() || "General";
        if (!uGroups.has(u)) uGroups.set(u, []);
        uGroups.get(u).push({ q, n: seq++ });
      });
      const units = Array.from(uGroups.entries()).map(([uName, items], idx) => ({
        code: `${code}.${idx + 1}`,
        unit: uName,
        question_count: items.length,
        marks: items.reduce((s, x) => s + Number(x.q.marks || 0), 0),
        items,
      }));
      parts.push({
        code,
        title: meta[code][0],
        guide: meta[code][1],
        question_count: raw.length,
        marks: raw.reduce((s, q) => s + Number(q.marks || 0), 0),
        units,
      });
    });

    const totalMarks = Array.from(unitMap.values()).reduce((s, r) => s + r.marks, 0);
    const unitRows = Array.from(unitMap.values()).map((r) => ({
      ...r,
      percent: totalMarks > 0 ? Math.round((r.marks / totalMarks) * 1000) / 10 : 0,
    }));

    return { parts, unitRows, totalQuestions: questions.length, totalMarks };
  }

  function renderA4Preview(paper, tpl) {
    const sheet = document.getElementById("a4-preview-sheet");
    if (!paper || !tpl) {
      sheet.innerHTML = `<div style="text-align:center;color:#6B7280;padding:48px 0">Generate a question paper to preview it here.</div>`;
      return;
    }
    const org = organizePaperStructure(paper);
    const showPaper = state.exportMode === "paper" || state.exportMode === "combined";
    const showSols = state.exportMode === "solutions" || state.exportMode === "combined";
    const statusBadge = paper.status === "final" ? "FINALIZED PAPER" : "DRAFT — REVIEW COPY";
    const negText = tpl.show_negative_marking && Number(paper.negative_marking) > 0 ? `-${fmtNum(paper.negative_marking)} / wrong` : "None";

    const metaTableHtml = `
      <table class="sheet-meta-table">
        <thead>
          <tr>
            <th>Paper Code</th>
            <th>Duration</th>
            <th>Max Marks</th>
            <th>Negative Marking</th>
            <th>Sections / Status</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><strong>${esc(paper.paper_code)}</strong></td>
            <td>${paper.duration_minutes} Min</td>
            <td>${fmtNum(paper.total_marks)}</td>
            <td>${esc(negText)}</td>
            <td>${org.parts.length} Part${org.parts.length === 1 ? "" : "s"} · ${org.totalQuestions} Qs · ${esc(statusBadge)}</td>
          </tr>
        </tbody>
      </table>`;

    const allocTableHtml = `
      <div class="sheet-section-title-sub">Section &amp; Unit Allocation Summary</div>
      <table class="sheet-alloc-table">
        <thead>
          <tr>
            <th>Unit / Section</th>
            <th style="text-align:right">Questions</th>
            <th style="text-align:right">Marks</th>
            <th style="text-align:right">Weightage %</th>
          </tr>
        </thead>
        <tbody>
          ${org.unitRows
            .map(
              (r) => `
            <tr>
              <td>${esc(r.unit)}</td>
              <td style="text-align:right">${r.count}</td>
              <td style="text-align:right">${fmtNum(r.marks)}</td>
              <td style="text-align:right">${r.percent.toFixed(1)}%</td>
            </tr>`
            )
            .join("")}
        </tbody>
        <tfoot>
          <tr>
            <td>Total Blueprint</td>
            <td style="text-align:right">${org.totalQuestions}</td>
            <td style="text-align:right">${fmtNum(org.totalMarks)}</td>
            <td style="text-align:right">100.0%</td>
          </tr>
        </tfoot>
      </table>`;

    const partsHtml = org.parts
      .map(
        (part) => `
        <div class="sheet-part-banner">
          <span>${esc(part.title)}</span>
          <span>${part.question_count} Qs · ${fmtNum(part.marks)} Marks</span>
        </div>
        <div class="sheet-part-guide">${esc(part.guide)}</div>
        ${part.units
          .map(
            (u) => `
          <div class="sheet-unit-heading">
            <span>Section ${esc(u.code)} · ${esc(u.unit)}</span>
            <span>${u.question_count} Q${u.question_count === 1 ? "" : "s"} · ${fmtNum(u.marks)} M</span>
          </div>
          ${u.items
            .map(({ q, n }) => {
              const tags = [];
              if (tpl.show_unit_tags) tags.push(q.question_type || "MCQ");
              if (tpl.show_difficulty_tags) tags.push(q.difficulty);
              const hint = wordLimitHint(q);
              return `
            <div class="sheet-q">
              <div class="sheet-q-row">
                <div>
                  <strong>Q${n}.</strong> ${esc(q.question_text)}
                  ${hint ? `<div class="sheet-word-hint">${esc(hint)}</div>` : ""}
                  ${tags.length ? `<div class="sheet-q-tags">${esc(tags.join(" · "))}</div>` : ""}
                </div>
                ${tpl.show_marks_column ? `<div class="sheet-q-marks">[${fmtNum(q.marks)} M]</div>` : ""}
              </div>
              ${
                q.options && q.options.length
                  ? `<div class="sheet-opts">${q.options.map((o, i) => `<div>(${"ABCD"[i] || i + 1}) ${esc(o)}</div>`).join("")}</div>`
                  : ""
              }
            </div>`;
            })
            .join("")}`
          )
          .join("")}`
      )
      .join("");

    // Quick Answer Key Grid (6 columns)
    const flatItems = [];
    org.parts.forEach((p) => p.units.forEach((u) => u.items.forEach((x) => flatItems.push(x))));
    const keyRows = [];
    for (let i = 0; i < flatItems.length; i += 6) {
      const slice = flatItems.slice(i, i + 6);
      const cells = slice.map(({ q, n }) => {
        const rawAns = String(q.answer || "").trim();
        const optMatch = rawAns.match(/^([A-D])\s*[\)\.\:]/i) || rawAns.match(/^([A-D])$/i);
        const shortAns = q.question_type === "MCQ" ? (optMatch ? optMatch[1].toUpperCase() : rawAns.slice(0, 10)) : "Rubric";
        return `<td><strong>Q${n}:</strong> ${esc(shortAns)}</td>`;
      });
      while (cells.length < 6) cells.push("<td></td>");
      keyRows.push(`<tr>${cells.join("")}</tr>`);
    }

    const nonMcqItems = flatItems.filter(({ q }) => q.question_type !== "MCQ");
    const rubricHtml = nonMcqItems.length
      ? `
      <div class="sheet-section-title-sub" style="margin-top:16px">Marking Rubric (Short &amp; Descriptive Questions)</div>
      <table class="sheet-rubric-table">
        <thead>
          <tr>
            <th>Question &amp; Max Marks</th>
            <th>Criterion</th>
            <th>Marks</th>
            <th>Evaluation Guidance</th>
          </tr>
        </thead>
        <tbody>
          ${nonMcqItems
            .map(({ q, n }) =>
              rubricRows(q.marks)
                .map(
                  ([crit, mLabel, desc], idx) => `
              <tr>
                <td>${idx === 0 ? `<strong>Q${n}</strong> (${fmtNum(q.marks)} M)` : ""}</td>
                <td>${esc(crit)}</td>
                <td>${esc(mLabel)}</td>
                <td>${esc(desc)}</td>
              </tr>`
                )
                .join("")
            )
            .join("")}
        </tbody>
      </table>`
      : "";

    const solHtml = showSols
      ? `
      <div class="${showPaper ? "sheet-sol-divider" : ""}">
        <div style="text-align:center;margin-bottom:12px">
          <div class="sheet-institution" style="font-size:1.05rem">Answer Key &amp; Step-by-Step Solutions</div>
          <div class="sheet-dept">${esc(paper.title)} (${esc(paper.paper_code)})</div>
        </div>
        <div class="sheet-section-title-sub">Quick Answer Key</div>
        <table class="sheet-key-table"><tbody>${keyRows.join("")}</tbody></table>
        ${org.parts
          .map(
            (part) => `
          <div class="sheet-part-banner">
            <span>${esc(part.title)} — SOLUTIONS</span>
            <span>${part.question_count} Qs</span>
          </div>
          ${part.units
            .map(
              (u) => `
            <div class="sheet-unit-heading"><span>Section ${esc(u.code)} · ${esc(u.unit)}</span><span>${fmtNum(u.marks)} M</span></div>
            ${u.items
              .map(
                ({ q, n }) => `
              <div class="sheet-sol-item">
                <div><strong>Q${n}.</strong> <span class="sheet-sol-answer">Ans: ${esc(q.answer)}</span> <span class="sheet-q-tags">(${esc(q.difficulty)} · ${fmtNum(q.marks)} M)</span></div>
                <div style="white-space:pre-line;margin-top:3px">${esc(q.solution)}</div>
                ${q.shortcut ? `<div style="font-style:italic;color:#4B5563;margin-top:3px">Shortcut / Tip: ${esc(q.shortcut)}</div>` : ""}
              </div>`
              )
              .join("")}`
            )
            .join("")}`
          )
          .join("")}
        ${rubricHtml}
      </div>`
      : "";

    sheet.innerHTML = `
      <div class="sheet-header">
        <div class="sheet-institution">${esc(tpl.institution)}</div>
        ${tpl.department ? `<div class="sheet-dept">${esc(tpl.department)}</div>` : ""}
        <div class="sheet-title">${esc(paper.title)}</div>
      </div>
      ${metaTableHtml}
      ${
        showPaper
          ? `
        ${allocTableHtml}
        ${
          (tpl.instructions || []).length
            ? `<div class="sheet-instructions"><strong>General Instructions</strong><ol>${tpl.instructions.map((l) => `<li>${esc(l)}</li>`).join("")}</ol></div>`
            : ""
        }
        ${partsHtml}`
          : ""
      }
      ${solHtml}
      <div class="sheet-footer">${esc(tpl.footer_text || "PaperCraft Studio")}</div>`;
  }

  function triggerDownload(fmt) {
    const paper = getActivePaper();
    if (!paper) return toast("Generate a paper first.", "warn");
    const url = `/api/papers/${paper.id}/export/${fmt}?mode=${encodeURIComponent(state.exportMode)}&template_id=${encodeURIComponent(state.activeTemplateId)}`;
    const a = document.createElement("a");
    a.href = url;
    a.download = `${paper.paper_code}-${state.exportMode}.${fmt}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast(`Downloading ${fmt.toUpperCase()} (${state.exportMode})…`, "ok");
  }

  /* ---------------- Query Bot Drawer ---------------- */

  function openBotDrawer() {
    document.getElementById("bot-drawer").classList.add("open");
    document.getElementById("bot-input").focus();
  }

  function closeBotDrawer() {
    document.getElementById("bot-drawer").classList.remove("open");
  }

  async function loadChatHistory() {
    const msgs = await api(`/api/chat/history?session_id=${encodeURIComponent(state.chatSessionId)}`);
    const box = document.getElementById("bot-messages");
    if (!msgs.length) {
      box.innerHTML = `<div class="chat-msg assistant">${renderRichText("Hi! I'm the **PaperCraft Query Bot**. Ask me about any question in your active paper (e.g. *\"Explain Q1 step by step\"*), compare exams from the Indian Government Exams Guide, or audit paper balance.")}</div>`;
      return;
    }
    box.innerHTML = msgs.map(formatChatBubble).join("");
    box.scrollTop = box.scrollHeight;
  }

  function formatChatBubble(m) {
    const srcHtml =
      m.role === "assistant" && m.sources && m.sources.length
        ? `<div class="chat-sources">${m.sources.map((s) => `<span class="chat-source-tag">${esc(s)}</span>`).join("")}</div>`
        : "";
    return `<div class="chat-msg ${m.role === "user" ? "user" : "assistant"}">${m.role === "user" ? esc(m.content) : renderRichText(m.content)}${srcHtml}</div>`;
  }

  async function sendChatMessage(text) {
    const clean = (text || "").trim();
    if (!clean) return;
    const box = document.getElementById("bot-messages");
    box.insertAdjacentHTML("beforeend", formatChatBubble({ role: "user", content: clean }));
    box.scrollTop = box.scrollHeight;
    document.getElementById("bot-input").value = "";
    const sendBtn = document.getElementById("bot-send-btn");
    sendBtn.disabled = true;

    try {
      const res = await api("/api/chat", {
        method: "POST",
        body: JSON.stringify({
          session_id: state.chatSessionId,
          message: clean,
          paper_id: getActivePaper()?.id || null,
          provider: state.provider.active_provider,
        }),
      });
      box.insertAdjacentHTML("beforeend", formatChatBubble({ role: "assistant", content: res.reply, sources: res.sources }));
      box.scrollTop = box.scrollHeight;
    } catch (err) {
      toast(`Query Bot error: ${err.message}`, "error");
    } finally {
      sendBtn.disabled = false;
    }
  }

  /* ---------------- Auth & Settings Modals ---------------- */

  function renderDemoAccounts() {
    const wrap = document.getElementById("demo-account-btns");
    wrap.innerHTML = state.demoAccounts
      .map(
        (u) => `<button type="button" class="btn btn-secondary btn-sm" data-quick-login="${esc(u.email)}">${esc(u.name)} &middot; <span class="field-hint">${esc(u.role)}</span></button>`
      )
      .join("");
    wrap.querySelectorAll("[data-quick-login]").forEach((b) =>
      b.addEventListener("click", async () => {
        document.getElementById("auth-email").value = b.dataset.quickLogin;
        document.getElementById("auth-password").value = "demo1234";
        await performLogin(b.dataset.quickLogin, "demo1234");
      })
    );
  }

  async function performLogin(email, password) {
    const errEl = document.getElementById("auth-error");
    errEl.classList.add("hidden");
    try {
      const res = await api("/api/auth/login", { method: "POST", body: JSON.stringify({ email, password }) });
      state.authToken = res.token;
      state.currentUser = res.user;
      localStorage.setItem("pc_token", res.token);
      document.getElementById("current-user-label").textContent = res.user.name;
      document.getElementById("auth-modal").classList.add("hidden");
      toast(`Signed in as ${res.user.name} (${res.user.role}).`, "ok");
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    }
  }

  /* ---------------- Event Wiring ---------------- */

  function bindEvents() {
    document.querySelectorAll(".nav-tab").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
    document.getElementById("brand-link").addEventListener("click", (e) => { e.preventDefault(); switchTab("exams"); });
    document.getElementById("hero-build-btn").addEventListener("click", () => switchTab("builder"));
    document.getElementById("hero-take-btn").addEventListener("click", async () => {
      const p = getActivePaper();
      if (p) await startTakeExam(p.id);
      switchTab("take");
    });
    document.getElementById("hero-review-btn").addEventListener("click", () => switchTab("review"));

    document.querySelectorAll("[data-wf-tab]").forEach((b) =>
      b.addEventListener("click", () => switchTab(b.dataset.wfTab))
    );
    document.getElementById("btn-toggle-all-cats").addEventListener("click", (e) => {
      const boxes = document.querySelectorAll("#exam-grid details.exam-cat-accordion");
      const anyOpen = Array.from(boxes).some((d) => d.open);
      boxes.forEach((d) => { d.open = !anyOpen; });
      e.currentTarget.textContent = anyOpen ? "Expand All" : "Collapse All";
    });
    const bankGroupToggle = document.getElementById("bank-group-toggle");
    if (bankGroupToggle) bankGroupToggle.addEventListener("change", renderBankList);

    // Exam filters with gliding pill
    document.querySelectorAll("[data-tier]").forEach((pill) =>
      pill.addEventListener("click", () => {
        state.examFilterTier = pill.dataset.tier;
        document.querySelectorAll("[data-tier]").forEach((p) => p.classList.toggle("active", p === pill));
        if (window.PCMotion) window.PCMotion.updateAllGliders();
        renderExamGrid();
      })
    );
    document.getElementById("exam-search-input").addEventListener("input", (e) => {
      state.examSearch = e.target.value;
      renderExamGrid();
    });

    // Builder
    document.getElementById("bp-exam-select").addEventListener("change", (e) => applyExamPreset(e.target.value));
    document.getElementById("bp-total-marks").addEventListener("input", () => { renderBlueprintUnits(); validateBlueprintLive(); });
    ["diff-easy", "diff-medium", "diff-hard"].forEach((id) => document.getElementById(id).addEventListener("input", validateBlueprintLive));
    document.getElementById("bp-sim-threshold").addEventListener("input", (e) => {
      document.getElementById("bp-sim-label").textContent = `${e.target.value}%`;
    });
    document.getElementById("btn-add-unit").addEventListener("click", () => {
      state.blueprintUnits.push({ name: "New Syllabus Unit", marks: 10, question_count: 2 });
      renderBlueprintUnits();
      validateBlueprintLive();
    });
    document.getElementById("btn-auto-balance").addEventListener("click", handleAutoBalance);
    document.getElementById("btn-generate-paper").addEventListener("click", handleGeneratePaper);

    // Bank
    ["bank-unit-filter", "bank-diff-filter", "bank-status-filter"].forEach((id) =>
      document.getElementById(id).addEventListener("change", renderBankList)
    );
    document.getElementById("bank-search-input").addEventListener("input", renderBankList);
    document.getElementById("btn-run-sim-check").addEventListener("click", (e) => {
      if (window.PCMotion) {
        window.PCMotion.runButtonProgress(e.currentTarget, runSimilarityCheck, { busy: "Scanning…", done: "Checked ✓", holdMs: 360 }).catch(() => {});
      } else {
        runSimilarityCheck();
      }
    });
    document.getElementById("btn-open-add-q").addEventListener("click", (e) => {
      document.getElementById("add-q-error").classList.add("hidden");
      const m = document.getElementById("add-q-modal");
      if (window.PCMotion) window.PCMotion.openOriginAware(m, e.currentTarget);
      else m.classList.remove("hidden");
    });
    document.getElementById("new-q-type").addEventListener("change", (e) => {
      document.getElementById("new-q-options-wrap").classList.toggle("hidden", e.target.value !== "MCQ");
    });
    document.getElementById("add-q-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errBox = document.getElementById("add-q-error");
      errBox.classList.add("hidden");
      const qType = document.getElementById("new-q-type").value;
      const options = qType === "MCQ" ? document.getElementById("new-q-options").value.split("\n").map((s) => s.trim()).filter(Boolean) : [];
      try {
        const res = await api("/api/questions", {
          method: "POST",
          body: JSON.stringify({
            unit: document.getElementById("new-q-unit").value.trim(),
            exam_family: document.getElementById("new-q-exam").value.trim(),
            question_type: qType,
            difficulty: document.getElementById("new-q-diff").value,
            marks: Number(document.getElementById("new-q-marks").value) || 2,
            question_text: document.getElementById("new-q-text").value.trim(),
            options,
            answer: document.getElementById("new-q-answer").value.trim(),
            solution: document.getElementById("new-q-solution").value.trim(),
            shortcut: document.getElementById("new-q-shortcut").value.trim(),
          }),
        });
        state.questions.unshift(res.question);
        populateBankFilters();
        renderBankList();
        await refreshOverviewCounts();
        document.getElementById("add-q-form").reset();
        document.getElementById("add-q-modal").classList.add("hidden");
        toast(`Saved ${res.question.code} (passed similarity guard: ${res.similarity.max_percent}% max overlap).`, "ok");
      } catch (err) {
        errBox.textContent = err.message;
        errBox.classList.remove("hidden");
      }
    });

    // Take Exam CBT
    document.getElementById("take-paper-select").addEventListener("change", (e) => {
      if (e.target.value) startTakeExam(e.target.value);
    });
    document.getElementById("btn-toggle-timer").addEventListener("click", (e) => {
      if (!state.takePaper) return;
      state.takeTimerRunning = !state.takeTimerRunning;
      e.target.textContent = state.takeTimerRunning ? "Pause" : "Resume";
    });
    document.getElementById("btn-submit-exam").addEventListener("click", () => submitTakeExam(false));
    const asideSubmitBtn = document.getElementById("btn-submit-exam-aside");
    if (window.PCMotion && asideSubmitBtn) {
      window.PCMotion.attachHoldToConfirm(asideSubmitBtn, () => submitTakeExam(true), {
        duration: 850,
        title: "Hold 0.85s to submit and unlock answer key",
      });
    } else if (asideSubmitBtn) {
      asideSubmitBtn.addEventListener("click", () => submitTakeExam(false));
    }

    // Keyboard shortcuts inside Take Exam (A-D select option, arrows navigate)
    document.addEventListener("keydown", (e) => {
      if (state.activeTab !== "take" || !state.takePaper) return;
      const tag = (e.target?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return;
      const q = state.takePaper.questions[state.takeIdx];
      if (!q) return;
      const k = e.key.toUpperCase();
      if (q.question_type === "MCQ" && ["A", "B", "C", "D"].includes(k)) {
        const idx = "ABCD".indexOf(k);
        if (q.options && idx < q.options.length) {
          if (state.takeAnswers[q.id] === k) delete state.takeAnswers[q.id];
          else state.takeAnswers[q.id] = k;
          renderTakeExam();
        }
      } else if (e.key === "ArrowRight" && state.takeIdx < state.takePaper.questions.length - 1) {
        state.takeIdx += 1;
        renderTakeExam();
      } else if (e.key === "ArrowLeft" && state.takeIdx > 0) {
        state.takeIdx -= 1;
        renderTakeExam();
      }
    });

    // Performance Evaluation
    document.getElementById("perf-attempt-select").addEventListener("change", (e) => {
      state.activeAttemptId = e.target.value;
      state.evalFilter = "all";
      renderPerformancePage();
    });
    document.getElementById("btn-retake-full").addEventListener("click", async () => {
      const att = state.attempts.find((a) => a.id === state.activeAttemptId);
      if (!att) return;
      await startTakeExam(att.paper_id);
      switchTab("take");
    });
    document.getElementById("btn-retry-wrong").addEventListener("click", async () => {
      const att = state.attempts.find((a) => a.id === state.activeAttemptId);
      if (!att) return;
      const wrongIds = (att.evaluation?.items || [])
        .filter((it) => it.status === "wrong" || it.status === "skipped")
        .map((it) => it.pq_id);
      if (!wrongIds.length) return toast("No wrong or skipped questions in this attempt!", "ok");
      await startTakeExam(att.paper_id, wrongIds);
      switchTab("take");
    });

    // Review
    document.getElementById("review-paper-select").addEventListener("change", (e) => {
      state.activePaperId = e.target.value;
      const p = getActivePaper();
      if (p) state.activeTemplateId = p.template_id;
      populatePaperSelects();
      renderReviewPanel();
    });
    document.getElementById("btn-toggle-review-keys").addEventListener("click", () => {
      state.showReviewKeys = !state.showReviewKeys;
      renderReviewPanel();
    });
    document.getElementById("btn-review-take-exam").addEventListener("click", async () => {
      const p = getActivePaper();
      if (p) await startTakeExam(p.id);
      switchTab("take");
    });
    document.getElementById("btn-approve-all").addEventListener("click", async () => {
      const paper = getActivePaper();
      if (!paper) return;
      const updated = await api(`/api/papers/${paper.id}/approve-all`, { method: "POST" });
      replacePaper(updated);
      renderReviewPanel();
      toast("All remaining questions approved.", "ok");
    });
    const runFinalizePaper = async () => {
      const paper = getActivePaper();
      if (!paper) return;
      try {
        const res = await api(`/api/papers/${paper.id}/finalize`, {
          method: "POST",
          body: JSON.stringify({ reviewer_name: state.currentUser.name, mark_questions_used: true }),
        });
        replacePaper(res.paper);
        const bank = await api("/api/questions");
        state.questions = bank.questions;
        renderBankList();
        renderReviewPanel();
        renderExportPanel();
        toast(`Finalized! ${res.marked_used_count} bank question(s) marked Used to prevent repeats.`, "ok");
      } catch (err) {
        toast(err.message, "error");
      }
    };
    const finBtn = document.getElementById("btn-finalize-paper");
    if (window.PCMotion && finBtn) {
      window.PCMotion.attachHoldToConfirm(finBtn, runFinalizePaper, {
        duration: 850,
        title: "Hold 0.85s to lock Official Final paper & mark questions used",
      });
    } else if (finBtn) {
      finBtn.addEventListener("click", runFinalizePaper);
    }

    // Export & Templates
    document.getElementById("export-paper-select").addEventListener("change", (e) => {
      state.activePaperId = e.target.value;
      const p = getActivePaper();
      if (p) state.activeTemplateId = p.template_id;
      populatePaperSelects();
      renderExportPanel();
    });
    document.querySelectorAll('input[name="export-mode"]').forEach((r) =>
      r.addEventListener("change", (e) => {
        state.exportMode = e.target.value;
        renderExportPanel();
      })
    );
    document.getElementById("btn-download-pdf").addEventListener("click", (e) => {
      if (window.PCMotion) {
        window.PCMotion.runButtonProgress(e.currentTarget, async () => {
          triggerDownload("pdf");
          await new Promise((r) => setTimeout(r, 260));
        }, { busy: "Preparing PDF…", done: "Downloaded ✓", holdMs: 420 }).catch(() => {});
      } else {
        triggerDownload("pdf");
      }
    });
    document.getElementById("btn-download-docx").addEventListener("click", (e) => {
      if (window.PCMotion) {
        window.PCMotion.runButtonProgress(e.currentTarget, async () => {
          triggerDownload("docx");
          await new Promise((r) => setTimeout(r, 260));
        }, { busy: "Building DOCX…", done: "Downloaded ✓", holdMs: 420 }).catch(() => {});
      } else {
        triggerDownload("docx");
      }
    });
    document.getElementById("btn-print-paper").addEventListener("click", () => window.print());
    document.getElementById("btn-new-template").addEventListener("click", () => {
      document.getElementById("tpl-id").value = "";
      document.getElementById("tpl-name").value = `${document.getElementById("tpl-name").value} (Copy)`;
      toast("Editing a new custom copy — click Save Template.", "info");
    });
    document.getElementById("template-editor-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const saveBtn = e.currentTarget.querySelector('button[type="submit"]');
      const doSave = async () =>
        api("/api/templates", {
          method: "POST",
          body: JSON.stringify({
            id: document.getElementById("tpl-id").value || null,
            name: document.getElementById("tpl-name").value.trim(),
            institution: document.getElementById("tpl-institution").value.trim(),
            department: document.getElementById("tpl-department").value.trim(),
            instructions: document.getElementById("tpl-instructions").value,
            footer_text: document.getElementById("tpl-footer").value.trim(),
            show_marks_column: document.getElementById("tpl-show-marks").checked,
            show_unit_tags: document.getElementById("tpl-show-unit").checked,
            show_difficulty_tags: document.getElementById("tpl-show-diff").checked,
            show_negative_marking: document.getElementById("tpl-show-neg").checked,
          }),
        });
      const saved = window.PCMotion
        ? await window.PCMotion.runButtonProgress(saveBtn, doSave, { busy: "Saving…", done: "Saved ✓", holdMs: 420 })
        : await doSave();
      const idx = state.templates.findIndex((t) => t.id === saved.id);
      if (idx !== -1) state.templates[idx] = saved;
      else state.templates.push(saved);
      state.activeTemplateId = saved.id;
      populateBuilderControls();
      renderExportPanel();
      await refreshOverviewCounts();
      toast(`Template "${saved.name}" saved.`, "ok");
    });

    // Query Bot Drawer
    document.getElementById("toggle-bot-btn").addEventListener("click", () => {
      document.getElementById("bot-drawer").classList.toggle("open");
    });
    document.getElementById("btn-close-bot").addEventListener("click", closeBotDrawer);
    const clearChatAction = async () => {
      await api(`/api/chat/history?session_id=${encodeURIComponent(state.chatSessionId)}`, { method: "DELETE" });
      await loadChatHistory();
      toast("Query Bot history cleared.", "info");
    };
    const clearChatBtn = document.getElementById("btn-clear-chat");
    if (window.PCMotion && clearChatBtn) {
      window.PCMotion.attachHoldToConfirm(clearChatBtn, clearChatAction, { duration: 750, title: "Hold 0.75s to clear chat history" });
    } else if (clearChatBtn) {
      clearChatBtn.addEventListener("click", clearChatAction);
    }
    document.querySelectorAll(".prompt-chip").forEach((chip) =>
      chip.addEventListener("click", () => sendChatMessage(chip.dataset.prompt))
    );
    document.getElementById("bot-form").addEventListener("submit", (e) => {
      e.preventDefault();
      sendChatMessage(document.getElementById("bot-input").value);
    });

    // Origin-Aware Account Quick Menu
    const menuBtn = document.getElementById("open-menu-btn");
    const menuEl = document.getElementById("origin-account-menu");
    const closeMenu = () => {
      if (!menuEl) return;
      menuEl.classList.add("hidden");
      if (menuBtn) menuBtn.setAttribute("aria-expanded", "false");
    };
    if (menuBtn && menuEl) {
      menuBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const isOpen = !menuEl.classList.contains("hidden");
        if (isOpen) {
          closeMenu();
        } else {
          syncMenuUser();
          menuBtn.setAttribute("aria-expanded", "true");
          if (window.PCMotion) window.PCMotion.openOriginAware(menuEl, menuBtn);
          else menuEl.classList.remove("hidden");
        }
      });
      document.addEventListener("click", (e) => {
        if (!menuEl.contains(e.target) && e.target !== menuBtn) closeMenu();
      });
      document.getElementById("menu-go-saved").addEventListener("click", () => {
        closeMenu();
        state.examFilterTier = "Saved";
        document.querySelectorAll("[data-tier]").forEach((p) => p.classList.toggle("active", p.dataset.tier === "Saved"));
        switchTab("exams");
        renderExamGrid();
      });
      document.getElementById("menu-go-perf").addEventListener("click", () => {
        closeMenu();
        switchTab("performance");
      });
      document.getElementById("menu-open-settings").addEventListener("click", (e) => {
        closeMenu();
        openSettingsModal(e.currentTarget, "llm");
      });
      document.getElementById("menu-open-gas")?.addEventListener("click", (e) => {
        closeMenu();
        openSettingsModal(e.currentTarget, "gas");
      });
      document.getElementById("menu-open-ga4")?.addEventListener("click", (e) => {
        closeMenu();
        openSettingsModal(e.currentTarget, "ga4");
      });
    }

    // Settings Modal (origin-aware, tabbed: LLM Provider + Google Apps Script + GA4)
    const openSettingsModal = (trigger, initialTab = "llm") => {
      document.getElementById("set-provider").value = state.provider.active_provider;
      document.getElementById("gemini-status-hint").textContent = state.provider.gemini_configured ? "Configured in server memory" : "Not configured";
      document.getElementById("openai-status-hint").textContent = state.provider.openai_configured ? "Configured in server memory" : "Not configured";
      const g = state.gas || {};
      document.getElementById("gas-webapp-url").value = g.webapp_url || "";
      document.getElementById("gas-default-email").value = g.default_email_recipient || "";
      document.getElementById("gas-auto-attempts").checked = !!g.auto_log_attempts;
      document.getElementById("gas-auto-email").checked = !!g.auto_email_reports;
      document.getElementById("gas-shared-token").value = "";
      updateGasUI();
      if (window.PCGA4) window.PCGA4.populateForm();
      switchSettingsTab(initialTab);
      const modal = document.getElementById("settings-modal");
      if (window.PCMotion) window.PCMotion.openOriginAware(modal, trigger);
      else modal.classList.remove("hidden");
    };
    document.querySelectorAll("[data-settings-tab]").forEach((btn) =>
      btn.addEventListener("click", () => switchSettingsTab(btn.dataset.settingsTab))
    );
    document.getElementById("open-settings-btn").addEventListener("click", (e) => openSettingsModal(e.currentTarget, "llm"));
    document.getElementById("btn-export-open-gas")?.addEventListener("click", (e) => openSettingsModal(e.currentTarget, "gas"));
    document.getElementById("settings-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const updated = await api("/api/settings/provider", {
        method: "POST",
        body: JSON.stringify({
          provider: document.getElementById("set-provider").value,
          gemini_api_key: document.getElementById("set-gemini-key").value,
          openai_api_key: document.getElementById("set-openai-key").value,
        }),
      });
      state.provider = updated;
      document.getElementById("set-gemini-key").value = "";
      document.getElementById("set-openai-key").value = "";
      updateProviderBadge();
      document.getElementById("settings-modal").classList.add("hidden");
      toast(`Active engine switched to ${updated.active_provider.toUpperCase()}.`, "ok");
    });

    // Save Google Apps Script Settings
    const saveGasFormValues = async () => {
      const updated = await api("/api/settings/apps-script", {
        method: "POST",
        body: JSON.stringify({
          webapp_url: document.getElementById("gas-webapp-url").value.trim(),
          shared_token: document.getElementById("gas-shared-token").value,
          default_email_recipient: document.getElementById("gas-default-email").value.trim(),
          auto_log_attempts: document.getElementById("gas-auto-attempts").checked,
          auto_email_reports: document.getElementById("gas-auto-email").checked,
        }),
      });
      state.gas = updated;
      document.getElementById("gas-shared-token").value = "";
      updateGasUI();
      return updated;
    };

    document.getElementById("gas-settings-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await saveGasFormValues();
        toast("Google Apps Script settings saved.", "ok");
      } catch (err) {
        toast(err.message, "error");
      }
    });

    document.getElementById("btn-gas-test")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      const orig = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Testing…";
      try {
        await saveGasFormValues();
        const res = await api("/api/integrations/apps-script/test", { method: "POST" });
        state.gas = res.status;
        updateGasUI();
        toast(`Connected to Google Apps Script${res.status.sheet_name ? ` (${res.status.sheet_name})` : ""}!`, "ok");
      } catch (err) {
        state.gas = await api("/api/settings/apps-script").catch(() => state.gas);
        updateGasUI();
        toast(err.message, "error");
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
      }
    });

    document.getElementById("btn-gas-copy-code")?.addEventListener("click", async () => {
      try {
        const data = await api("/api/integrations/apps-script/code");
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(data.code);
        } else {
          const ta = document.createElement("textarea");
          ta.value = data.code;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          ta.remove();
        }
        toast("Copied Code.gs to clipboard — paste it into Extensions → Apps Script.", "ok");
      } catch (err) {
        toast(`Could not copy Code.gs: ${err.message}`, "error");
      }
    });

    document.getElementById("btn-gas-download-code")?.addEventListener("click", () => {
      const a = document.createElement("a");
      a.href = "/api/integrations/apps-script/code?download=true";
      a.download = "Code.gs";
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast("Downloading Code.gs…", "ok");
    });

    document.getElementById("btn-gas-sync-attempts")?.addEventListener("click", async (e) => {
      if (!state.gas.configured) {
        openSettingsModal(e.currentTarget, "gas");
        return toast("Connect Google Apps Script first to sync attempts.", "warn");
      }
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = "Syncing…";
      try {
        const res = await api("/api/integrations/apps-script/attempts/sync-all", { method: "POST" });
        toast(`Synced ${res.synced} attempt(s) to Google Sheets.${res.failed ? ` (${res.failed} failed)` : ""}`, res.failed ? "warn" : "ok");
      } catch (err) {
        toast(err.message, "error");
      } finally {
        btn.disabled = false;
        btn.textContent = "Sync All to Sheet";
      }
    });

    document.getElementById("btn-gas-push-bank")?.addEventListener("click", async (e) => {
      if (!state.gas.configured) {
        openSettingsModal(e.currentTarget, "gas");
        return toast("Connect Google Apps Script first to push the Question Bank.", "warn");
      }
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = "Pushing…";
      try {
        const res = await api("/api/integrations/apps-script/bank/push", { method: "POST" });
        toast(`Pushed ${res.total_pushed} questions (${res.inserted} new, ${res.updated} updated).`, "ok");
      } catch (err) {
        toast(err.message, "error");
      } finally {
        btn.disabled = false;
        btn.textContent = "Push to Sheet";
      }
    });

    document.getElementById("btn-gas-pull-bank")?.addEventListener("click", async (e) => {
      if (!state.gas.configured) {
        openSettingsModal(e.currentTarget, "gas");
        return toast("Connect Google Apps Script first to pull questions.", "warn");
      }
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = "Pulling…";
      try {
        const res = await api("/api/integrations/apps-script/bank/pull", { method: "POST" });
        const bankData = await api("/api/questions");
        state.units = bankData.units || [];
        state.questions = bankData.questions || [];
        populateBankFilters();
        renderBankList();
        await refreshOverviewCounts();
        toast(`Imported ${res.created} new question(s) from Google Sheets (${res.skipped} existing/duplicate skipped).`, "ok");
      } catch (err) {
        toast(err.message, "error");
      } finally {
        btn.disabled = false;
        btn.textContent = "Pull from Sheet";
      }
    });

    document.getElementById("btn-gas-export-doc")?.addEventListener("click", async (e) => {
      const paper = getActivePaper();
      if (!paper) return toast("Generate a paper first.", "warn");
      if (!state.gas.configured) {
        openSettingsModal(e.currentTarget, "gas");
        return toast("Connect Google Apps Script first to export to Google Docs.", "warn");
      }
      const btn = e.currentTarget;
      const out = document.getElementById("gas-export-result");
      const recipient = (document.getElementById("gas-export-email")?.value || "").trim();
      btn.disabled = true;
      btn.textContent = "Creating Doc…";
      try {
        const res = await api(`/api/integrations/apps-script/papers/${paper.id}/export-doc`, {
          method: "POST",
          body: JSON.stringify({
            mode: state.exportMode,
            template_id: state.activeTemplateId,
            send_email: false,
            recipient_email: recipient,
          }),
        });
        if (out && res.doc_url) {
          out.innerHTML = `<a href="${esc(res.doc_url)}" target="_blank" rel="noopener" class="gas-result-link">Open Google Doc: ${esc(res.title || paper.paper_code)} &rarr;</a>`;
        }
        toast("Google Doc created and logged in the Papers tab!", "ok");
      } catch (err) {
        toast(err.message, "error");
      } finally {
        btn.disabled = false;
        btn.textContent = "Export to Google Doc";
      }
    });

    document.getElementById("btn-gas-email-paper")?.addEventListener("click", async (e) => {
      const paper = getActivePaper();
      if (!paper) return toast("Generate a paper first.", "warn");
      if (!state.gas.configured) {
        openSettingsModal(e.currentTarget, "gas");
        return toast("Connect Google Apps Script first to email via Gmail.", "warn");
      }
      const recipient = (document.getElementById("gas-export-email")?.value || state.gas.default_email_recipient || "").trim();
      if (!recipient) return toast("Enter a recipient email above.", "warn");
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = "Sending…";
      try {
        await api(`/api/integrations/apps-script/papers/${paper.id}/email`, {
          method: "POST",
          body: JSON.stringify({
            recipient_email: recipient,
            mode: state.exportMode,
          }),
        });
        toast(`Sent ${paper.paper_code} (${state.exportMode}) to ${recipient}.`, "ok");
      } catch (err) {
        toast(err.message, "error");
      } finally {
        btn.disabled = false;
        btn.textContent = "Email via Gmail";
      }
    });

    // Auth Modal (origin-aware)
    document.getElementById("open-auth-btn").addEventListener("click", (e) => {
      closeMenu();
      const modal = document.getElementById("auth-modal");
      if (window.PCMotion) window.PCMotion.openOriginAware(modal, menuBtn || e.currentTarget);
      else modal.classList.remove("hidden");
    });
    document.getElementById("auth-login-form").addEventListener("submit", (e) => {
      e.preventDefault();
      performLogin(document.getElementById("auth-email").value, document.getElementById("auth-password").value);
    });

    // Generic modal close
    document.querySelectorAll("[data-close]").forEach((btn) =>
      btn.addEventListener("click", () => document.getElementById(btn.dataset.close).classList.add("hidden"))
    );
    document.querySelectorAll(".modal-backdrop").forEach((bd) =>
      bd.addEventListener("click", (e) => { if (e.target === bd) bd.classList.add("hidden"); })
    );
  }

  window.PCApp = {
    state,
    api,
    toast,
    esc,
    fmtNum,
    switchTab,
    getActivePaper,
    replacePaper,
    populatePaperSelects,
    populateBankFilters,
    refreshOverviewCounts,
    renderExamGrid,
    renderBlueprintUnits,
    validateBlueprintLive,
    renderBankList,
    renderReviewPanel,
    renderExportPanel,
    startTakeExam,
    loadAttemptsAndRender,
  };

  if (window.PCMotion) window.PCMotion.init();
  bindEvents();
  loadAllData();
})();
