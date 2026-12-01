/**
 * api.js — central API configuration and fetch helpers.
 * Every call to the FastAPI backend goes through here so the base URL
 * only ever needs to be changed in one place.
 */

const API_BASE_URL = (() => {
  if (typeof window !== "undefined") {
    // 1. Explicit global overrides
    if (window.__MINDCARE_CAMPUS_API_BASE__) return window.__MINDCARE_CAMPUS_API_BASE__.replace(/\/+$/, "");
    if (window.API_BASE_URL) return window.API_BASE_URL.replace(/\/+$/, "");
    if (window.MINDCARE_CAMPUS_CONFIG && window.MINDCARE_CAMPUS_CONFIG.API_BASE_URL) return window.MINDCARE_CAMPUS_CONFIG.API_BASE_URL.replace(/\/+$/, "");

    // 2. Runtime browser override (for quick testing/verification in production console)
    try {
      const runtimeOverride = localStorage.getItem("MINDCARE_API_BASE");
      if (runtimeOverride) return runtimeOverride.replace(/\/+$/, "");
    } catch {}

    // 3. Localhost development fallback
    const host = window.location.hostname;
    if (host === "127.0.0.1" || host === "localhost" || host === "") {
      return "http://127.0.0.1:8000";
    }

    // 4. Production default: same-origin relative path (if served behind reverse proxy or co-located)
    return "";
  }
  return "http://127.0.0.1:8000";
})();

