/* PaperCraft Studio — Google Analytics 4 (GA4) Integration
 * - Dynamically loads Google's gtag.js when a Measurement ID (G-XXXXXXXXXX) is enabled
 * - Configurable live from Workspace Settings -> Google Analytics 4 (or GA4_MEASUREMENT_ID env var)
 * - Tracks page/tab views and non-PII assessment events (zero student names/emails/passwords sent)
 */
(() => {
  "use strict";

  const MID_RE = /^G-[A-Z0-9]{4,16}$/;
  let currentCfg = {
    measurement_id: "",
    enabled: false,
    debug_mode: false,
    configured: false,
    api_secret_configured: false,
    last_status: "not_configured",
    last_error: "",
  };
  let loadedId = "";

  function api(path, opts = {}) {
    if (window.PCApp?.api) return window.PCApp.api(path, opts);
    const tok = sessionStorage.getItem("pc_portal_token") || "";
    const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
    if (tok) headers.Authorization = `Bearer ${tok}`;
    return fetch(path, { ...opts, headers }).then(async (r) => {
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.detail || `HTTP ${r.status}`);
      return data;
    });
  }

  function toast(msg, kind = "info") {
    if (window.PCApp?.toast) window.PCApp.toast(msg, kind);
  }

  function ensureGtagStub() {
    window.dataLayer = window.dataLayer || [];
    if (typeof window.gtag !== "function") {
      window.gtag = function gtag() {
        window.dataLayer.push(arguments);
      };
    }
  }

  function applyConfig(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    currentCfg = { ...currentCfg, ...cfg };
    updateUI();

    const mid = String(currentCfg.measurement_id || "").trim().toUpperCase();
    if (!currentCfg.enabled || !MID_RE.test(mid)) return;

    ensureGtagStub();
    if (loadedId !== mid) {
      loadedId = mid;
      if (!document.querySelector(`script[data-ga4-id="${mid}"]`)) {
        const s = document.createElement("script");
        s.async = true;
        s.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(mid)}`;
        s.dataset.ga4Id = mid;
        document.head.appendChild(s);
      }
      window.gtag("js", new Date());
      window.gtag("config", mid, {
        send_page_view: false,
        debug_mode: !!currentCfg.debug_mode,
        anonymize_ip: true,
      });
      trackPage("exams");
    } else {
      window.gtag("config", mid, {
        send_page_view: false,
        debug_mode: !!currentCfg.debug_mode,
        anonymize_ip: true,
      });
    }
  }

  function updateUI() {
    const card = document.getElementById("ga4-status-card");
    const txt = document.getElementById("ga4-status-text");
    const badge = document.getElementById("menu-ga4-badge");
    const secHint = document.getElementById("ga4-secret-hint");

    const mid = currentCfg.measurement_id || "";
    const isLive = currentCfg.enabled && MID_RE.test(mid);

    if (badge) {
      badge.textContent = isLive ? mid : "Setup";
      badge.className = `badge ${isLive ? "badge-ok" : "badge-neutral"} mono`;
    }
    if (secHint) {
      secHint.textContent = currentCfg.api_secret_configured
        ? "API Secret configured in server memory (Measurement Protocol debug ping active)."
        : "Optional — standard web tracking works with Measurement ID alone.";
    }
    if (!card || !txt) return;

    card.classList.remove("connected", "error");
    if (currentCfg.last_status === "error" && currentCfg.last_error) {
      card.classList.add("error");
      txt.textContent = `Verification error: ${currentCfg.last_error}`;
    } else if (isLive && currentCfg.last_status === "connected") {
      card.classList.add("connected");
      txt.textContent = `Connected & streaming to ${mid}${currentCfg.debug_mode ? " (DebugView on)" : ""}.`;
    } else if (isLive) {
      card.classList.add("connected");
      txt.textContent = `Active (${mid}) — click Verify Measurement ID to confirm reachability.`;
    } else if (mid) {
      txt.textContent = `Saved (${mid}), currently paused.`;
    } else {
      txt.textContent = "Not configured yet. Paste your GA4 Measurement ID (G-XXXXXXXXXX) below.";
    }
  }

  function populateForm() {
    const idEl = document.getElementById("ga4-measurement-id");
    const enEl = document.getElementById("ga4-enabled");
    const dbgEl = document.getElementById("ga4-debug");
    const secEl = document.getElementById("ga4-api-secret");
    if (idEl) idEl.value = currentCfg.measurement_id || "";
    if (enEl) enEl.checked = currentCfg.measurement_id ? !!currentCfg.enabled : true;
    if (dbgEl) dbgEl.checked = !!currentCfg.debug_mode;
    if (secEl) secEl.value = "";
    updateUI();
  }

  function track(eventName, params = {}) {
    if (!currentCfg.enabled || !MID_RE.test(currentCfg.measurement_id || "")) return;
    if (typeof window.gtag !== "function") return;
    window.gtag("event", eventName, {
      ...params,
      portal_role: window.PCExt?.getPortalRole?.() || "guest",
    });
  }

  function trackPage(tabName) {
    if (!currentCfg.enabled || !MID_RE.test(currentCfg.measurement_id || "")) return;
    if (typeof window.gtag !== "function") return;
    const clean = String(tabName || "exams").trim();
    window.gtag("event", "page_view", {
      page_title: `PaperCraft Studio — ${clean}`,
      page_location: `${window.location.origin}/#${clean}`,
      page_path: `/#${clean}`,
      portal_role: window.PCExt?.getPortalRole?.() || "guest",
    });
  }

  async function saveFormValues() {
    const mid = (document.getElementById("ga4-measurement-id")?.value || "").trim().toUpperCase();
    const enabled = !!document.getElementById("ga4-enabled")?.checked;
    const debug_mode = !!document.getElementById("ga4-debug")?.checked;
    const api_secret = document.getElementById("ga4-api-secret")?.value || "";
    const updated = await api("/api/settings/ga4", {
      method: "POST",
      body: JSON.stringify({ measurement_id: mid, enabled, debug_mode, api_secret }),
    });
    const secEl = document.getElementById("ga4-api-secret");
    if (secEl) secEl.value = "";
    applyConfig(updated);
    return updated;
  }

  async function loadAndInit() {
    try {
      const cfg = await fetch("/api/settings/ga4").then((r) => (r.ok ? r.json() : null));
      if (cfg) applyConfig(cfg);
    } catch (_) {}
  }

  function wire() {
    document.getElementById("ga4-settings-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const res = await saveFormValues();
        toast(res.enabled ? `GA4 tracking enabled (${res.measurement_id}).` : "GA4 settings saved.", "ok");
      } catch (err) {
        toast(err.message, "error");
      }
    });

    document.getElementById("btn-ga4-test")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      const orig = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Verifying…";
      try {
        await saveFormValues();
        const res = await api("/api/integrations/ga4/test", { method: "POST" });
        applyConfig(res.status);
        toast(res.message || "GA4 Measurement ID verified!", "ok");
      } catch (err) {
        await loadAndInit();
        toast(err.message, "error");
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
      }
    });

    // Track clicks on key workflow / portal / export buttons without touching PII
    document.addEventListener("click", (e) => {
      const extBtn = e.target.closest("[data-ext-tab]");
      if (extBtn) trackPage(extBtn.dataset.extTab);
      if (e.target.closest("#btn-download-pdf")) track("paper_exported", { format: "pdf" });
      if (e.target.closest("#btn-download-docx")) track("paper_exported", { format: "docx" });
      if (e.target.closest("#btn-generate-paper")) track("paper_generate_clicked");
      if (e.target.closest("#btn-submit-exam, #btn-submit-exam-aside")) track("exam_submit_clicked");
      if (e.target.closest("#gate-student-form button[type='submit']")) track("portal_login_attempt", { role: "student" });
      if (e.target.closest("#gate-faculty-form button[type='submit']")) track("portal_login_attempt", { role: "faculty" });
    });

    loadAndInit();
  }

  window.PCGA4 = {
    init: applyConfig,
    populateForm,
    track,
    trackPage,
    getConfig: () => ({ ...currentCfg }),
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wire);
  else wire();
})();
