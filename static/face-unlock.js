/* PaperCraft Studio — FaceUnlock AI Module
 * Integrated from user-provided FaceUnlock AI demo into PaperCraft Studio's theme.
 *
 * Notice: Local browser demo only. Face templates stay in this browser (localStorage)
 * and do not provide hardware anti-spoofing.
 */
(() => {
  "use strict";

  const STORAGE_PROFILES = "faceunlock_profiles_v1";
  const STORAGE_PIN_HASH = "faceunlock_pin_hash_v1";
  const STORAGE_AUDIT = "faceunlock_audit_v1";
  const STORAGE_NOTE = "faceunlock_note_v1";

  let stream = null;
  let ipImg = null;
  let demoCanvas = null;
  let demoRaf = null;
  let rafId = null;
  let streak = 0;
  let streakUser = null;
  let unlockedUntil = 0;
  let unlockedUser = null;
  let uiTimer = null;
  let mounted = false;

  const workCanvas = document.createElement("canvas");
  workCanvas.width = 64;
  workCanvas.height = 64;
  const workCtx = workCanvas.getContext("2d", { willReadFrequently: true });

  function loadJson(key, fallback) {
    try {
      const val = JSON.parse(localStorage.getItem(key));
      return val ?? fallback;
    } catch (_) {
      return fallback;
    }
  }

  function saveJson(key, val) {
    localStorage.setItem(key, JSON.stringify(val));
  }

  async function sha256Hex(text) {
    if (window.crypto && crypto.subtle) {
      const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
      return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    }
    // Minimal non-crypto fallback only for insecure non-HTTPS origins
    let h = 0;
    for (let i = 0; i < text.length; i++) h = ((h << 5) - h + text.charCodeAt(i)) | 0;
    return `fallback-${h >>> 0}`;
  }

  async function ensureDefaultPin() {
    if (!localStorage.getItem(STORAGE_PIN_HASH)) {
      localStorage.setItem(STORAGE_PIN_HASH, await sha256Hex("1234"));
    }
  }

  function toast(msg, kind = "info") {
    if (window.PCApp?.toast) window.PCApp.toast(msg, kind);
  }

  function addAudit(status, user, score, method) {
    const logs = loadJson(STORAGE_AUDIT, []);
    logs.unshift({ time: new Date().toISOString(), status, user, score, method });
    saveJson(STORAGE_AUDIT, logs.slice(0, 30));
    renderAudit();
  }

  function echoStudentEvent(eventText) {
    try {
      const tok = sessionStorage.getItem("pc_portal_token") || "";
      const role = window.PCExt?.getPortalRole?.();
      if (role !== "student" || !tok) return;
      const roll = window.PCExt?.getActiveStudent?.()?.roll || "";
      fetch("/api/students/event", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ roll, event: eventText }),
      }).catch(() => {});
    } catch (_) {}
  }

  function renderAudit() {
    const el = document.getElementById("fu-audit-view");
    if (el) el.textContent = JSON.stringify(loadJson(STORAGE_AUDIT, []), null, 2);
  }

  function renderProfiles() {
    const el = document.getElementById("fu-profiles-view");
    if (!el) return;
    const profiles = loadJson(STORAGE_PROFILES, {});
    const summary = Object.fromEntries(
      Object.entries(profiles).map(([k, v]) => [k, { samples: (v.samples || []).length }])
    );
    el.textContent = JSON.stringify(summary, null, 2);
  }

  function setCamBadge(state, text) {
    const el = document.getElementById("fu-cam-badge");
    if (!el) return;
    el.textContent = text || state;
    el.className = "badge " + (state === "connected" ? "badge-ok" : state === "connecting" ? "badge-warn" : state === "error" ? "badge-danger" : "badge-neutral");
  }

  function stopCamera() {
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    if (demoRaf) { cancelAnimationFrame(demoRaf); demoRaf = null; }
    if (stream) {
      stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
      stream = null;
    }
    ipImg = null;
    demoCanvas = null;
    const video = document.getElementById("fu-video");
    const overlay = document.getElementById("fu-overlay");
    if (video) video.srcObject = null;
    if (overlay) {
      const ctx = overlay.getContext("2d");
      ctx.clearRect(0, 0, overlay.width, overlay.height);
    }
    setCamBadge("disconnected");
  }

  function startDemoFaceStream() {
    demoCanvas = document.createElement("canvas");
    demoCanvas.width = 640;
    demoCanvas.height = 480;
    const dctx = demoCanvas.getContext("2d");
    let frame = 0;
    const draw = () => {
      if (!demoCanvas) return;
      frame += 1;
      const g = dctx.createLinearGradient(0, 0, 640, 480);
      g.addColorStop(0, "#172554");
      g.addColorStop(0.55, "#2563EB");
      g.addColorStop(1, "#7C3AED");
      dctx.fillStyle = g;
      dctx.fillRect(0, 0, 640, 480);

      // Subtle grid lines
      dctx.strokeStyle = "rgba(255,255,255,0.12)";
      dctx.lineWidth = 1;
      for (let x = 0; x < 640; x += 32) { dctx.beginPath(); dctx.moveTo(x, 0); dctx.lineTo(x, 480); dctx.stroke(); }
      for (let y = 0; y < 480; y += 32) { dctx.beginPath(); dctx.moveTo(0, y); dctx.lineTo(640, y); dctx.stroke(); }

      // Stylized face template with gentle breathing drift
      const driftX = Math.sin(frame * 0.04) * 4;
      const driftY = Math.cos(frame * 0.03) * 3;
      dctx.fillStyle = "rgba(248, 250, 252, 0.92)";
      dctx.beginPath(); dctx.ellipse(320 + driftX, 210 + driftY, 72, 92, 0, 0, Math.PI * 2); dctx.fill();
      dctx.fillStyle = "#172554";
      dctx.beginPath(); dctx.arc(294 + driftX, 198 + driftY, 8, 0, Math.PI * 2); dctx.fill();
      dctx.beginPath(); dctx.arc(346 + driftX, 198 + driftY, 8, 0, Math.PI * 2); dctx.fill();
      dctx.strokeStyle = "#172554"; dctx.lineWidth = 4;
      dctx.beginPath(); dctx.arc(320 + driftX, 224 + driftY, 24, 0.2, Math.PI - 0.2); dctx.stroke();
      dctx.fillStyle = "rgba(248, 250, 252, 0.85)";
      dctx.beginPath(); dctx.arc(320 + driftX, 415 + driftY, 118, Math.PI, 0, false); dctx.fill();

      dctx.fillStyle = "rgba(255,255,255,0.85)";
      dctx.font = "600 13px monospace";
      dctx.fillText("DEMO FACE FEED (LOCAL ONLY)", 18, 28);
      dctx.fillText(new Date().toLocaleTimeString(), 18, 462);
      demoRaf = requestAnimationFrame(draw);
    };
    draw();
  }

  async function connectCamera() {
    stopCamera();
    const type = document.getElementById("fu-source-type")?.value || "webcam";
    const errEl = document.getElementById("fu-cam-error");
    if (errEl) errEl.textContent = "";
    setCamBadge("connecting");

    try {
      const video = document.getElementById("fu-video");
      if (type === "webcam") {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error("Webcam API not available here. Try Demo Test Feed or Android IP Webcam.");
        }
        stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 }, audio: false });
        video.srcObject = stream;
        await video.play();
        setCamBadge("connected", "webcam connected");
      } else if (type === "ip") {
        const url = (document.getElementById("fu-ip-url")?.value || "").trim();
        if (!/^https?:\/\//i.test(url)) throw new Error("Enter a valid http:// or https:// IP Webcam URL.");
        ipImg = new Image();
        ipImg.crossOrigin = "anonymous";
        ipImg.src = url;
        await new Promise((res, rej) => {
          ipImg.onload = res;
          ipImg.onerror = () => rej(new Error("Unable to load IP stream. Check Wi-Fi, URL, and CORS."));
        });
        setCamBadge("connected", "ip cam connected");
      } else {
        startDemoFaceStream();
        setCamBadge("connected", "demo feed active");
      }
      loop();
    } catch (err) {
      setCamBadge("error");
      if (errEl) errEl.textContent = err.message || "Camera error.";
    }
  }

  function getSourceDrawable() {
    const video = document.getElementById("fu-video");
    if (stream && video && video.readyState >= 2) return video;
    if (ipImg && ipImg.complete && ipImg.naturalWidth > 0) return ipImg;
    if (demoCanvas) return demoCanvas;
    return null;
  }

  function extractEmbedding(drawable) {
    const overlay = document.getElementById("fu-overlay");
    const w = (overlay.width = 640);
    const h = (overlay.height = 480);
    const boxW = Math.round(w * 0.45);
    const boxH = Math.round(h * 0.6);
    const boxX = Math.round((w - boxW) / 2);
    const boxY = Math.round((h - boxH) / 2);

    // Draw background when using Demo canvas or IP image
    const ctx = overlay.getContext("2d");
    ctx.clearRect(0, 0, w, h);
    if (demoCanvas || ipImg) {
      ctx.drawImage(drawable, 0, 0, w, h);
    }

    workCtx.drawImage(drawable, boxX, boxY, boxW, boxH, 0, 0, 64, 64);
    const data = workCtx.getImageData(0, 0, 64, 64).data;

    const vec = new Float32Array(64 * 64);
    let mean = 0;
    for (let i = 0, j = 0; i < data.length; i += 4, j++) {
      const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      vec[j] = lum;
      mean += lum;
    }
    mean /= vec.length;

    let norm = 0;
    for (let i = 0; i < vec.length; i++) {
      vec[i] -= mean;
      norm += vec[i] * vec[i];
    }
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < vec.length; i++) vec[i] /= norm;

    return { vec: Array.from(vec), box: { x: boxX, y: boxY, w: boxW, h: boxH } };
  }

  function cosineSim(a, b) {
    let dot = 0;
    for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
    return dot;
  }

  function findBestMatch(vec) {
    const profiles = loadJson(STORAGE_PROFILES, {});
    let bestUser = null;
    let bestScore = -1;
    for (const [user, prof] of Object.entries(profiles)) {
      if (!prof.samples?.length) continue;
      const avg = new Array(vec.length).fill(0);
      for (const s of prof.samples) {
        for (let i = 0; i < vec.length; i++) avg[i] += s[i] / prof.samples.length;
      }
      const score = cosineSim(vec, avg);
      if (score > bestScore) {
        bestScore = score;
        bestUser = user;
      }
    }
    return { user: bestUser, score: bestScore };
  }

  function unlockSession(user, method) {
    unlockedUser = user;
    unlockedUntil = Date.now() + 60000;
    streak = 0;
    streakUser = null;
    addAudit("unlocked", user, null, method);
    echoStudentEvent(`FaceUnlock AI unlocked (${user} via ${method})`);

    // Automatically unlock active Video Lock (required student exams keep Faculty Override)
    const vlAudit = window.PCVideoLock?.getAudit?.();
    if (vlAudit?.active) {
      if (vlAudit.required && window.PCExt?.getPortalRole?.() === "student") {
        toast(`Local FaceUnlock Vault unlocked (${user}). This exam requires Faculty Override to disable Video Lock.`, "warn");
        updateLockUi();
        return;
      }
      window.PCVideoLock.unlock(`FaceUnlock AI (${user} via ${method})`);
    }
    toast(`Unlocked via ${method === "pin" ? "Fallback PIN" : "Face Match"} (${user})!`, "ok");
    updateLockUi();
  }

  function lockSession() {
    stopCamera();
    unlockedUser = null;
    unlockedUntil = 0;
    streak = 0;
    streakUser = null;
    addAudit("locked", null, null, "manual");
    updateLockUi();
  }

  function updateLockUi() {
    const remaining = Math.max(0, Math.ceil((unlockedUntil - Date.now()) / 1000));
    const isUnlocked = remaining > 0;
    const badge = document.getElementById("fu-lock-badge");
    const vault = document.getElementById("fu-vault-panel");
    const streakBar = document.getElementById("fu-streak-bar");
    if (!badge) return;

    if (isUnlocked) {
      badge.textContent = `UNLOCKED (${unlockedUser}) · ${remaining}s`;
      badge.className = "badge badge-ok";
      vault?.classList.remove("hidden");
      const meta = document.getElementById("fu-vault-meta");
      if (meta) meta.textContent = `Verified: ${unlockedUser} · Auto-lock in ${remaining}s`;
    } else {
      badge.textContent = "LOCKED";
      badge.className = "badge badge-danger";
      vault?.classList.add("hidden");
    }

    const req = Math.max(1, Number(document.getElementById("fu-required-streak")?.value) || 3);
    if (streakBar) streakBar.style.width = `${Math.min(100, (streak / req) * 100)}%`;
  }

  function verifyFrame(recordDeny = false) {
    const drawable = getSourceDrawable();
    const overlay = document.getElementById("fu-overlay");
    if (!drawable || !overlay) return null;

    let result;
    try {
      result = extractEmbedding(drawable);
    } catch (err) {
      const errEl = document.getElementById("fu-cam-error");
      if (errEl) errEl.textContent = "Canvas read blocked (CORS). Enable CORS on your IP Webcam app or switch to Laptop Webcam.";
      stopCamera();
      return null;
    }

    const { vec, box } = result;
    const threshold = Number(document.getElementById("fu-threshold")?.value) || 0.82;
    const req = Math.max(1, Number(document.getElementById("fu-required-streak")?.value) || 3);
    const best = findBestMatch(vec);
    const matched = best.user && best.score >= threshold;

    const ctx = overlay.getContext("2d");
    ctx.strokeStyle = matched ? "#16a34a" : "#f59e0b";
    ctx.lineWidth = 4;
    ctx.strokeRect(box.x, box.y, box.w, box.h);

    const info = document.getElementById("fu-match-info");
    if (!best.user) {
      if (info) info.textContent = "No enrolled profile yet — capture a sample on the right.";
      streak = 0;
      updateLockUi();
      return null;
    }

    if (matched) {
      if (Date.now() < unlockedUntil && unlockedUser === best.user) {
        if (info) {
          info.textContent = `Verified: ${best.user} · score ${best.score.toFixed(3)} / ${threshold.toFixed(2)} · unlocked`;
        }
      } else {
        streak = streakUser === best.user ? Math.min(streak + 1, req) : 1;
        streakUser = best.user;
        if (info) {
          info.textContent = `Best: ${best.user} · score ${best.score.toFixed(3)} / ${threshold.toFixed(2)} · streak ${streak}/${req}`;
        }
        if (streak >= req && Date.now() >= unlockedUntil) {
          unlockSession(best.user, "face");
        }
      }
    } else {
      streak = 0;
      streakUser = null;
      if (info) {
        info.textContent = `Best: ${best.user} · score ${best.score.toFixed(3)} / ${threshold.toFixed(2)} · streak ${streak}/${req}`;
      }
      if (recordDeny) addAudit("denied", best.user, Number(best.score.toFixed(3)), "face");
    }
    updateLockUi();
    return best;
  }

  function loop() {
    verifyFrame(false);
    rafId = requestAnimationFrame(loop);
  }

  function renderPanel() {
    const root = document.getElementById("panel-faceunlock");
    if (!root) return;
    if (!mounted) {
      root.innerHTML = `
        <div class="page-head">
          <div>
            <h1>FaceUnlock AI</h1>
            <p class="section-sub">Local webcam, Android IP Webcam (MJPEG), or Demo Feed face matching to unlock Video Lock sessions and your local vault.</p>
          </div>
          <div class="page-head-actions">
            <span id="fu-lock-badge" class="badge badge-danger">LOCKED</span>
            <button type="button" class="btn btn-danger-outline btn-sm" id="fu-btn-lock">Lock Now</button>
          </div>
        </div>

        <div class="inline-alert warn" style="margin-bottom:16px">
          <strong>Local Browser Demo Only:</strong> Face templates stay in this browser (<code>localStorage</code>) and do not provide hardware anti-spoofing. Never use as sole high-stakes authentication.
        </div>

        <div class="fu-grid">
          <section>
            <div class="surface aside-block">
              <div class="label-row" style="margin-bottom:10px">
                <h3>Camera Source</h3>
                <span id="fu-cam-badge" class="badge badge-neutral">disconnected</span>
              </div>
              <div class="fu-row">
                <select id="fu-source-type" class="input-control">
                  <option value="webcam">Laptop Webcam</option>
                  <option value="ip">Android IP Webcam (MJPEG)</option>
                  <option value="demo">Demo Test Feed (No Webcam)</option>
                </select>
                <input id="fu-ip-url" type="text" class="input-control mono hidden" placeholder="http://192.168.1.50:8080/video">
                <button type="button" class="btn btn-primary btn-sm" id="fu-btn-connect">Connect</button>
                <button type="button" class="btn btn-secondary btn-sm" id="fu-btn-stop">Stop</button>
              </div>
              <div class="fu-stage">
                <video id="fu-video" autoplay playsinline muted></video>
                <canvas id="fu-overlay"></canvas>
              </div>
              <div id="fu-cam-error" class="field-hint mt-sm" style="color:var(--danger,#B91C1C)"></div>
            </div>

            <div id="fu-vault-panel" class="surface aside-block fu-vault hidden" style="margin-top:16px">
              <div class="label-row">
                <h3>Unlocked Vault</h3>
                <button type="button" class="btn btn-secondary btn-sm" id="fu-btn-unlock-exam">Return to Take Exam</button>
              </div>
              <p class="field-hint" id="fu-vault-meta"></p>
              <textarea id="fu-vault-note" class="input-control textarea-sm mt-sm" rows="4" placeholder="Local unlocked note…"></textarea>
            </div>
          </section>

          <aside style="display:flex;flex-direction:column;gap:14px">
            <div class="surface aside-block">
              <h3>Verification &amp; Stability</h3>
              <div class="field-hint" id="fu-match-info" style="margin:6px 0">No enrolled profile</div>
              <div class="fu-meter"><div id="fu-streak-bar"></div></div>
              <div class="form-row-2">
                <div class="field"><label for="fu-threshold">Threshold</label><input id="fu-threshold" type="number" class="input-control mono" step="0.02" min="0.5" max="0.99" value="0.82"></div>
                <div class="field"><label for="fu-required-streak">Consecutive Frames</label><input id="fu-required-streak" type="number" class="input-control mono" min="1" max="10" value="3"></div>
              </div>
              <div class="fu-row mt-sm">
                <input id="fu-pin-input" type="password" class="input-control" placeholder="Fallback PIN (default 1234)">
                <button type="button" class="btn btn-secondary btn-sm" id="fu-btn-pin">Unlock PIN</button>
              </div>
              <details class="mt-sm">
                <summary class="field-hint" style="cursor:pointer;font-weight:600">Change Fallback PIN</summary>
                <div class="fu-row mt-sm">
                  <input id="fu-new-pin" type="password" class="input-control" placeholder="New PIN (4+ chars)">
                  <button type="button" class="btn btn-secondary btn-sm" id="fu-btn-save-pin">Save PIN</button>
                </div>
              </details>
            </div>

            <div class="surface aside-block">
              <h3>Enroll Face</h3>
              <div class="fu-row mt-sm">
                <input id="fu-profile-name" type="text" class="input-control" placeholder="Profile name (e.g. niranjan)">
                <button type="button" class="btn btn-success btn-sm" id="fu-btn-enroll">Capture Sample</button>
              </div>
              <div class="fu-row">
                <button type="button" class="btn btn-primary btn-sm" id="fu-btn-verify-once">Verify Frame</button>
                <button type="button" class="btn btn-danger-outline btn-sm" id="fu-btn-clear-profiles">Clear Profiles</button>
              </div>
              <pre id="fu-profiles-view" class="fu-pre">{}</pre>
            </div>

            <div class="surface aside-block">
              <h3>Audit Log</h3>
              <pre id="fu-audit-view" class="fu-pre">[]</pre>
            </div>
          </aside>
        </div>`;

      mounted = true;
      wireEvents();
      document.getElementById("fu-vault-note").value = localStorage.getItem(STORAGE_NOTE) || "";
      ensureDefaultPin().then(() => {
        renderProfiles();
        renderAudit();
        updateLockUi();
      });
      if (!uiTimer) uiTimer = setInterval(updateLockUi, 1000);
    } else {
      renderProfiles();
      renderAudit();
      updateLockUi();
    }
  }

  function wireEvents() {
    document.getElementById("fu-source-type").addEventListener("change", (e) => {
      document.getElementById("fu-ip-url").classList.toggle("hidden", e.target.value !== "ip");
    });
    document.getElementById("fu-btn-connect").addEventListener("click", connectCamera);
    document.getElementById("fu-btn-stop").addEventListener("click", stopCamera);
    document.getElementById("fu-btn-lock").addEventListener("click", lockSession);
    document.getElementById("fu-btn-unlock-exam").addEventListener("click", () => {
      stopCamera();
      window.PCVideoLock?.returnFromFaceUnlock?.();
      window.PCApp?.switchTab("take");
    });

    document.getElementById("fu-btn-enroll").addEventListener("click", () => {
      const name = (document.getElementById("fu-profile-name").value || "").trim();
      const drawable = getSourceDrawable();
      if (!name) return toast("Enter a profile name first.", "warn");
      if (!drawable) return toast("Connect a camera (or Demo Test Feed) first.", "warn");
      try {
        const { vec } = extractEmbedding(drawable);
        const profiles = loadJson(STORAGE_PROFILES, {});
        profiles[name] = profiles[name] || { samples: [] };
        profiles[name].samples.push(vec);
        saveJson(STORAGE_PROFILES, profiles);
        addAudit("enrolled", name, null, "sample");
        renderProfiles();
        toast(`Captured sample #${profiles[name].samples.length} for "${name}".`, "ok");
      } catch (err) {
        toast("Could not capture sample (check CORS or switch to Laptop Webcam).", "error");
      }
    });

    document.getElementById("fu-btn-verify-once").addEventListener("click", () => verifyFrame(true));

    document.getElementById("fu-btn-clear-profiles").addEventListener("click", () => {
      localStorage.removeItem(STORAGE_PROFILES);
      lockSession();
      renderProfiles();
      toast("Cleared all saved face profiles from this browser.", "info");
    });

    document.getElementById("fu-btn-pin").addEventListener("click", async () => {
      const pin = document.getElementById("fu-pin-input").value;
      const hash = await sha256Hex(pin);
      if (hash === localStorage.getItem(STORAGE_PIN_HASH)) {
        unlockSession("local-pin", "pin");
        document.getElementById("fu-pin-input").value = "";
      } else {
        addAudit("pin_failed", null, null, "pin");
        toast("Invalid fallback PIN.", "error");
      }
    });

    document.getElementById("fu-btn-save-pin").addEventListener("click", async () => {
      const np = document.getElementById("fu-new-pin").value.trim();
      if (np.length < 4) return toast("PIN must be at least 4 characters.", "warn");
      localStorage.setItem(STORAGE_PIN_HASH, await sha256Hex(np));
      document.getElementById("fu-new-pin").value = "";
      addAudit("pin_changed", "local", null, "pin");
      toast("Updated local fallback PIN (SHA-256 hashed in browser).", "ok");
    });

    document.getElementById("fu-vault-note").addEventListener("input", (e) => {
      localStorage.setItem(STORAGE_NOTE, e.target.value);
    });
  }

  function isUnlocked() {
    return Date.now() < unlockedUntil;
  }

  window.PCFaceUnlock = {
    renderPanel,
    stopCamera,
    lockSession,
    isUnlocked,
  };
})();