const MindcareCampusAPI = (() => {
  const TOKEN_KEY = "mindcare_token";

  function getToken() {
    return localStorage.getItem(TOKEN_KEY) || sessionStorage.getItem(TOKEN_KEY) || null;
  }

  function setToken(token, remember = true) {
    if (token) {
      if (remember) {
        localStorage.setItem(TOKEN_KEY, token);
        sessionStorage.removeItem(TOKEN_KEY);
      } else {
        sessionStorage.setItem(TOKEN_KEY, token);
        localStorage.removeItem(TOKEN_KEY);
      }
    } else {
      localStorage.removeItem(TOKEN_KEY);
      sessionStorage.removeItem(TOKEN_KEY);
    }
  }

  function clearToken() {
    localStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(TOKEN_KEY);
  }

  function getAuthHeaders(includeJson = true) {
    const headers = {};
    if (includeJson) headers["Content-Type"] = "application/json";
    const token = getToken();
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    return headers;
  }

  /**
   * Generic POST helper with consistent, user-friendly error handling and cold-start tolerance.
   */
  async function post(path, body) {
    let response;
    const isLocal = typeof window !== "undefined" && (window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost");
    const controller = (typeof AbortController !== "undefined") ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 45000) : null;

    try {
      response = await fetch(`${API_BASE_URL}${path}`, {
        method: "POST",
        headers: getAuthHeaders(true),
        body: JSON.stringify(body),
        signal: controller ? controller.signal : undefined,
      });
    } catch (networkError) {
      if (timeoutId) clearTimeout(timeoutId);
      const isTimeout = networkError && (networkError.name === "AbortError" || networkError.code === 20);
      const err = new Error(isTimeout ? "timeout_error" : "network_error");
      if (isTimeout) {
        err.friendlyMessage = isLocal
          ? "Request timed out waiting for local backend (http://127.0.0.1:8000). Please check server logs."
          : "The server took too long to respond. The cloud service may still be waking up. Please try again in a moment.";
      } else {
        err.friendlyMessage = isLocal
          ? "Unable to connect to the backend server. Please verify FastAPI is running on port 8000."
          : "Unable to reach the Mindcare Campus cloud server. The service might be waking up or experiencing network connectivity issues. Please try again.";
      }
      throw err;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }

    if (response.status === 401) {
      const errData = await response.json().catch(() => ({}));
      const err = new Error("auth_error");
      err.status = 401;
      err.friendlyMessage = errData.detail || "Incorrect email or password. Please verify your credentials and try again.";
      throw err;
    }

    if (response.status === 400) {
      const errData = await response.json().catch(() => ({}));
      const err = new Error("bad_request");
      err.status = 400;
      err.friendlyMessage = errData.detail || "Invalid request. Please check the information provided.";
      throw err;
    }

    if (response.status === 403) {
      const errData = await response.json().catch(() => ({}));
      const err = new Error("forbidden");
      err.status = 403;
      err.friendlyMessage = errData.detail || "Your account has been suspended or access is denied. Please contact support.";
      throw err;
    }

    if (response.status === 422) {
      const errData = await response.json().catch(() => ({}));
      let detailMsg = "Please verify your input fields.";
      if (errData && errData.detail) {
        if (typeof errData.detail === "string") {
          detailMsg = errData.detail;
        } else if (Array.isArray(errData.detail) && errData.detail.length > 0) {
          detailMsg = errData.detail[0].msg || detailMsg;
        }
      }
      const err = new Error("validation_error");
      err.status = 422;
      err.friendlyMessage = detailMsg;
      throw err;
    }

    if (response.status === 429) {
      const err = new Error("rate_limited");
      err.status = 429;
      err.friendlyMessage = "Too many attempts. Please wait a moment before trying again.";
      throw err;
    }

    if (response.status === 503) {
      const errData = await response.json().catch(() => ({}));
      const err = new Error("service_unavailable");
      err.status = 503;
      err.friendlyMessage = errData.detail || "The service is temporarily unavailable. Please try again in a few moments.";
      throw err;
    }

    if (response.status >= 500) {
      const errData = await response.json().catch(() => ({}));
      const err = new Error("server_error");
      err.status = response.status;
      err.friendlyMessage = errData.detail || "The server encountered an error while processing your request. Please try again shortly.";
      throw err;
    }

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      const err = new Error("request_failed");
      err.status = response.status;
      err.friendlyMessage = errData.detail || "Something went wrong. Please try again.";
      throw err;
    }

    return response.json();
  }

  /**
   * POST helper with configurable timeout for operations that may take longer
   * (e.g. forgot-password which involves cold-start + DB + SMTP delivery).
   */
  async function postWithTimeout(path, body, timeoutMs) {
    let response;
    const isLocal = typeof window !== "undefined" && (window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost");
    const controller = (typeof AbortController !== "undefined") ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs || 45000) : null;

    try {
      response = await fetch(`${API_BASE_URL}${path}`, {
        method: "POST",
        headers: getAuthHeaders(true),
        body: JSON.stringify(body),
        signal: controller ? controller.signal : undefined,
      });
    } catch (networkError) {
      if (timeoutId) clearTimeout(timeoutId);
      const isTimeout = networkError && (networkError.name === "AbortError" || networkError.code === 20);
      const err = new Error(isTimeout ? "timeout_error" : "network_error");
      if (isTimeout) {
        err.friendlyMessage = isLocal
          ? "Request timed out waiting for local backend (http://127.0.0.1:8000). Please check server logs."
          : "The server took too long to respond. The cloud service may still be waking up. Please try again in a moment.";
      } else {
        err.friendlyMessage = isLocal
          ? "Unable to connect to the backend server. Please verify FastAPI is running on port 8000."
          : "Unable to reach the Mindcare Campus cloud server. The service might be waking up or experiencing network connectivity issues. Please try again.";
      }
      throw err;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }

    if (response.status === 429) {
      const err = new Error("rate_limited");
      err.status = 429;
      err.friendlyMessage = "Too many attempts. Please wait a few minutes before trying again.";
      throw err;
    }

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      const err = new Error("request_failed");
      err.status = response.status;
      err.friendlyMessage = errData.detail || "Something went wrong. Please try again.";
      throw err;
    }

    return response.json();
  }


  /**
   * Generic GET helper with authentication headers.
   */
  async function get(path) {
    let response;
    try {
      response = await fetch(`${API_BASE_URL}${path}`, {
        method: "GET",
        headers: getAuthHeaders(false),
      });
    } catch (networkError) {
      const err = new Error("network_error");
      err.friendlyMessage = "Unable to connect to the backend server.";
      throw err;
    }

    if (response.status === 401) {
      const err = new Error("unauthorized");
      err.status = 401;
      err.friendlyMessage = "Session expired or invalid. Please log in again.";
      throw err;
    }

    if (response.status === 403) {
      const err = new Error("forbidden");
      err.status = 403;
      err.friendlyMessage = "Access denied.";
      throw err;
    }

    if (response.status === 404) {
      const err = new Error("not_found");
      err.status = 404;
      err.friendlyMessage = "Requested record not found.";
      throw err;
    }

    if (!response.ok) {
      const err = new Error("request_failed");
      err.status = response.status;
      err.friendlyMessage = "Failed to load data from server.";
      throw err;
    }

    return response.json();
  }

  /**
   * Generic PATCH helper with authentication and JSON headers.
   */
  async function patch(path, body) {
    let response;
    try {
      response = await fetch(`${API_BASE_URL}${path}`, {
        method: "PATCH",
        headers: getAuthHeaders(true),
        body: JSON.stringify(body),
      });
    } catch (networkError) {
      const err = new Error("network_error");
      err.friendlyMessage = "Unable to connect to the backend server.";
      throw err;
    }

    if (response.status === 401) {
      const err = new Error("unauthorized");
      err.status = 401;
      err.friendlyMessage = "Session expired or invalid. Please log in again.";
      throw err;
    }

    if (response.status === 403) {
      const err = new Error("forbidden");
      err.status = 403;
      err.friendlyMessage = "Access denied.";
      throw err;
    }

    if (response.status === 404) {
      const err = new Error("not_found");
      err.status = 404;
      err.friendlyMessage = "Requested record not found.";
      throw err;
    }

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      const err = new Error("request_failed");
      err.status = response.status;
      err.friendlyMessage = errData.detail || "Failed to update record on server.";
      throw err;
    }

    return response.json();
  }

  /**
   * Generic DELETE helper with authentication headers.
   */
  async function del(path) {
    let response;
    try {
      response = await fetch(`${API_BASE_URL}${path}`, {
        method: "DELETE",
        headers: getAuthHeaders(false),
      });
    } catch (networkError) {
      const err = new Error("network_error");
      err.friendlyMessage = "Unable to connect to the backend server.";
      throw err;
    }

    if (response.status === 401) {
      const err = new Error("unauthorized");
      err.status = 401;
      err.friendlyMessage = "Session expired or invalid. Please log in again.";
      throw err;
    }

    if (response.status === 403) {
      const err = new Error("forbidden");
      err.status = 403;
      err.friendlyMessage = "Access denied.";
      throw err;
    }

    if (response.status === 404) {
      const err = new Error("not_found");
      err.status = 404;
      err.friendlyMessage = "Requested record not found.";
      throw err;
    }

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      const err = new Error("request_failed");
      err.status = response.status;
      err.friendlyMessage = errData.detail || "Failed to delete record on server.";
      throw err;
    }

    return response.json();
  }

  // ---------------------------------------------------------------------------
  // Authentication APIs
  // ---------------------------------------------------------------------------

  async function register({ name, email, password }) {
    const data = await post("/auth/register", { name, email, password });
    if (data.access_token) {
      setToken(data.access_token);
    }
    return data;
  }

  async function login({ email, password, remember = true }) {
    const data = await post("/auth/login", { email, password });
    if (data.access_token) {
      setToken(data.access_token, remember);
    }
    return data;
  }

  function getMe() {
    return get("/auth/me");
  }

  function forgotPassword(email) {
    // Forgot-password needs extra time: cold-start + DB + SMTP email delivery
    return postWithTimeout("/auth/forgot-password", { email }, 90000);
  }

  function testEmail(email) {
    return post("/test-email", { email });
  }

  function verifyResetToken(token) {
    return get(`/auth/verify-reset-token?token=${encodeURIComponent(token)}`);
  }

  function resetPassword({ token, new_password }) {
    return post("/auth/reset-password", { token, new_password });
  }

  // ---------------------------------------------------------------------------
  // Assessment & ML APIs (Database-backed)
  // ---------------------------------------------------------------------------

  function formatAssessmentPayload(formData) {
    return {
      age: Number(formData.age),
      gender: formData.gender,
      country: formData.country,
      academic_level: formData.academic_level,
      most_used_platform: formData.most_used_platform,
      purpose_of_use: formData.purpose_of_use,
      avg_daily_usage_hours: Number(formData.avg_daily_usage_hours),
      daily_unlocks: Number(formData.daily_unlocks),
      study_hours: Number(formData.study_hours),
      physical_activity_hours: Number(formData.physical_activity_hours),
      sleep_hours_per_night: Number(formData.sleep_hours_per_night),
      stress_level: formData.stress_level,
    };
  }

  /**
   * Evaluates ML prediction model and persists assessment in MySQL database.
   */
  function createAssessment(formData) {
    const payload = formatAssessmentPayload(formData);
    return post("/assessments", payload);
  }

  /**
   * Retrieves all previous assessments for current user from MySQL database.
   */
  function getAssessments() {
    return get("/assessments");
  }

  /**
   * Retrieves single assessment by ID from MySQL database.
   */
  function getAssessmentById(id) {
    return get(`/assessments/${id}`);
  }

  /**
   * Downloads official PDF assessment report generated from stored MySQL data.
   */
  async function downloadAssessmentReport(id) {
    let response;
    try {
      response = await fetch(`${API_BASE_URL}/assessments/${id}/report`, {
        method: "GET",
        headers: getAuthHeaders(false),
      });
    } catch (networkError) {
      const err = new Error("network_error");
      err.friendlyMessage = "Unable to connect to the report generation server.";
      throw err;
    }

    if (!response.ok) {
      const err = new Error("report_generation_error");
      err.friendlyMessage = "Unable to generate the report from the database.";
      throw err;
    }

    return response.blob();
  }

  /**
   * Direct prediction endpoint (without requiring DB user session).
   */
  function predict(formData) {
    const payload = formatAssessmentPayload(formData);
    return post("/predict", payload);
  }

  function chat(message, history, context) {
    return post("/chat", {
      message,
      history: history || [],
      context: context || null,
    });
  }

  /**
   * High-speed streaming chat helper using Server-Sent Events (SSE).
   * Progressively calls callbacks.onChunk(chunk, accumulatedText) as tokens arrive.
   */
  async function chatStream(message, history, context, callbacks = {}) {
    const { onChunk, onDone, onError, signal } = callbacks;
    const isLocal = typeof window !== "undefined" && (window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost");

    const controller = (typeof AbortController !== "undefined" && !signal) ? new AbortController() : null;
    const activeSignal = signal || (controller ? controller.signal : undefined);
    const timeoutId = controller ? setTimeout(() => controller.abort(), 28000) : null;

    try {
      const response = await fetch(`${API_BASE_URL}/chat/stream`, {
        method: "POST",
        headers: getAuthHeaders(true),
        body: JSON.stringify({
          message,
          history: history || [],
          context: context || null,
          stream: true,
        }),
        signal: activeSignal,
      });

      if (timeoutId) clearTimeout(timeoutId);

      if (!response.ok) {
        // Fallback to standard /chat if /chat/stream returns non-OK
        try {
          const fallbackData = await post("/chat", {
            message,
            history: history || [],
            context: context || null,
          });
          const text = fallbackData.response || "";
          if (onChunk && text) onChunk(text, text);
          if (onDone) onDone(text);
          return text;
        } catch (fallbackErr) {}

        if (response.status === 429) {
          const err = new Error("rate_limited");
          err.friendlyMessage = "Mindcare Campus is receiving high traffic right now. Please wait a moment and try again.";
          throw err;
        }
        const err = new Error(`server_error_${response.status}`);
        err.friendlyMessage = "Mindcare Campus is temporarily unavailable. Please try again in a moment.";
        throw err;
      }

      if (!response.body || typeof response.body.getReader !== "function") {
        const data = await response.json();
        const text = data.response || "";
        if (onChunk && text) onChunk(text, text);
        if (onDone) onDone(text);
        return text;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      let accumulatedText = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n\n");
        buffer = lines.pop();

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const jsonStr = trimmed.slice(5).trim();
          if (!jsonStr) continue;

          try {
            const parsed = JSON.parse(jsonStr);
            if (parsed.error) {
              const err = new Error("stream_error");
              err.friendlyMessage = parsed.error;
              throw err;
            }
            if (parsed.chunk) {
              accumulatedText += parsed.chunk;
              if (onChunk) onChunk(parsed.chunk, accumulatedText);
            }
            if (parsed.done) {
              const finalTxt = accumulatedText || parsed.full_text || "";
              if (onDone) onDone(finalTxt);
              return finalTxt;
            }
          } catch (e) {
            if (e.friendlyMessage) throw e;
          }
        }
      }

      if (onDone) onDone(accumulatedText);
      return accumulatedText;
    } catch (networkError) {
      if (timeoutId) clearTimeout(timeoutId);
      if (networkError && networkError.name === "AbortError") {
        if (signal && signal.aborted) {
          return "";
        }
        const err = new Error("timeout_error");
        err.friendlyMessage = isLocal
          ? "Request timed out waiting for local backend (http://127.0.0.1:8000)."
          : "Mindcare Campus is taking longer than expected. Please try again.";
        if (onError) onError(err);
        throw err;
      }

      // If streaming encountered an unexpected error before delivering any tokens, try non-streaming fallback
      if (!activeSignal || !activeSignal.aborted) {
        try {
          const fallbackData = await post("/chat", {
            message,
            history: history || [],
            context: context || null,
          });
          const text = fallbackData.response || "";
          if (text) {
            if (onChunk) onChunk(text, text);
            if (onDone) onDone(text);
            return text;
          }
        } catch (fbErr) {}
      }

      if (networkError.friendlyMessage) {
        if (onError) onError(networkError);
        throw networkError;
      }
      const err = new Error("network_error");
      err.friendlyMessage = isLocal
        ? "Unable to connect to the backend server. Please verify FastAPI is running on port 8000."
        : "Mindcare Campus is temporarily unreachable. The cloud service may still be waking up. Please try again.";
      if (onError) onError(err);
      throw err;
    }
  }

  function reflectJournal(title, content) {
    return post("/journal/reflect", {
      title: title || "",
      content,
    });
  }

  async function downloadReportPDF(reportData) {
    let response;
    try {
      response = await fetch(`${API_BASE_URL}/report/pdf`, {
        method: "POST",
        headers: getAuthHeaders(true),
        body: JSON.stringify(reportData),
      });
    } catch (networkError) {
      const err = new Error("network_error");
      err.friendlyMessage = "Unable to connect to the report generation server.";
      throw err;
    }

    if (!response.ok) {
      const err = new Error("report_generation_error");
      err.friendlyMessage = "Unable to generate the report.";
      throw err;
    }

    return response.blob();
  }

  // ---------------------------------------------------------------------------
  // Central Data Sync API
  // ---------------------------------------------------------------------------

  function syncUserData() {
    return get("/user/data-sync");
  }

  // ---------------------------------------------------------------------------
  // Mood Check-In APIs
  // ---------------------------------------------------------------------------

  function createMood(moodData) {
    return post("/moods", {
      date: moodData.date || null,
      mood: Number(moodData.mood || 3),
      label: moodData.label || null,
      emoji: moodData.emoji || null,
      note: moodData.note || "",
      is_voice_entry: Boolean(moodData.isVoiceEntry),
      transcript: moodData.transcript || null,
      text_sentiment_score: moodData.textSentimentScore !== null && moodData.textSentimentScore !== undefined ? Number(moodData.textSentimentScore) : null,
      vocal_tone_score: moodData.vocalToneScore !== null && moodData.vocalToneScore !== undefined ? Number(moodData.vocalToneScore) : null,
      blended_mood_score: moodData.blendedMoodScore !== null && moodData.blendedMoodScore !== undefined ? Number(moodData.blendedMoodScore) : null,
      vocal_metrics: moodData.vocalMetrics || null,
    });
  }

  function getMoods() {
    return get("/moods");
  }

  function deleteMood(moodId) {
    const idNum = String(moodId).replace(/^m_/, "");
    return del(`/moods/${idNum}`);
  }

  // ---------------------------------------------------------------------------
  // Journal APIs
  // ---------------------------------------------------------------------------

  function createJournal(journalData) {
    return post("/journals", {
      title: journalData.title || "Untitled Reflection",
      content: journalData.content || "",
      date_str: journalData.dateStr || null,
      ai_reflection: journalData.aiReflection || null,
    });
  }

  function getJournals() {
    return get("/journals");
  }

  function getJournalById(id) {
    const idNum = String(id).replace(/^j_/, "");
    return get(`/journals/${idNum}`);
  }

  function deleteJournal(id) {
    const idNum = String(id).replace(/^j_/, "");
    return del(`/journals/${idNum}`);
  }

  // ---------------------------------------------------------------------------
  // Wellness Goals APIs
  // ---------------------------------------------------------------------------

  function createGoal(goalData) {
    return post("/goals", {
      title: goalData.title,
      category: goalData.category || "General",
      status: goalData.status || "in_progress",
    });
  }

  function getGoals() {
    return get("/goals");
  }

  function updateGoalStatus(goalId, status) {
    const idNum = String(goalId).replace(/^g_/, "");
    return patch(`/goals/${idNum}/status`, { status });
  }

  function deleteGoal(goalId) {
    const idNum = String(goalId).replace(/^g_/, "");
    return del(`/goals/${idNum}`);
  }

  // ---------------------------------------------------------------------------
  // Campus Counselor Appointment Booking APIs
  // ---------------------------------------------------------------------------

  function getCounselors() {
    return get("/counselors");
  }

  function getCounselorSlots(counselorId, dateStr, tz = "Asia/Kolkata") {
    const idSeg = counselorId === null || counselorId === undefined ? "any" : String(counselorId);
    const params = new URLSearchParams({ date: dateStr, tz: tz || "Asia/Kolkata" });
    return get(`/counselors/${encodeURIComponent(idSeg)}/slots?${params.toString()}`);
  }

  function bookAppointment({ counselor_id = null, any_available = false, start_time, note = null, stress_level_at_booking = null, tz = "Asia/Kolkata" }) {
    return post("/appointments", {
      counselor_id,
      any_available,
      start_time,
      note,
      stress_level_at_booking,
      tz,
    });
  }

  function getMyAppointments() {
    return get("/appointments/me");
  }

  function cancelAppointment(appointmentId) {
    return patch(`/appointments/${encodeURIComponent(appointmentId)}/cancel`, {});
  }

  function rescheduleAppointment(appointmentId, { counselor_id = null, any_available = false, start_time, note = null, tz = "Asia/Kolkata" }) {
    return patch(`/appointments/${encodeURIComponent(appointmentId)}/reschedule`, {
      counselor_id,
      any_available,
      start_time,
      note,
      tz,
    });
  }

  // ---------------------------------------------------------------------------
  // Admin Dashboard APIs (Admin-Only)
  // ---------------------------------------------------------------------------

  function getAdminStats() {
    return get("/admin/stats");
  }

  function getAdminUsers({ q, role, status, limit = 50, offset = 0 } = {}) {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (role) params.set("role", role);
    if (status) params.set("status_filter", status);
    params.set("limit", limit);
    params.set("offset", offset);
    return get(`/admin/users?${params.toString()}`);
  }

  function getAdminUserDetail(userId) {
    return get(`/admin/users/${userId}`);
  }

  function getAdminAssessments({ q, category, limit = 50, offset = 0 } = {}) {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (category) params.set("category", category);
    params.set("limit", limit);
    params.set("offset", offset);
    return get(`/admin/assessments?${params.toString()}`);
  }

  async function downloadAdminUsersCSV() {
    let response;
    try {
      response = await fetch(`${API_BASE_URL}/admin/export/users`, {
        method: "GET",
        headers: getAuthHeaders(false),
      });
    } catch (networkError) {
      const err = new Error("network_error");
      err.friendlyMessage = "Unable to connect to the backend server.";
      throw err;
    }
    if (!response.ok) {
      const err = new Error("export_failed");
      err.friendlyMessage = "Failed to download users CSV export.";
      throw err;
    }
    return response.blob();
  }

  async function downloadAdminAssessmentsCSV() {
    let response;
    try {
      response = await fetch(`${API_BASE_URL}/admin/export/assessments`, {
        method: "GET",
        headers: getAuthHeaders(false),
      });
    } catch (networkError) {
      const err = new Error("network_error");
      err.friendlyMessage = "Unable to connect to the backend server.";
      throw err;
    }
    if (!response.ok) {
      const err = new Error("export_failed");
      err.friendlyMessage = "Failed to download assessments CSV export.";
      throw err;
    }
    return response.blob();
  }

  /**
   * Quick health check to pre-warm the backend and verify connectivity.
   * Returns health data or null on failure (never throws).
   */
  async function healthCheck() {
    try {
      const response = await fetch(`${API_BASE_URL}/health`, {
        method: "GET",
        headers: { "Accept": "application/json" },
      });
      if (response.ok) return response.json();
      return null;
    } catch {
      return null;
    }
  }

  return {
    API_BASE_URL,
    healthCheck,
    getToken,
    hasToken: () => Boolean(getToken()),
    setToken,
    clearToken,
    register,
    login,
    getMe,
    forgotPassword,
    testEmail,
    verifyResetToken,
    resetPassword,
    createAssessment,
    getAssessments,
    getAssessmentById,
    downloadAssessmentReport,
    predict,
    chat,
    chatStream,
    reflectJournal,
    downloadReportPDF,
    syncUserData,
    createMood,
    getMoods,
    deleteMood,
    createJournal,
    getJournals,
    getJournalById,
    deleteJournal,
    createGoal,
    getGoals,
    updateGoalStatus,
    deleteGoal,
    getCounselors,
    getCounselorSlots,
    bookAppointment,
    getMyAppointments,
    cancelAppointment,
    rescheduleAppointment,
    getAdminStats,
    getAdminUsers,
    getAdminUserDetail,
    getAdminAssessments,
    downloadAdminUsersCSV,
    downloadAdminAssessmentsCSV,
  };
})();

