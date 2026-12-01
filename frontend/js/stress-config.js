/**
 * stress-config.js — Single source of truth for frontend stress thresholds,
 * emergency helpline contacts, and stress classification.
 */
(function (global) {
  const STRESS_CONFIG = {
    TIERS: {
      LOW: "LOW",
      MODERATE: "MODERATE",
      HIGH: "HIGH",
      CRITICAL: "CRITICAL",
    },
    SCORE_THRESHOLDS: {
      CRITICAL_MAX: 2.5, // score < 2.5 => CRITICAL
      HIGH_MAX: 4.0,     // score < 4.0 => HIGH
      MODERATE_MAX: 7.0, // score < 7.0 => MODERATE
    },
    LABEL_MAP: {
      low: "LOW",
      minimal: "LOW",
      medium: "MODERATE",
      moderate: "MODERATE",
      high: "HIGH",
      elevated: "HIGH",
      "very high": "CRITICAL",
      very_high: "CRITICAL",
      severe: "CRITICAL",
      critical: "CRITICAL",
    },
    EMERGENCY_CONTACTS: {
      teleManasPrimary: "14416",
      teleManasTollFree: "1800-891-4416",
      campusEmergencyPlaceholder: "+91-XXXX-XXXXXX (Campus 24/7 Wellness Helpline)",
    },
    DEFAULT_TIMEZONE: "Asia/Kolkata",
  };

  const TIER_RANK = { LOW: 0, MODERATE: 1, HIGH: 2, CRITICAL: 3 };

  function classifyStress(stressLabel, wellnessScore) {
    let tier = "LOW";
    if (stressLabel) {
      const normalized = String(stressLabel).trim().toLowerCase();
      if (STRESS_CONFIG.LABEL_MAP[normalized]) {
        tier = STRESS_CONFIG.LABEL_MAP[normalized];
      }
    }
    if (wellnessScore !== undefined && wellnessScore !== null && !isNaN(Number(wellnessScore))) {
      const score = Number(wellnessScore);
      let scoreTier = "LOW";
      if (score < STRESS_CONFIG.SCORE_THRESHOLDS.CRITICAL_MAX) {
        scoreTier = "CRITICAL";
      } else if (score < STRESS_CONFIG.SCORE_THRESHOLDS.HIGH_MAX) {
        scoreTier = "HIGH";
      } else if (score < STRESS_CONFIG.SCORE_THRESHOLDS.MODERATE_MAX) {
        scoreTier = "MODERATE";
      }
      if (TIER_RANK[scoreTier] > TIER_RANK[tier]) {
        tier = scoreTier;
      }
    }
    return tier;
  }

  function classifyFromAssessment(assessment) {
    if (!assessment) return "LOW";
    const formData = assessment.formData || {};
    const label = assessment.stress_level || formData.stress_level || null;
    const score = assessment.score !== undefined ? assessment.score : null;
    return classifyStress(label, score);
  }

  function isHighOrCritical(tier) {
    return tier === "HIGH" || tier === "CRITICAL";
  }

  function renderStressPromptHTML(tier, options = {}) {
    if (!isHighOrCritical(tier)) return "";
    const isCritical = tier === "CRITICAL";
    const esc = (s) =>
      String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");

    const bookingUrl = options.bookingUrl || `counseling.html?stress=${encodeURIComponent(tier)}`;

    return `
      <div class="mc-counseling-alert ${isCritical ? "is-critical" : "is-high"}" role="region" aria-label="Counseling Support Recommendation">
        ${isCritical ? `
          <div class="mc-critical-emergency-box">
            <div class="mc-critical-emergency-head">
              <span class="mc-emergency-pill">Immediate Support Available</span>
              <strong>If you are feeling overwhelmed or in distress right now, reach out immediately:</strong>
            </div>
            <div class="mc-emergency-contacts-row">
              <a href="tel:${esc(STRESS_CONFIG.EMERGENCY_CONTACTS.teleManasPrimary)}" class="mc-emergency-chip">
                📞 Tele-MANAS: <strong>${esc(STRESS_CONFIG.EMERGENCY_CONTACTS.teleManasPrimary)}</strong>
              </a>
              <a href="tel:18008914416" class="mc-emergency-chip">
                📞 Toll-Free: <strong>${esc(STRESS_CONFIG.EMERGENCY_CONTACTS.teleManasTollFree)}</strong>
              </a>
              <span class="mc-emergency-chip is-campus">
                🏫 Campus Emergency: <strong>${esc(STRESS_CONFIG.EMERGENCY_CONTACTS.campusEmergencyPlaceholder)}</strong>
              </span>
            </div>
          </div>
        ` : ""}
        <div class="mc-counseling-alert-main">
          <div class="mc-counseling-alert-icon" aria-hidden="true">🌿</div>
          <div class="mc-counseling-alert-copy">
            <h3>Your stress level seems high. Talking to a counselor can help.</h3>
            <p>Confidential, supportive 1-on-1 sessions with campus counselors are available. Pick a time that fits your schedule.</p>
          </div>
          <div class="mc-counseling-alert-actions">
            <a href="${esc(bookingUrl)}" class="btn btn-primary btn-sm">Book Appointment</a>
          </div>
        </div>
      </div>
    `;
  }

  global.MINDCARE_CAMPUS_STRESS_CONFIG = STRESS_CONFIG;
  global.MindcareCampusStress = {
    CONFIG: STRESS_CONFIG,
    classifyStress,
    classifyFromAssessment,
    isHighOrCritical,
    renderStressPromptHTML,
  };
})(typeof window !== "undefined" ? window : globalThis);
