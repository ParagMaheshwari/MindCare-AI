/**
 * counseling.js — Campus Counselor Appointment Booking & Management UI
 *
 * Features:
 *  - Stress-aware banner (HIGH / CRITICAL + Tele-MANAS & campus emergency contacts)
 *  - 4-step booking flow:
 *      1. Choose counselor (or Any Available)
 *      2. Choose date (next 14 days, no past dates, skips counselor off-days)
 *      3. Choose time slot (live UTC -> user's local timezone grid, disabled booked/past slots)
 *      4. Confidential note + atomic confirm
 *  - Handles 409 Conflict race conditions cleanly with automatic slot grid refresh
 *  - "My Appointments" tab with Upcoming / Past lists, Cancel modal, and Atomic Reschedule flow
 */

document.addEventListener("DOMContentLoaded", () => {
  const user = mcInitAppShell();
  if (!user) return;
  if (typeof mcInitChatbot === "function") {
    try { mcInitChatbot(user); } catch {}
  }

  const DEFAULT_TZ = "Asia/Kolkata";
  let userTimezone = DEFAULT_TZ;
  try {
    userTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || DEFAULT_TZ;
  } catch {
    userTimezone = DEFAULT_TZ;
  }

  const tzLabelEl = document.getElementById("mc-tz-label");
  if (tzLabelEl) tzLabelEl.textContent = userTimezone;

  // State
  let counselors = [];
  let selectedCounselorId = null; // integer or "any"
  let selectedDateStr = null;     // YYYY-MM-DD in userTimezone
  let selectedSlot = null;        // { start_time, end_time, local_start, local_end }
  let currentBookingStep = 1;
  let rescheduleTarget = null;    // Existing appointment object when rescheduling
  let activeStressTier = "MODERATE";

  // Elements
  const stressBannerEl = document.getElementById("mc-counseling-stress-banner");
  const rescheduleBanner = document.getElementById("mc-reschedule-banner");
  const rescheduleSummary = document.getElementById("mc-reschedule-summary");
  const cancelRescheduleBtn = document.getElementById("mc-cancel-reschedule-btn");

  const tabBook = document.getElementById("mc-tab-book");
  const tabAppts = document.getElementById("mc-tab-appointments");
  const upcomingCountBadge = document.getElementById("mc-upcoming-count");
  const bookPanel = document.getElementById("mc-book-panel");
  const apptsPanel = document.getElementById("mc-appointments-panel");

  const stepperSegs = Array.from(document.querySelectorAll("#mc-book-stepper-track .seg"));
  const stepLabelEl = document.getElementById("mc-book-step-label");
  const bookingAlertEl = document.getElementById("mc-booking-alert");

  const STEP_TITLES = [
    "Step 1 of 4: Choose a Counselor",
    "Step 2 of 4: Choose a Date",
    "Step 3 of 4: Pick a Time Slot",
    "Step 4 of 4: Add Note & Confirm",
  ];

  // ---------------------------------------------------------------------------
  // Helpers: Date & Timezone Formatting
  // ---------------------------------------------------------------------------

  function escapeHtml(str) {
    return typeof mcEscape === "function"
      ? mcEscape(str)
      : String(str || "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;");
  }

  function getDateStrInTz(dateObj, tz) {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(dateObj);
      const y = parts.find((p) => p.type === "year")?.value;
      const m = parts.find((p) => p.type === "month")?.value;
      const d = parts.find((p) => p.type === "day")?.value;
      if (y && m && d) return `${y}-${m}-${d}`;
    } catch {}
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, "0");
    const d = String(dateObj.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function formatUtcTimeRange(startIso, endIso) {
    const s = new Date(startIso);
    const e = new Date(endIso);
    const datePart = s.toLocaleDateString(undefined, {
      timeZone: userTimezone,
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
    });
    const startPart = s.toLocaleTimeString([], {
      timeZone: userTimezone,
      hour: "2-digit",
      minute: "2-digit",
    });
    const endPart = e.toLocaleTimeString([], {
      timeZone: userTimezone,
      hour: "2-digit",
      minute: "2-digit",
    });
    return { datePart, timeRange: `${startPart} – ${endPart}` };
  }

  function formatReadableTime(hhmm) {
    const [hStr, mStr] = String(hhmm || "00:00").split(":");
    const h = Number(hStr);
    const m = Number(mStr);
    const ampm = h >= 12 ? "PM" : "AM";
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${String(m).padStart(2, "0")} ${ampm}`;
  }

  function summarizeSchedule(availabilities) {
    if (!availabilities || availabilities.length === 0) return "Weekdays";
    const dayNames = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    const uniqueDays = [...new Set(availabilities.map((a) => a.day_of_week))].sort((a, b) => a - b);
    const daysLabel =
      uniqueDays.length === 5 && uniqueDays.join(",") === "0,1,2,3,4"
        ? "Mon–Fri"
        : uniqueDays.map((d) => dayNames[d] || "").join(", ");
    return `${daysLabel} · 10:00 AM – 4:00 PM`;
  }

  function getCounselorWorkingWeekdays(counselorId) {
    if (counselorId === "any") {
      const set = new Set();
      counselors.forEach((c) => (c.availability || []).forEach((a) => set.add(a.day_of_week)));
      return set;
    }
    const c = counselors.find((x) => Number(x.id) === Number(counselorId));
    if (!c) return new Set();
    return new Set((c.availability || []).map((a) => a.day_of_week));
  }

  // Python weekday: 0=Mon..6=Sun from YYYY-MM-DD
  function weekdayFromYmd(ymd) {
    const [y, m, d] = ymd.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const jsDay = dt.getUTCDay(); // 0=Sun..6=Sat
    return (jsDay + 6) % 7; // 0=Mon..6=Sun
  }

  function showBookingAlert(msg) {
    if (!bookingAlertEl) return;
    if (!msg) {
      bookingAlertEl.style.display = "none";
      bookingAlertEl.textContent = "";
      return;
    }
    bookingAlertEl.textContent = msg;
    bookingAlertEl.style.display = "block";
    bookingAlertEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function isUnauthorizedError(err) {
    return Boolean(
      err && (
        err.status === 401 ||
        err.message === "unauthorized" ||
        err.message === "auth_error" ||
        String(err.friendlyMessage || "").toLowerCase().includes("session expired")
      )
    );
  }

  function renderSessionExpiredCard(containerEl, onRecovered) {
    if (!containerEl) return;
    try {
      if (typeof MindcareCampusAPI !== "undefined" && MindcareCampusAPI.clearToken) {
        MindcareCampusAPI.clearToken();
      }
    } catch {}

    const prefillEmail = (user && user.email) ? user.email : "";
    const formId = `mc-reauth-form-${Math.random().toString(36).slice(2, 8)}`;
    const emailId = `${formId}-email`;
    const passId = `${formId}-pass`;
    const errId = `${formId}-err`;
    const btnId = `${formId}-btn`;
    const loginPageBtnId = `${formId}-page`;

    containerEl.innerHTML = `
      <div class="mc-reauth-box" style="max-width:440px; margin:0 auto; text-align:left;">
        <div style="text-align:center; margin-bottom:16px;">
          <div style="font-size:1.8rem; margin-bottom:6px;">🔐</div>
          <h3 style="margin:0 0 6px; font-size:1.15rem; color:var(--ink);">Sign In to Continue</h3>
          <p style="margin:0; font-size:0.86rem; color:var(--ink-soft);">
            Your secure session expired or the server restarted. Enter your password to continue without losing your progress.
          </p>
        </div>
        <form id="${formId}" novalidate>
          <div class="field" style="margin-bottom:12px;">
            <label for="${emailId}">Email</label>
            <input type="email" id="${emailId}" value="${escapeHtml(prefillEmail)}" required autocomplete="email" />
          </div>
          <div class="field" style="margin-bottom:12px;">
            <label for="${passId}">Password</label>
            <input type="password" id="${passId}" required autocomplete="current-password" placeholder="Enter your account password" />
          </div>
          <div id="${errId}" class="mc-inline-error" style="display:none; margin-bottom:12px;"></div>
          <div style="display:flex; gap:10px; flex-wrap:wrap; align-items:center;">
            <button type="submit" class="btn btn-primary btn-sm" id="${btnId}" style="flex:1; min-width:160px;">Sign In &amp; Continue</button>
            <a href="login.html?next=counseling.html" class="btn btn-secondary btn-sm" id="${loginPageBtnId}">Login Page</a>
          </div>
        </form>
      </div>
    `;
    containerEl.style.display = "block";

    const formEl = document.getElementById(formId);
    const emailEl = document.getElementById(emailId);
    const passEl = document.getElementById(passId);
    const errBox = document.getElementById(errId);
    const submitBtn = document.getElementById(btnId);

    document.getElementById(loginPageBtnId)?.addEventListener("click", (e) => {
      e.preventDefault();
      try {
        if (typeof MindcareCampusAPI !== "undefined" && MindcareCampusAPI.clearToken) MindcareCampusAPI.clearToken();
        localStorage.removeItem("mindcare_session");
        localStorage.removeItem("mindcare_current_user");
        sessionStorage.removeItem("mindcare_session");
        sessionStorage.removeItem("mindcare_current_user");
      } catch {}
      window.location.href = "login.html?next=counseling.html";
    });

    formEl?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const emailVal = (emailEl?.value || "").trim();
      const passVal = passEl?.value || "";
      if (!emailVal || !passVal) {
        if (errBox) {
          errBox.textContent = "Please enter both your email and password.";
          errBox.style.display = "block";
        }
        return;
      }

      if (errBox) errBox.style.display = "none";
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Signing in...";
      }

      try {
        await MindcareCampusAuth.loginUser({ email: emailVal, password: passVal, remember: true });
        containerEl.style.display = "none";
        if (typeof onRecovered === "function") {
          onRecovered();
        }
        refreshUpcomingCountBadge();
      } catch (loginErr) {
        if (errBox) {
          errBox.textContent = loginErr.friendlyMessage || "Incorrect email or password. Please try again.";
          errBox.style.display = "block";
        }
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "Sign In & Continue";
        }
      }
    });
  }

  function openReauthModal(onRecovered) {
    const existing = document.getElementById("mc-reauth-modal");
    if (existing) existing.remove();

    const backdrop = document.createElement("div");
    backdrop.id = "mc-reauth-modal";
    backdrop.className = "mc-modal-backdrop active";
    backdrop.innerHTML = `
      <div class="mc-modal" role="dialog" aria-modal="true" aria-label="Sign in to continue">
        <div id="mc-reauth-modal-body"></div>
        <div style="margin-top:12px; text-align:right;">
          <button type="button" class="btn btn-ghost btn-sm" id="mc-reauth-modal-close">Close</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const closeModal = () => backdrop.remove();
    backdrop.querySelector("#mc-reauth-modal-close")?.addEventListener("click", closeModal);

    const bodyEl = backdrop.querySelector("#mc-reauth-modal-body");
    renderSessionExpiredCard(bodyEl, () => {
      closeModal();
      if (typeof onRecovered === "function") onRecovered();
    });
  }

  // ---------------------------------------------------------------------------
  // Stress-Triggered Banner Resolution
  // ---------------------------------------------------------------------------

  function initStressBanner() {
    if (!stressBannerEl || typeof MindcareCampusStress === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const queryStress = params.get("stress");

    let tier = null;
    if (queryStress && ["LOW", "MODERATE", "HIGH", "CRITICAL"].includes(queryStress.toUpperCase())) {
      tier = queryStress.toUpperCase();
    } else if (typeof MindcareCampusStore !== "undefined" && MindcareCampusStore.getLatestAssessment) {
      const latest = MindcareCampusStore.getLatestAssessment(user.email);
      if (latest) {
        tier = MindcareCampusStress.classifyFromAssessment(latest);
      }
    }

    if (tier) {
      activeStressTier = tier;
      if (MindcareCampusStress.isHighOrCritical(tier)) {
        // Render only emergency info + supportive prompt without redundant CTA on the booking page itself
        const isCritical = tier === "CRITICAL";
        stressBannerEl.innerHTML = `
          <div class="mc-counseling-alert ${isCritical ? "is-critical" : "is-high"}" style="margin-bottom:20px;">
            ${isCritical ? `
              <div class="mc-critical-emergency-box">
                <div class="mc-critical-emergency-head">
                  <span class="mc-emergency-pill">Immediate Support Available</span>
                  <strong>If you are in acute distress or need someone right away:</strong>
                </div>
                <div class="mc-emergency-contacts-row">
                  <a href="tel:14416" class="mc-emergency-chip">📞 Tele-MANAS: <strong>14416</strong></a>
                  <a href="tel:18008914416" class="mc-emergency-chip">📞 Toll-Free: <strong>1800-891-4416</strong></a>
                  <span class="mc-emergency-chip is-campus">🏫 Campus Emergency: <strong>${escapeHtml(MindcareCampusStress.CONFIG.EMERGENCY_CONTACTS.campusEmergencyPlaceholder)}</strong></span>
                </div>
              </div>
            ` : ""}
            <div class="mc-counseling-alert-main">
              <div class="mc-counseling-alert-icon" aria-hidden="true">🌿</div>
              <div class="mc-counseling-alert-copy">
                <h3>Your stress level seems high. Talking to a counselor can help.</h3>
                <p>Select a counselor and open slot below to reserve a confidential session.</p>
              </div>
            </div>
          </div>
        `;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Tab Switching & Stepper UI
  // ---------------------------------------------------------------------------

  function switchTab(tabName) {
    const isBook = tabName === "book";
    tabBook.classList.toggle("active", isBook);
    tabBook.setAttribute("aria-selected", String(isBook));
    tabAppts.classList.toggle("active", !isBook);
    tabAppts.setAttribute("aria-selected", String(!isBook));
    bookPanel.style.display = isBook ? "block" : "none";
    apptsPanel.style.display = isBook ? "none" : "block";

    if (!isBook) {
      loadMyAppointments();
    }
  }

  tabBook?.addEventListener("click", () => switchTab("book"));
  tabAppts?.addEventListener("click", () => switchTab("appointments"));

  function setBookingStep(step) {
    currentBookingStep = step;
    const stepDisplayNum = typeof step === "number" ? step : 4;

    stepperSegs.forEach((seg, idx) => {
      seg.classList.toggle("done", idx + 1 < stepDisplayNum || step === "confirmed");
      seg.classList.toggle("current", idx + 1 === stepDisplayNum && step !== "confirmed");
      seg.querySelector(".seg-fill")?.remove();
      if (idx + 1 <= stepDisplayNum || step === "confirmed") {
        const fill = document.createElement("div");
        fill.className = "seg-fill";
        fill.style.display = "block";
        seg.appendChild(fill);
      }
    });

    if (stepLabelEl) {
      stepLabelEl.textContent =
        step === "confirmed"
          ? "Booking Complete"
          : STEP_TITLES[step - 1] || `Step ${step} of 4`;
    }

    ["1", "2", "3", "4", "confirmed"].forEach((k) => {
      const pane = document.getElementById(`mc-bstep-${k}`);
      if (pane) pane.style.display = String(step) === k ? "block" : "none";
    });
  }

  // ---------------------------------------------------------------------------
  // Step 1: Load & Render Counselors
  // ---------------------------------------------------------------------------

  async function loadCounselors() {
    const loadingEl = document.getElementById("mc-counselors-loading");
    const errorEl = document.getElementById("mc-counselors-error");
    const gridEl = document.getElementById("mc-counselors-grid");

    loadingEl.style.display = "block";
    errorEl.style.display = "none";
    gridEl.style.display = "none";

    if (typeof MindcareCampusAPI !== "undefined" && MindcareCampusAPI.hasToken && !MindcareCampusAPI.hasToken()) {
      loadingEl.style.display = "none";
      renderSessionExpiredCard(errorEl, loadCounselors);
      return;
    }

    try {
      const data = await MindcareCampusAPI.getCounselors();
      counselors = (data && data.counselors) || [];
      loadingEl.style.display = "none";

      if (counselors.length === 0) {
        errorEl.innerHTML = `<p style="color:var(--ink-soft);">No campus counselors are currently available. Please check back soon.</p>`;
        errorEl.style.display = "block";
        return;
      }

      renderCounselorsGrid();
      gridEl.style.display = "grid";
    } catch (err) {
      loadingEl.style.display = "none";
      if (isUnauthorizedError(err)) {
        renderSessionExpiredCard(errorEl, loadCounselors);
        return;
      }
      errorEl.innerHTML = `
        <p style="color:var(--brick); margin-bottom:12px;">${escapeHtml(err.friendlyMessage || "Unable to load counselors.")}</p>
        <button type="button" class="btn btn-secondary btn-sm" id="mc-retry-counselors">↻ Retry</button>
      `;
      errorEl.style.display = "block";
      document.getElementById("mc-retry-counselors")?.addEventListener("click", loadCounselors);
    }
  }

  function renderCounselorsGrid() {
    const gridEl = document.getElementById("mc-counselors-grid");
    if (!gridEl) return;

    const anySelected = selectedCounselorId === "any";
    const anyCard = `
      <button type="button" class="mc-counselor-card is-any ${anySelected ? "selected" : ""}" data-cid="any">
        <div class="mc-counselor-head">
          <div class="mc-counselor-avatar is-any">✨</div>
          <div>
            <span class="badge badge-higher" style="margin-bottom:4px;">Fastest Match</span>
            <h3>Any Available Counselor</h3>
          </div>
        </div>
        <p class="mc-counselor-bio">Automatically matches you with the first open campus counselor for your preferred date and time slot.</p>
        <div class="mc-counselor-footer">
          <span>🕒 Mon–Fri · 10:00 AM – 4:00 PM</span>
          <span class="mc-select-pill">Choose →</span>
        </div>
      </button>
    `;

    const cards = counselors.map((c) => {
      const isSel = Number(selectedCounselorId) === Number(c.id);
      const initials = (c.name || "C")
        .split(" ")
        .filter((w) => !["Dr.", "Prof.", "Ms.", "Mr."].includes(w))
        .slice(0, 2)
        .map((w) => w[0])
        .join("")
        .toUpperCase() || "C";

      return `
        <button type="button" class="mc-counselor-card ${isSel ? "selected" : ""}" data-cid="${c.id}">
          <div class="mc-counselor-head">
            <div class="mc-counselor-avatar">${escapeHtml(initials)}</div>
            <div>
              <span class="badge badge-neutral" style="margin-bottom:4px;">${escapeHtml(c.specialization)}</span>
              <h3>${escapeHtml(c.name)}</h3>
            </div>
          </div>
          <p class="mc-counselor-bio">${escapeHtml(c.bio)}</p>
          <div class="mc-counselor-footer">
            <span>🕒 ${escapeHtml(summarizeSchedule(c.availability))}</span>
            <span class="mc-select-pill">Select →</span>
          </div>
        </button>
      `;
    });

    gridEl.innerHTML = anyCard + cards.join("");

    gridEl.querySelectorAll(".mc-counselor-card").forEach((btn) => {
      btn.addEventListener("click", () => {
        showBookingAlert("");
        selectedCounselorId = btn.dataset.cid === "any" ? "any" : Number(btn.dataset.cid);
        selectedDateStr = null;
        selectedSlot = null;
        renderCounselorsGrid();
        renderDatePicker();
        setBookingStep(2);
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Step 2: 14-Day Date Picker (skips counselor off-days & past dates)
  // ---------------------------------------------------------------------------

  function renderDatePicker() {
    const grid = document.getElementById("mc-date-grid");
    const subtitle = document.getElementById("mc-date-counselor-subtitle");
    if (!grid) return;

    const workingDays = getCounselorWorkingWeekdays(selectedCounselorId);
    const counselorObj =
      selectedCounselorId === "any"
        ? null
        : counselors.find((c) => Number(c.id) === Number(selectedCounselorId));

    if (subtitle) {
      subtitle.textContent = counselorObj
        ? `Showing the next 14 days for ${counselorObj.name}. Off-days are disabled.`
        : "Showing the next 14 days across all available campus counselors.";
    }

    const today = new Date();
    const daysHtml = [];

    for (let i = 0; i < 14; i++) {
      const dt = new Date(today.getTime() + i * 86400000);
      const ymd = getDateStrInTz(dt, userTimezone);
      const pyDow = weekdayFromYmd(ymd);
      const isOffDay = !workingDays.has(pyDow);
      const isSelected = selectedDateStr === ymd;

      const dayShort = dt.toLocaleDateString(undefined, { timeZone: userTimezone, weekday: "short" });
      const monthDay = dt.toLocaleDateString(undefined, { timeZone: userTimezone, month: "short", day: "numeric" });

      daysHtml.push(`
        <button type="button"
          class="mc-date-card ${isOffDay ? "is-off" : ""} ${isSelected ? "selected" : ""}"
          data-ymd="${ymd}"
          ${isOffDay ? "disabled aria-disabled=\"true\"" : ""}>
          <span class="mc-date-dow">${i === 0 ? "Today" : escapeHtml(dayShort)}</span>
          <span class="mc-date-num">${escapeHtml(monthDay)}</span>
          <span class="mc-date-status">${isOffDay ? "Off day" : "Open"}</span>
        </button>
      `);
    }

    grid.innerHTML = daysHtml.join("");

    grid.querySelectorAll(".mc-date-card:not(:disabled)").forEach((btn) => {
      btn.addEventListener("click", () => {
        showBookingAlert("");
        selectedDateStr = btn.dataset.ymd;
        selectedSlot = null;
        renderDatePicker();
        setBookingStep(3);
        loadSlotsForSelectedDate();
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Step 3: Live Time Slot Grid
  // ---------------------------------------------------------------------------

  async function loadSlotsForSelectedDate() {
    if (!selectedDateStr || !selectedCounselorId) return;

    const loadingEl = document.getElementById("mc-slots-loading");
    const errorEl = document.getElementById("mc-slots-error");
    const emptyEl = document.getElementById("mc-slots-empty");
    const gridEl = document.getElementById("mc-slots-grid");
    const headingEl = document.getElementById("mc-slot-heading");
    const subheadingEl = document.getElementById("mc-slot-subheading");

    const counselorObj =
      selectedCounselorId === "any"
        ? null
        : counselors.find((c) => Number(c.id) === Number(selectedCounselorId));

    if (headingEl) {
      headingEl.textContent = counselorObj
        ? `Available Times — ${counselorObj.name}`
        : "Available Times — Any Available Counselor";
    }
    if (subheadingEl) {
      subheadingEl.textContent = `${selectedDateStr} · Shown in ${userTimezone}`;
    }

    loadingEl.style.display = "block";
    errorEl.style.display = "none";
    emptyEl.style.display = "none";
    gridEl.innerHTML = "";

    try {
      const res = await MindcareCampusAPI.getCounselorSlots(selectedCounselorId, selectedDateStr, userTimezone);
      loadingEl.style.display = "none";
      const slots = (res && res.slots) || [];

      if (slots.length === 0) {
        emptyEl.innerHTML = `
          <p style="margin:0 0 12px; color:var(--ink-soft);">No counseling slots are scheduled on this date.</p>
          <button type="button" class="btn btn-secondary btn-sm" id="mc-empty-pick-date">Choose Another Date</button>
        `;
        emptyEl.style.display = "block";
        document.getElementById("mc-empty-pick-date")?.addEventListener("click", () => setBookingStep(2));
        return;
      }

      const anyOpen = slots.some((s) => s.available);
      if (!anyOpen) {
        emptyEl.innerHTML = `<p style="margin:0 0 8px; color:var(--amber);">All slots on ${escapeHtml(selectedDateStr)} are currently booked or have already passed.</p>`;
        emptyEl.style.display = "block";
      }

      gridEl.innerHTML = slots
        .map((s) => {
          const isSel = selectedSlot && selectedSlot.start_time === s.start_time;
          return `
            <button type="button"
              class="mc-slot-btn ${s.available ? "is-available" : "is-booked"} ${isSel ? "selected" : ""}"
              data-start="${escapeHtml(s.start_time)}"
              data-end="${escapeHtml(s.end_time)}"
              data-local-start="${escapeHtml(s.local_start)}"
              data-local-end="${escapeHtml(s.local_end)}"
              ${!s.available ? "disabled aria-disabled=\"true\"" : ""}>
              <span class="mc-slot-time">${escapeHtml(formatReadableTime(s.local_start))}</span>
              <span class="mc-slot-sub">${s.available ? `${s.duration_minutes} min` : "Unavailable"}</span>
            </button>
          `;
        })
        .join("");

      gridEl.querySelectorAll(".mc-slot-btn.is-available").forEach((btn) => {
        btn.addEventListener("click", () => {
          showBookingAlert("");
          selectedSlot = {
            start_time: btn.dataset.start,
            end_time: btn.dataset.end,
            local_start: btn.dataset.localStart,
            local_end: btn.dataset.localEnd,
          };
          renderStep4Summary();
          setBookingStep(4);
        });
      });
    } catch (err) {
      loadingEl.style.display = "none";
      if (isUnauthorizedError(err)) {
        renderSessionExpiredCard(errorEl, loadSlotsForSelectedDate);
        return;
      }
      errorEl.innerHTML = `
        <p style="color:var(--brick); margin-bottom:12px;">${escapeHtml(err.friendlyMessage || "Unable to fetch time slots.")}</p>
        <button type="button" class="btn btn-secondary btn-sm" id="mc-retry-slots">↻ Retry</button>
      `;
      errorEl.style.display = "block";
      document.getElementById("mc-retry-slots")?.addEventListener("click", loadSlotsForSelectedDate);
    }
  }

  // ---------------------------------------------------------------------------
  // Step 4: Review & Atomic Confirmation
  // ---------------------------------------------------------------------------

  function renderStep4Summary() {
    const box = document.getElementById("mc-confirm-summary");
    if (!box || !selectedSlot) return;

    const counselorObj =
      selectedCounselorId === "any"
        ? null
        : counselors.find((c) => Number(c.id) === Number(selectedCounselorId));
    const { datePart, timeRange } = formatUtcTimeRange(selectedSlot.start_time, selectedSlot.end_time);

    box.innerHTML = `
      <div class="mc-summary-grid">
        <div>
          <span class="mc-summary-label">Counselor</span>
          <strong>${counselorObj ? escapeHtml(counselorObj.name) : "Any Available Counselor"}</strong>
          ${counselorObj ? `<div class="mc-summary-sub">${escapeHtml(counselorObj.specialization)}</div>` : ""}
        </div>
        <div>
          <span class="mc-summary-label">Date</span>
          <strong>${escapeHtml(datePart)}</strong>
        </div>
        <div>
          <span class="mc-summary-label">Time (${escapeHtml(userTimezone)})</span>
          <strong>${escapeHtml(timeRange)}</strong>
        </div>
        <div>
          <span class="mc-summary-label">Action</span>
          <strong>${rescheduleTarget ? `Reschedule #${rescheduleTarget.id}` : "New 1-on-1 Session"}</strong>
        </div>
      </div>
    `;

    const confirmBtn = document.getElementById("mc-confirm-booking-btn");
    if (confirmBtn) {
      confirmBtn.textContent = rescheduleTarget ? "Confirm Reschedule" : "Confirm Appointment";
    }
  }

  async function handleConfirmBooking() {
    if (!selectedSlot) return;
    const confirmBtn = document.getElementById("mc-confirm-booking-btn");
    const noteEl = document.getElementById("mc-booking-note");
    const noteText = noteEl ? noteEl.value.trim() : "";

    showBookingAlert("");
    const origText = confirmBtn.textContent;
    confirmBtn.disabled = true;
    confirmBtn.textContent = rescheduleTarget ? "Rescheduling..." : "Booking securely...";

    try {
      let bookedAppt;
      const isAny = selectedCounselorId === "any";
      const cidPayload = isAny ? null : Number(selectedCounselorId);

      if (rescheduleTarget) {
        const resp = await MindcareCampusAPI.rescheduleAppointment(rescheduleTarget.id, {
          counselor_id: cidPayload,
          any_available: isAny,
          start_time: selectedSlot.start_time,
          note: noteText || null,
          tz: userTimezone,
        });
        bookedAppt = resp.appointment || resp;
      } else {
        bookedAppt = await MindcareCampusAPI.bookAppointment({
          counselor_id: cidPayload,
          any_available: isAny,
          start_time: selectedSlot.start_time,
          note: noteText || null,
          stress_level_at_booking: activeStressTier,
          tz: userTimezone,
        });
      }

      const wasReschedule = Boolean(rescheduleTarget);
      clearRescheduleMode(false);
      if (noteEl) noteEl.value = "";
      renderConfirmationScreen(bookedAppt, wasReschedule);
      setBookingStep("confirmed");
      refreshUpcomingCountBadge();
    } catch (err) {
      if (isUnauthorizedError(err)) {
        openReauthModal(handleConfirmBooking);
      } else if (err.status === 409) {
        // Race condition or clash: show clear message and auto-refresh slot grid!
        showBookingAlert(err.friendlyMessage || "This slot was just booked. Please choose another.");
        selectedSlot = null;
        setBookingStep(3);
        loadSlotsForSelectedDate();
      } else {
        showBookingAlert(err.friendlyMessage || "Could not complete your booking. Please try again.");
      }
    } finally {
      confirmBtn.disabled = false;
      confirmBtn.textContent = origText;
    }
  }

  function renderConfirmationScreen(appt, wasReschedule) {
    const titleEl = document.getElementById("mc-confirmed-title");
    const subEl = document.getElementById("mc-confirmed-subtitle");
    const detailsEl = document.getElementById("mc-confirmed-details");

    if (titleEl) {
      titleEl.textContent = wasReschedule ? "Appointment Rescheduled!" : "Appointment Confirmed!";
    }
    if (subEl) {
      subEl.textContent = wasReschedule
        ? "Your previous session was cancelled and the new slot is locked in atomically."
        : "Your confidential campus counseling session has been reserved.";
    }

    const { datePart, timeRange } = formatUtcTimeRange(appt.start_time, appt.end_time);
    if (detailsEl) {
      detailsEl.innerHTML = `
        <div class="mc-summary-grid">
          <div>
            <span class="mc-summary-label">Booking Reference</span>
            <strong>#MC-${escapeHtml(appt.id)}</strong>
          </div>
          <div>
            <span class="mc-summary-label">Status</span>
            <span class="badge badge-higher">${escapeHtml(appt.status)}</span>
          </div>
          <div>
            <span class="mc-summary-label">Counselor</span>
            <strong>${escapeHtml(appt.counselor_name || "Campus Counselor")}</strong>
            ${appt.counselor_specialization ? `<div class="mc-summary-sub">${escapeHtml(appt.counselor_specialization)}</div>` : ""}
          </div>
          <div>
            <span class="mc-summary-label">Date &amp; Time (${escapeHtml(userTimezone)})</span>
            <strong>${escapeHtml(datePart)}</strong>
            <div class="mc-summary-sub">${escapeHtml(timeRange)}</div>
          </div>
        </div>
      `;
    }
  }

  // ---------------------------------------------------------------------------
  // My Appointments View + Cancel & Reschedule
  // ---------------------------------------------------------------------------

  async function refreshUpcomingCountBadge() {
    try {
      const data = await MindcareCampusAPI.getMyAppointments();
      const cnt = (data && data.upcoming) ? data.upcoming.length : 0;
      if (upcomingCountBadge) {
        upcomingCountBadge.textContent = String(cnt);
        upcomingCountBadge.style.display = cnt > 0 ? "inline-flex" : "none";
      }
    } catch {}
  }

  async function loadMyAppointments() {
    const loadingEl = document.getElementById("mc-appts-loading");
    const errorEl = document.getElementById("mc-appts-error");
    const contentEl = document.getElementById("mc-appts-content");
    const upcomingEl = document.getElementById("mc-upcoming-list");
    const pastEl = document.getElementById("mc-past-list");

    loadingEl.style.display = "block";
    errorEl.style.display = "none";
    contentEl.style.display = "none";

    if (typeof MindcareCampusAPI !== "undefined" && MindcareCampusAPI.hasToken && !MindcareCampusAPI.hasToken()) {
      loadingEl.style.display = "none";
      renderSessionExpiredCard(errorEl, loadMyAppointments);
      return;
    }

    try {
      const data = await MindcareCampusAPI.getMyAppointments();
      loadingEl.style.display = "none";
      contentEl.style.display = "block";

      const upcoming = (data && data.upcoming) || [];
      const past = (data && data.past) || [];

      if (upcomingCountBadge) {
        upcomingCountBadge.textContent = String(upcoming.length);
        upcomingCountBadge.style.display = upcoming.length > 0 ? "inline-flex" : "none";
      }

      if (upcoming.length === 0) {
        upcomingEl.innerHTML = `
          <div class="card empty-state" style="padding:28px; text-align:center;">
            <p style="margin:0 0 12px; color:var(--ink-soft);">You have no upcoming counseling appointments.</p>
            <button type="button" class="btn btn-primary btn-sm" id="mc-empty-book-now">Book a Session</button>
          </div>
        `;
        document.getElementById("mc-empty-book-now")?.addEventListener("click", () => {
          resetBookingFlow();
          switchTab("book");
        });
      } else {
        upcomingEl.innerHTML = upcoming.map((a) => renderAppointmentCard(a, true)).join("");
      }

      if (past.length === 0) {
        pastEl.innerHTML = `
          <div class="card" style="padding:20px; text-align:center; color:var(--ink-faint); font-size:0.88rem;">
            No past or cancelled appointments yet.
          </div>
        `;
      } else {
        pastEl.innerHTML = past.map((a) => renderAppointmentCard(a, false)).join("");
      }

      // Wire action buttons
      upcomingEl.querySelectorAll("[data-cancel-id]").forEach((btn) => {
        btn.addEventListener("click", () => openCancelConfirmModal(Number(btn.dataset.cancelId)));
      });
      upcomingEl.querySelectorAll("[data-reschedule-id]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const target = upcoming.find((x) => Number(x.id) === Number(btn.dataset.rescheduleId));
          if (target) startRescheduleFlow(target);
        });
      });
    } catch (err) {
      loadingEl.style.display = "none";
      if (isUnauthorizedError(err)) {
        renderSessionExpiredCard(errorEl, loadMyAppointments);
        return;
      }
      errorEl.innerHTML = `
        <p style="color:var(--brick); margin-bottom:12px;">${escapeHtml(err.friendlyMessage || "Unable to load appointments.")}</p>
        <button type="button" class="btn btn-secondary btn-sm" id="mc-retry-appts">↻ Retry</button>
      `;
      errorEl.style.display = "block";
      document.getElementById("mc-retry-appts")?.addEventListener("click", loadMyAppointments);
    }
  }

  function renderAppointmentCard(appt, isUpcoming) {
    const { datePart, timeRange } = formatUtcTimeRange(appt.start_time, appt.end_time);
    const statusMap = {
      BOOKED: "badge-higher",
      COMPLETED: "badge-neutral",
      CANCELLED: "badge-low",
      NO_SHOW: "badge-moderate",
    };
    const badgeClass = statusMap[appt.status] || "badge-neutral";

    return `
      <div class="card mc-appt-card">
        <div class="mc-appt-main">
          <div class="mc-appt-top">
            <span class="badge ${badgeClass}">${escapeHtml(appt.status)}</span>
            <span class="mc-appt-ref">#MC-${escapeHtml(appt.id)}</span>
          </div>
          <h3>${escapeHtml(appt.counselor_name || "Campus Counselor")}</h3>
          ${appt.counselor_specialization ? `<div class="mc-appt-spec">${escapeHtml(appt.counselor_specialization)}</div>` : ""}
          <div class="mc-appt-datetime">
            <span>📅 ${escapeHtml(datePart)}</span>
            <span>🕒 ${escapeHtml(timeRange)} (${escapeHtml(userTimezone)})</span>
          </div>
          ${appt.note ? `<div class="mc-appt-note">📝 "${escapeHtml(appt.note)}"</div>` : ""}
        </div>
        ${isUpcoming ? `
          <div class="mc-appt-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-reschedule-id="${appt.id}">Reschedule</button>
            <button type="button" class="btn btn-danger btn-sm" data-cancel-id="${appt.id}">Cancel</button>
          </div>
        ` : ""}
      </div>
    `;
  }

  function openCancelConfirmModal(apptId) {
    const existing = document.getElementById("mc-cancel-appt-modal");
    if (existing) existing.remove();

    const backdrop = document.createElement("div");
    backdrop.id = "mc-cancel-appt-modal";
    backdrop.className = "mc-modal-backdrop";
    backdrop.innerHTML = `
      <div class="mc-modal" role="dialog" aria-modal="true" aria-labelledby="mc-cancel-appt-title">
        <div class="mc-modal-header">
          <div class="icon-badge">${MC_ICONS.calendar || "📅"}</div>
          <h3 id="mc-cancel-appt-title">Cancel Appointment?</h3>
        </div>
        <p>Cancelling this appointment will immediately free the time slot for other students. You can always book a new session later.</p>
        <div class="mc-modal-actions">
          <button type="button" class="btn btn-secondary btn-sm" id="mc-cancel-keep-btn">Keep Appointment</button>
          <button type="button" class="btn btn-danger btn-sm" id="mc-cancel-confirm-btn">Yes, Cancel Session</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    requestAnimationFrame(() => backdrop.classList.add("active"));

    const closeModal = () => {
      backdrop.classList.remove("active");
      setTimeout(() => backdrop.remove(), 200);
    };

    backdrop.querySelector("#mc-cancel-keep-btn").addEventListener("click", closeModal);
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) closeModal();
    });

    backdrop.querySelector("#mc-cancel-confirm-btn").addEventListener("click", async function () {
      this.disabled = true;
      this.textContent = "Cancelling...";
      try {
        await MindcareCampusAPI.cancelAppointment(apptId);
        closeModal();
        loadMyAppointments();
      } catch (err) {
        this.disabled = false;
        this.textContent = "Yes, Cancel Session";
        if (isUnauthorizedError(err)) {
          closeModal();
          openReauthModal(loadMyAppointments);
        } else {
          alert(err.friendlyMessage || "Unable to cancel appointment.");
        }
      }
    });
  }

  function startRescheduleFlow(appt) {
    rescheduleTarget = appt;
    selectedCounselorId = appt.counselor_id;
    selectedDateStr = null;
    selectedSlot = null;

    const noteEl = document.getElementById("mc-booking-note");
    if (noteEl) noteEl.value = appt.note || "";

    const { datePart, timeRange } = formatUtcTimeRange(appt.start_time, appt.end_time);
    if (rescheduleSummary) {
      rescheduleSummary.textContent = `Moving #MC-${appt.id} (${appt.counselor_name} · ${datePart} ${timeRange}) to a new slot.`;
    }
    if (rescheduleBanner) rescheduleBanner.style.display = "flex";

    showBookingAlert("");
    renderCounselorsGrid();
    renderDatePicker();
    switchTab("book");
    setBookingStep(2);
  }

  function clearRescheduleMode(resetToStep1 = true) {
    rescheduleTarget = null;
    if (rescheduleBanner) rescheduleBanner.style.display = "none";
    if (resetToStep1) {
      resetBookingFlow();
    }
  }

  function resetBookingFlow() {
    selectedCounselorId = null;
    selectedDateStr = null;
    selectedSlot = null;
    showBookingAlert("");
    renderCounselorsGrid();
    setBookingStep(1);
  }

  // ---------------------------------------------------------------------------
  // Event Listeners
  // ---------------------------------------------------------------------------

  document.getElementById("mc-back-to-step1")?.addEventListener("click", () => {
    showBookingAlert("");
    setBookingStep(1);
  });
  document.getElementById("mc-back-to-step2")?.addEventListener("click", () => {
    showBookingAlert("");
    setBookingStep(2);
  });
  document.getElementById("mc-back-to-step3")?.addEventListener("click", () => {
    showBookingAlert("");
    setBookingStep(3);
  });
  document.getElementById("mc-step4-back-btn")?.addEventListener("click", () => {
    showBookingAlert("");
    setBookingStep(3);
  });
  document.getElementById("mc-refresh-slots-btn")?.addEventListener("click", loadSlotsForSelectedDate);
  document.getElementById("mc-confirm-booking-btn")?.addEventListener("click", handleConfirmBooking);
  document.getElementById("mc-goto-appointments-btn")?.addEventListener("click", () => switchTab("appointments"));
  document.getElementById("mc-book-another-btn")?.addEventListener("click", () => {
    resetBookingFlow();
    switchTab("book");
  });
  document.getElementById("mc-new-booking-shortcut")?.addEventListener("click", () => {
    resetBookingFlow();
    switchTab("book");
  });
  cancelRescheduleBtn?.addEventListener("click", () => {
    clearRescheduleMode(true);
    switchTab("appointments");
  });

  // ---------------------------------------------------------------------------
  // Initial Boot
  // ---------------------------------------------------------------------------

  initStressBanner();
  setBookingStep(1);
  loadCounselors();
  refreshUpcomingCountBadge();

  const urlParams = new URLSearchParams(window.location.search);
  if (urlParams.get("tab") === "appointments" || window.location.hash === "#appointments") {
    switchTab("appointments");
  }
});
