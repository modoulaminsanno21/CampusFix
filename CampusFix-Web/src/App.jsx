import { useCallback, useEffect, useMemo, useState } from "react";
import {
  API_BASE_URL,
  assignTechnician,
  clearAuthToken,
  createRequest,
  fetchCurrentUser,
  fetchHealth,
  fetchRequestLogs,
  fetchRequests,
  fetchRooms,
  fetchTechnicians,
  getAuthToken,
  loginAccount,
  registerAccount,
  setUnauthorizedHandler,
  updateRequestStatus,
  uploadRequestAttachment,
  verifyEmailCode,
} from "./api";

const SESSION_KEY = "campusfix_auth_user";

const INITIAL_FILTERS = {
  request_status: "",
  priority: "",
  room_code: "",
};

const INITIAL_FORM = {
  room_id: "",
  title: "",
  category: "plumbing",
  priority: "medium",
  description: "",
};

const TECH_WORKFLOW_ACTIONS = [
  { status: "in_progress", label: "Start / In Progress", className: "wf-btn" },
  { status: "resolved", label: "Mark Resolved", className: "wf-btn resolve" },
  { status: "closed", label: "Close Ticket", className: "wf-btn" },
  { status: "open", label: "Reopen", className: "wf-btn" },
];

function loadSavedUser() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function buildAttachmentUrl(fileUrl) {
  if (!fileUrl) return "";
  if (fileUrl.startsWith("http://") || fileUrl.startsWith("https://")) {
    return fileUrl;
  }
  return `${API_BASE_URL}${fileUrl}`;
}

export default function App() {
  const [currentUser, setCurrentUser] = useState(loadSavedUser);
  const isTechnician = ["technician", "admin"].includes(
    (currentUser?.role || "").toLowerCase()
  );

  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authView, setAuthView] = useState("login"); // "login" | "register" | "verify"
  const [authLoading, setAuthLoading] = useState(false);

  const [loginForm, setLoginForm] = useState({ email: "", password: "" });
  const [registerForm, setRegisterForm] = useState({
    full_name: "",
    email: "",
    password: "",
    role: "student",
  });
  const [verifyForm, setVerifyForm] = useState({ email: "", code: "" });
  const [devCodeHint, setDevCodeHint] = useState("");

  // Student/Staff tabs: "my_reports" | "report" | "rooms"
  // Technician/Admin tabs: "queue" | "rooms"
  const [activeTab, setActiveTab] = useState("my_reports");
  const [searchQuery, setSearchQuery] = useState("");
  const [apiOnline, setApiOnline] = useState(false);

  const [rooms, setRooms] = useState([]);
  const [requests, setRequests] = useState([]);
  const [technicians, setTechnicians] = useState([]);
  const [assignTechByTicket, setAssignTechByTicket] = useState({});
  const [filters, setFilters] = useState(INITIAL_FILTERS);
  const [form, setForm] = useState(INITIAL_FORM);
  const [photoFile, setPhotoFile] = useState(null);
  const [photoInputKey, setPhotoInputKey] = useState(0);

  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [busyRequestId, setBusyRequestId] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [statusDrafts, setStatusDrafts] = useState({});
  const [assignDrafts, setAssignDrafts] = useState({});
  const [logsByRequest, setLogsByRequest] = useState({});

  const saveUser = useCallback((user) => {
    setCurrentUser(user);
    try {
      if (user) {
        localStorage.setItem(SESSION_KEY, JSON.stringify(user));
      } else {
        localStorage.removeItem(SESSION_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }, []);

  const openAuth = useCallback((view = "login", message = "") => {
    setError(message || "");
    setNotice("");
    setAuthView(view);
    setAuthModalOpen(true);
  }, []);

  function closeAuth() {
    setAuthModalOpen(false);
    setAuthLoading(false);
  }

  useEffect(() => {
    setUnauthorizedHandler(() => {
      clearAuthToken();
      saveUser(null);
      openAuth("login", "Your session expired. Please log in again.");
    });
    return () => setUnauthorizedHandler(null);
  }, [openAuth, saveUser]);

  async function loadRequestTimeline(requestId, forceOpen = true) {
    setLogsByRequest((prev) => {
      const current = prev[requestId] || { open: false, loading: false, items: [] };
      const nextOpen = forceOpen ? true : !current.open;
      return {
        ...prev,
        [requestId]: {
          ...current,
          open: nextOpen,
          loading: nextOpen,
        },
      };
    });

    try {
      const data = await fetchRequestLogs(requestId);
      const items = Array.isArray(data?.logs) ? data.logs : [];
      setLogsByRequest((prev) => ({
        ...prev,
        [requestId]: {
          open: true,
          loading: false,
          items,
        },
      }));
    } catch (err) {
      setLogsByRequest((prev) => ({
        ...prev,
        [requestId]: {
          open: true,
          loading: false,
          items: [],
          error: err?.message || "Unable to load work-log history.",
        },
      }));
    }
  }

  async function handleToggleTimeline(requestId) {
    const current = logsByRequest[requestId];
    if (current?.open) {
      setLogsByRequest((prev) => ({
        ...prev,
        [requestId]: { ...current, open: false },
      }));
      return;
    }
    await loadRequestTimeline(requestId, true);
  }

  const loadAuthenticatedData = useCallback(async (user, activeFilters = INITIAL_FILTERS) => {
    if (!user?.user_id) return;
    setLoading(true);
    setError("");
    try {
      const userRole = (user.role || "").toLowerCase();
      const reqQuery =
        userRole === "technician" || userRole === "admin"
          ? { ...activeFilters }
          : { ...activeFilters, user_id: user.user_id };

      const [healthData, roomsData, requestsData] = await Promise.all([
        fetchHealth(),
        fetchRooms(),
        fetchRequests(reqQuery),
      ]);

      setApiOnline(healthData?.status === "ok" || Boolean(healthData));

      const roomList = Array.isArray(roomsData) ? roomsData : [];
      setRooms(roomList);
      setForm((prev) => ({
        ...prev,
        room_id: prev.room_id || (roomList[0] ? String(roomList[0].room_id) : ""),
      }));

      const reqList = Array.isArray(requestsData) ? requestsData : [];
      setRequests(reqList);

      const actorId = String(user.user_id);

      setStatusDrafts((prev) => {
        const next = { ...prev };
        for (const r of reqList) {
          next[r.request_id] = {
            status: r.status || "open",
            actor_id: actorId,
            note: prev[r.request_id]?.note || "",
          };
        }
        return next;
      });

      setAssignDrafts((prev) => {
        const next = { ...prev };
        for (const r of reqList) {
          next[r.request_id] = prev[r.request_id] || {
            technician_id: actorId,
            assigned_by_id: actorId,
            note: "",
          };
        }
        return next;
      });
    } catch (err) {
      setApiOnline(false);
      setError(err?.message || "Unable to load data from the CampusFix API.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchHealth()
      .then((h) => setApiOnline(Boolean(h)))
      .catch(() => setApiOnline(false));

    const token = getAuthToken();
    if (token) {
      fetchCurrentUser()
        .then((data) => {
          if (data?.user) {
            saveUser(data.user);
          }
        })
        .catch(() => {
          clearAuthToken();
          saveUser(null);
        });
    } else if (currentUser) {
      saveUser(null);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (currentUser?.user_id && getAuthToken()) {
      const role = (currentUser.role || "").toLowerCase();
      setActiveTab(role === "technician" || role === "admin" ? "queue" : "my_reports");
      loadAuthenticatedData(currentUser, INITIAL_FILTERS);
      if (role === "technician" || role === "admin") {
        fetchTechnicians()
          .then((data) => {
            setTechnicians(Array.isArray(data?.technicians) ? data.technicians : []);
          })
          .catch(() => {
            setTechnicians([]);
          });
      }
    } else {
      setRequests([]);
      setRooms([]);
      setTechnicians([]);
      setLogsByRequest({});
    }
  }, [currentUser, loadAuthenticatedData]);

  const visibleRequests = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return requests;
    return requests.filter((r) =>
      [
        r.title,
        r.description,
        r.category,
        r.room_code,
        r.building_name,
        r.reported_by,
        r.status,
        r.priority,
        r.latest_feedback,
      ]
        .filter(Boolean)
        .some((val) => String(val).toLowerCase().includes(q))
    );
  }, [requests, searchQuery]);

  const stats = useMemo(() => {
    const total = requests.length;
    const openCount = requests.filter((r) => r.status === "open").length;
    const activeCount = requests.filter((r) => r.status === "in_progress").length;
    const resolvedCount = requests.filter((r) =>
      ["resolved", "closed"].includes(r.status)
    ).length;
    return { total, openCount, activeCount, resolvedCount };
  }, [requests]);

  async function handleLoginSubmit(e) {
    e.preventDefault();
    setAuthLoading(true);
    setError("");
    setNotice("");

    try {
      const res = await loginAccount({
        email: loginForm.email.trim(),
        password: loginForm.password,
      });
      saveUser(res.user);
      setAuthModalOpen(false);
      setNotice(`Signed in as ${res.user.full_name} (${res.user.role}).`);
    } catch (err) {
      const msg = err?.message || "Login failed.";
      setError(msg);
      if (msg.toLowerCase().includes("verify")) {
        setVerifyForm((prev) => ({ ...prev, email: loginForm.email.trim() }));
        setAuthView("verify");
      }
    } finally {
      setAuthLoading(false);
    }
  }

  async function handleRegisterSubmit(e) {
    e.preventDefault();
    setAuthLoading(true);
    setError("");
    setNotice("");
    setDevCodeHint("");

    try {
      const res = await registerAccount({
        full_name: registerForm.full_name.trim(),
        email: registerForm.email.trim(),
        password: registerForm.password,
        role: registerForm.role,
      });

      setVerifyForm({ email: registerForm.email.trim(), code: "" });
      setLoginForm({ email: registerForm.email.trim(), password: "" });
      if (res.dev_verification_code) {
        setDevCodeHint(res.dev_verification_code);
      }
      setAuthView("verify");
      setNotice(
        res.message || "Account created! Verify your email code before logging in."
      );
    } catch (err) {
      setError(err?.message || "Registration failed.");
    } finally {
      setAuthLoading(false);
    }
  }

  async function handleVerifySubmit(e) {
    e.preventDefault();
    setAuthLoading(true);
    setError("");
    setNotice("");

    try {
      const res = await verifyEmailCode({
        email: verifyForm.email.trim(),
        code: verifyForm.code.trim(),
      });
      setDevCodeHint("");
      setAuthView("login");
      setLoginForm((prev) => ({ ...prev, email: verifyForm.email.trim() }));
      setNotice(res.message || "Email verified! Log in with your password.");
    } catch (err) {
      setError(err?.message || "Verification failed.");
    } finally {
      setAuthLoading(false);
    }
  }

  function handleSignOut() {
    setNotice("");
    setError("");
    setSearchQuery("");
    clearAuthToken();
    saveUser(null);
  }

  function handleFormChange(e) {
    const { name, value } = e.target;
    setForm((prev) => ({ ...prev, [name]: value }));
  }

  async function handleCreateSubmit(e) {
    e.preventDefault();
    if (!currentUser?.user_id || isTechnician) return;

    setSubmitting(true);
    setError("");
    setNotice("");

    try {
      const created = await createRequest({
        room_id: Number(form.room_id),
        title: form.title.trim(),
        category: form.category.trim(),
        priority: form.priority,
        description: form.description.trim(),
      });

      let photoWarning = "";
      if (photoFile && created?.request_id) {
        try {
          await uploadRequestAttachment(created.request_id, currentUser.user_id, photoFile);
        } catch (uploadErr) {
          photoWarning = ` (Photo upload note: ${uploadErr?.message || "could not attach photo"})`;
        }
      }

      setForm((prev) => ({ ...prev, title: "", description: "" }));
      setPhotoFile(null);
      setPhotoInputKey((k) => k + 1);
      setNotice(
        `Problem submitted! You can track its status under My Reported Problems.${photoWarning}`
      );
      setActiveTab("my_reports");
      await loadAuthenticatedData(currentUser, filters);
    } catch (err) {
      setError(err?.message || "Failed to submit problem report.");
    } finally {
      setSubmitting(false);
    }
  }

  function updateStatusDraft(requestId, field, value) {
    setStatusDrafts((prev) => ({
      ...prev,
      [requestId]: {
        ...(prev[requestId] || {
          status: "open",
          actor_id: String(currentUser?.user_id || 1),
          note: "",
        }),
        [field]: value,
      },
    }));
  }

  async function applyStatusAndFeedback(requestId, targetStatus) {
    if (!currentUser?.user_id || !isTechnician) return;

    const draft = statusDrafts[requestId] || {
      status: targetStatus,
      actor_id: String(currentUser.user_id),
      note: "",
    };

    const feedbackText =
      draft.note.trim() ||
      (targetStatus === "in_progress"
        ? "Technician started working on this issue."
        : targetStatus === "resolved"
          ? "Issue fixed and verified by technician."
          : `Status updated to ${targetStatus}.`);

    setBusyRequestId(requestId);
    setError("");
    setNotice("");
    try {
      await updateRequestStatus(requestId, {
        status: targetStatus,
        note: feedbackText,
      });
      updateStatusDraft(requestId, "note", "");
      updateStatusDraft(requestId, "status", targetStatus);
      setNotice(`Ticket #${requestId} updated to "${targetStatus}" with feedback.`);
      await loadAuthenticatedData(currentUser, filters);
      if (logsByRequest[requestId]?.open) {
        await loadRequestTimeline(requestId, true);
      }
    } catch (err) {
      setError(err?.message || "Failed to update ticket status.");
    } finally {
      setBusyRequestId(null);
    }
  }

  function updateAssignDraft(requestId, field, value) {
    setAssignDrafts((prev) => ({
      ...prev,
      [requestId]: {
        ...(prev[requestId] || {
          technician_id: String(currentUser?.user_id || 1),
          assigned_by_id: String(currentUser?.user_id || 1),
          note: "",
        }),
        [field]: value,
      },
    }));
  }

  async function handleAssignSave(requestId) {
    if (!currentUser?.user_id || !isTechnician) return;

    const draft = assignDrafts[requestId];
    const selectedTechId = assignTechByTicket[requestId] || draft?.technician_id;
    if (!selectedTechId) {
      setError("Select a technician before assigning.");
      return;
    }

    setBusyRequestId(requestId);
    setError("");
    setNotice("");
    try {
      await assignTechnician(requestId, {
        technician_id: Number(selectedTechId),
        note: draft?.note?.trim() || null,
      });
      updateAssignDraft(requestId, "note", "");
      setNotice(`Technician assigned to Ticket #${requestId}.`);
      await loadAuthenticatedData(currentUser, filters);
      if (logsByRequest[requestId]?.open) {
        await loadRequestTimeline(requestId, true);
      }
    } catch (err) {
      setError(err?.message || "Failed to assign technician.");
    } finally {
      setBusyRequestId(null);
    }
  }

  async function handleApplyFilters(e) {
    e.preventDefault();
    if (!currentUser) return;
    await loadAuthenticatedData(currentUser, filters);
  }

  async function handleResetFilters() {
    setFilters(INITIAL_FILTERS);
    setSearchQuery("");
    if (!currentUser) return;
    await loadAuthenticatedData(currentUser, INITIAL_FILTERS);
  }

  function renderAttachmentsGallery(attachments) {
    if (!Array.isArray(attachments) || attachments.length === 0) return null;
    return (
      <div className="attachments-box">
        <div className="attachments-label">
          Attached Photo{attachments.length > 1 ? "s" : ""} ({attachments.length})
        </div>
        <div className="attachments-strip">
          {attachments.map((att) => (
            <a
              key={att.attachment_id}
              href={buildAttachmentUrl(att.file_url)}
              target="_blank"
              rel="noreferrer"
              className="attachment-link"
              title={`Open full size: ${att.file_name || "Attachment"}`}
            >
              <img
                src={buildAttachmentUrl(att.file_url)}
                alt={att.file_name || "Attachment"}
                className="attachment-thumb"
              />
            </a>
          ))}
        </div>
      </div>
    );
  }

  function renderTimelinePanel(requestId) {
    const state = logsByRequest[requestId];
    if (!state?.open) return null;

    return (
      <div className="timeline-panel">
        <div className="timeline-header">
          <strong>Work-Log Timeline History</strong>
        </div>
        {state.loading ? (
          <div className="timeline-empty">Loading history...</div>
        ) : state.error ? (
          <div className="timeline-empty">{state.error}</div>
        ) : state.items.length === 0 ? (
          <div className="timeline-empty">No work-log entries recorded yet.</div>
        ) : (
          <ul className="timeline-list">
            {state.items.map((log) => (
              <li className="timeline-item" key={log.log_id}>
                <div className="timeline-meta">
                  <span className={`pill status-${log.status_after}`}>
                    {log.status_after}
                  </span>
                  <span>
                    <strong>{log.actor_name || `User #${log.actor_id}`}</strong>
                    {log.actor_role ? ` (${log.actor_role})` : ""}
                  </span>
                  {log.created_at && (
                    <span className="timeline-time">
                      {new Date(log.created_at).toLocaleString()}
                    </span>
                  )}
                </div>
                <div className="timeline-note">{log.note}</div>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  function renderStudentStaffCard(item) {
    const isTimelineOpen = Boolean(logsByRequest[item.request_id]?.open);
    return (
      <article className="ticket-card" key={item.request_id}>
        <div className="ticket-top">
          <span className={`pill status-${item.status}`}>{item.status}</span>
          <span className={`pill priority-${item.priority}`}>{item.priority}</span>
          <span className="ticket-num">Ticket #{item.request_id}</span>
        </div>

        <h3>{item.title}</h3>
        <p className="ticket-desc">{item.description}</p>
        {renderAttachmentsGallery(item.attachments)}

        <div className="ticket-meta">
          <div>
            <strong>Room:</strong> {item.room_code} ({item.building_name})
          </div>
          <div>
            <strong>Category:</strong> {item.category}
          </div>
        </div>

        <div className="feedback-box">
          <strong>Technician Update / Feedback:</strong>{" "}
          {item.latest_feedback || "Awaiting technician inspection."}
        </div>

        <div className="card-actions-row">
          <button
            type="button"
            className="btn-outline btn-sm"
            onClick={() => handleToggleTimeline(item.request_id)}
          >
            {isTimelineOpen ? "Hide Work-Log History" : "View Work-Log History"}
          </button>
        </div>

        {renderTimelinePanel(item.request_id)}
      </article>
    );
  }

  function renderTechnicianCard(item) {
    const isBusy = busyRequestId === item.request_id;
    const isTimelineOpen = Boolean(logsByRequest[item.request_id]?.open);
    const sDraft = statusDrafts[item.request_id] || {
      status: item.status,
      actor_id: String(currentUser.user_id),
      note: "",
    };
    const aDraft = assignDrafts[item.request_id] || {
      technician_id: String(currentUser.user_id),
      assigned_by_id: String(currentUser.user_id),
      note: "",
    };

    return (
      <article className="ticket-card tech-card" key={item.request_id}>
        <div className="ticket-top">
          <span className={`pill status-${item.status}`}>{item.status}</span>
          <span className={`pill priority-${item.priority}`}>{item.priority}</span>
          <span className="ticket-num">#{item.request_id}</span>
        </div>

        <h3>{item.title}</h3>
        <p className="ticket-desc">{item.description}</p>
        {renderAttachmentsGallery(item.attachments)}

        <div className="ticket-meta">
          <div>
            <strong>Room:</strong> {item.room_code} ({item.building_name})
          </div>
          <div>
            <strong>Category:</strong> {item.category} · <strong>Reported by:</strong>{" "}
            {item.reported_by}
          </div>
        </div>

        {item.latest_feedback && (
          <div className="feedback-box">
            <strong>Latest Feedback:</strong> {item.latest_feedback}
          </div>
        )}

        <div className="card-actions-row">
          <button
            type="button"
            className="btn-outline btn-sm"
            onClick={() => handleToggleTimeline(item.request_id)}
          >
            {isTimelineOpen ? "Hide Work-Log History" : "View Work-Log History"}
          </button>
        </div>

        {renderTimelinePanel(item.request_id)}

        <div className="workflow-strip">
          {TECH_WORKFLOW_ACTIONS.map((wf) => (
            <button
              key={wf.status}
              type="button"
              className={wf.className}
              disabled={isBusy || item.status === wf.status}
              onClick={() => applyStatusAndFeedback(item.request_id, wf.status)}
            >
              {wf.label}
            </button>
          ))}
        </div>

        <div className="tech-feedback-form">
          <label className="drawer-label">
            Send Feedback / Repair Note to Reporter
          </label>
          <div className="drawer-row">
            <input
              type="text"
              placeholder="e.g. Replaced valve seal; tested and working"
              value={sDraft.note}
              onChange={(e) =>
                updateStatusDraft(item.request_id, "note", e.target.value)
              }
            />
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={isBusy}
              onClick={() =>
                applyStatusAndFeedback(item.request_id, sDraft.status || item.status)
              }
            >
              Post Feedback
            </button>
          </div>
        </div>

        <details className="ticket-drawer">
          <summary>Assign Technician</summary>
          <div className="drawer-block">
            <div className="drawer-row">
              <select
                value={assignTechByTicket[item.request_id] || aDraft.technician_id || ""}
                onChange={(e) =>
                  setAssignTechByTicket((prev) => ({
                    ...prev,
                    [item.request_id]: e.target.value,
                  }))
                }
              >
                <option value="">Select technician...</option>
                {technicians.map((tech) => (
                  <option key={tech.user_id} value={tech.user_id}>
                    {tech.full_name} ({tech.email})
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn-outline btn-sm"
                disabled={isBusy}
                onClick={() => handleAssignSave(item.request_id)}
              >
                Assign
              </button>
            </div>
            <input
              type="text"
              placeholder="Optional assignment note"
              value={aDraft.note}
              onChange={(e) =>
                updateAssignDraft(item.request_id, "note", e.target.value)
              }
            />
          </div>
        </details>
      </article>
    );
  }

  return (
    <div className="portal-page">
      <header className="site-nav">
        <div className="site-nav-inner">
          <div className="brand-block">
            <div className="crest-badge">CF</div>
            <div>
              <div className="brand-name">CampusFix</div>
              <div className="brand-caption">
                {!currentUser
                  ? "Campus Facilities Portal"
                  : isTechnician
                    ? "Technician Operations Console"
                    : "Student & Staff Service Desk"}
              </div>
            </div>
          </div>

          {currentUser && !isTechnician && (
            <nav className="nav-links" aria-label="Student and staff navigation">
              <button
                type="button"
                className={`nav-btn ${activeTab === "my_reports" ? "active" : ""}`}
                onClick={() => setActiveTab("my_reports")}
              >
                My Reported Problems ({stats.total})
              </button>
              <button
                type="button"
                className={`nav-btn ${activeTab === "report" ? "active" : ""}`}
                onClick={() => setActiveTab("report")}
              >
                + Report a Problem
              </button>
              <button
                type="button"
                className={`nav-btn ${activeTab === "rooms" ? "active" : ""}`}
                onClick={() => setActiveTab("rooms")}
              >
                Rooms ({rooms.length})
              </button>
            </nav>
          )}

          {currentUser && isTechnician && (
            <nav className="nav-links" aria-label="Technician navigation">
              <button
                type="button"
                className={`nav-btn ${activeTab === "queue" ? "active" : ""}`}
                onClick={() => setActiveTab("queue")}
              >
                Reported Queue ({stats.total})
              </button>
              <button
                type="button"
                className={`nav-btn ${activeTab === "rooms" ? "active" : ""}`}
                onClick={() => setActiveTab("rooms")}
              >
                Rooms ({rooms.length})
              </button>
            </nav>
          )}

          <div className="nav-actions">
            {!apiOnline && (
              <span className="api-chip offline">API Unreachable</span>
            )}

            {currentUser ? (
              <>
                <span className="signed-user">
                  {currentUser.full_name} · {currentUser.role}
                </span>
                <button
                  type="button"
                  className="btn-outline btn-sm"
                  onClick={handleSignOut}
                >
                  Log Out
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn-login"
                  onClick={() => openAuth("login")}
                >
                  Log In
                </button>
                <button
                  type="button"
                  className="btn-primary btn-sm"
                  onClick={() => openAuth("register")}
                >
                  Register
                </button>
              </>
            )}
          </div>
        </div>
      </header>

      {!currentUser && (
        <>
          <section className="hero-section">
            <div className="hero-overlay">
              <div className="hero-content">
                <span className="hero-pill">CAMPUS MAINTENANCE &amp; FACILITIES</span>
                <h1 className="hero-title">Fix It!</h1>
                <p className="hero-subtitle">
                  Log in or register to report room issues and track status as a
                  Student or Staff member—or sign in as a Technician to resolve
                  tickets and send feedback.
                </p>

                <div className="hero-cta-row">
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => openAuth("login")}
                  >
                    Log In to Continue
                  </button>
                  <button
                    type="button"
                    className="btn-hero-ghost"
                    onClick={() => openAuth("register")}
                  >
                    Create an Account
                  </button>
                </div>
              </div>
            </div>
          </section>

          <main className="portal-main">
            {error && <div className="banner alert-err">{error}</div>}
            {notice && <div className="banner alert-ok">{notice}</div>}

            <div className="emergency-notice">
              <span>
                For life-safety emergencies, active flooding, or exposed live
                wiring, contact Campus Emergency &amp; Facilities Dispatch directly.
              </span>
            </div>

            <section className="showcase-grid">
              <div className="showcase-visual">
                <div className="visual-badge">ON-CAMPUS FACILITIES TEAM</div>
                <h2>Dedicated Maintenance &amp; Room Care</h2>
                <p>
                  Our campus maintenance technicians inspect classrooms, labs,
                  plumbing, HVAC, and electrical fixtures—updating progress and
                  sharing repair feedback directly with reporters.
                </p>
                <div className="visual-tags">
                  <span>Classroom &amp; Lab Care</span>
                  <span>Status Tracking</span>
                  <span>Technician Feedback</span>
                </div>
              </div>

              <div className="role-cards-col">
                <div className="role-info-card">
                  <h3>Students &amp; Staff Workspace</h3>
                  <p>
                    Register, verify your email, and log in to report room issues
                    and monitor the status of your own requests privately.
                  </p>
                </div>
                <div className="role-info-card">
                  <h3>Technician Workspace</h3>
                  <p>
                    Sign in with a Technician account to view incoming reports,
                    set tickets to In Progress or Resolved, and post feedback.
                  </p>
                </div>
              </div>
            </section>
          </main>
        </>
      )}

      {currentUser && (
        <main className="portal-main">
          {error && <div className="banner alert-err">{error}</div>}
          {notice && <div className="banner alert-ok">{notice}</div>}

          {!isTechnician && (
            <>
              <section className="role-banner student-banner">
                <div>
                  <span className="role-kicker">STUDENT &amp; STAFF PORTAL</span>
                  <h1>Hello, {currentUser.full_name}</h1>
                  <p>
                    Report a problem in any campus room and check live repair
                    status and technician feedback on your submissions.
                  </p>
                </div>
                <div className="banner-btns">
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => setActiveTab("report")}
                  >
                    + Report a Problem
                  </button>
                  <button
                    type="button"
                    className="btn-outline"
                    onClick={() => setActiveTab("my_reports")}
                  >
                    My Reports ({stats.total})
                  </button>
                </div>
              </section>

              <section className="metrics-strip">
                <div className="metric-box">
                  <span className="metric-label">My Total Reports</span>
                  <strong className="metric-num">{stats.total}</strong>
                </div>
                <div className="metric-box">
                  <span className="metric-label">Open</span>
                  <strong className="metric-num">{stats.openCount}</strong>
                </div>
                <div className="metric-box">
                  <span className="metric-label">In Progress</span>
                  <strong className="metric-num">{stats.activeCount}</strong>
                </div>
                <div className="metric-box">
                  <span className="metric-label">Resolved / Closed</span>
                  <strong className="metric-num">{stats.resolvedCount}</strong>
                </div>
              </section>

              {activeTab === "report" && (
                <section className="panel-card">
                  <h2>Report a Room Problem</h2>
                  <p className="panel-sub">
                    Submit details and an optional photo so technicians can diagnose
                    and resolve your request faster.
                  </p>

                  <form className="report-form" onSubmit={handleCreateSubmit}>
                    <div className="form-grid">
                      <label>
                        Campus Room
                        <select
                          name="room_id"
                          value={form.room_id}
                          onChange={handleFormChange}
                          required
                        >
                          {rooms.map((room) => (
                            <option key={room.room_id} value={room.room_id}>
                              {room.room_code} — {room.building_name}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label>
                        Category
                        <select
                          name="category"
                          value={form.category}
                          onChange={handleFormChange}
                        >
                          <option value="plumbing">Plumbing</option>
                          <option value="electrical">Electrical</option>
                          <option value="hvac">HVAC / Air Conditioning</option>
                          <option value="furniture">Furniture</option>
                          <option value="av">AV / Projector</option>
                          <option value="other">Other</option>
                        </select>
                      </label>

                      <label>
                        Priority
                        <select
                          name="priority"
                          value={form.priority}
                          onChange={handleFormChange}
                        >
                          <option value="low">Low</option>
                          <option value="medium">Medium</option>
                          <option value="high">High</option>
                        </select>
                      </label>
                    </div>

                    <label>
                      Issue Title
                      <input
                        type="text"
                        name="title"
                        placeholder="e.g. Leaking sink faucet near whiteboard"
                        value={form.title}
                        onChange={handleFormChange}
                        required
                      />
                    </label>

                    <label>
                      Description
                      <textarea
                        name="description"
                        rows={4}
                        placeholder="Describe what is happening, when it started, and any safety details."
                        value={form.description}
                        onChange={handleFormChange}
                        required
                      />
                    </label>

                    <label>
                      Photo Attachment (optional, max 5 MB)
                      <input
                        key={photoInputKey}
                        type="file"
                        accept="image/jpeg,image/png,image/webp,image/gif"
                        onChange={(e) => setPhotoFile(e.target.files?.[0] || null)}
                      />
                    </label>

                    <div className="form-actions">
                      <button
                        type="submit"
                        className="btn-primary"
                        disabled={submitting}
                      >
                        {submitting ? "Submitting..." : "Submit Problem Report"}
                      </button>
                    </div>
                  </form>
                </section>
              )}

              {activeTab === "my_reports" && (
                <section className="panel-card">
                  <div className="panel-head">
                    <div>
                      <h2>My Reported Problems</h2>
                      <p className="panel-sub">
                        Live status and technician feedback for tickets you submitted.
                      </p>
                    </div>
                  </div>

                  <form className="filter-bar" onSubmit={handleApplyFilters}>
                    <input
                      type="search"
                      placeholder="Search title, room, feedback..."
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                    />
                    <select
                      value={filters.request_status}
                      onChange={(e) =>
                        setFilters((prev) => ({ ...prev, request_status: e.target.value }))
                      }
                    >
                      <option value="">All statuses</option>
                      <option value="open">Open</option>
                      <option value="in_progress">In Progress</option>
                      <option value="resolved">Resolved</option>
                      <option value="closed">Closed</option>
                    </select>
                    <select
                      value={filters.priority}
                      onChange={(e) =>
                        setFilters((prev) => ({ ...prev, priority: e.target.value }))
                      }
                    >
                      <option value="">All priorities</option>
                      <option value="low">Low</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                    </select>
                    <input
                      type="text"
                      placeholder="Room code (e.g. LAB-101)"
                      value={filters.room_code}
                      onChange={(e) =>
                        setFilters((prev) => ({ ...prev, room_code: e.target.value }))
                      }
                    />
                    <button type="submit" className="btn-outline btn-sm">
                      Filter
                    </button>
                    <button
                      type="button"
                      className="btn-outline btn-sm"
                      onClick={handleResetFilters}
                    >
                      Reset
                    </button>
                  </form>

                  {loading ? (
                    <div className="empty-state">Loading your reports...</div>
                  ) : visibleRequests.length === 0 ? (
                    <div className="empty-state">
                      No maintenance requests match your current view.
                    </div>
                  ) : (
                    <div className="tickets-grid">
                      {visibleRequests.map(renderStudentStaffCard)}
                    </div>
                  )}
                </section>
              )}
            </>
          )}

          {isTechnician && (
            <>
              <section className="role-banner tech-banner">
                <div>
                  <span className="role-kicker">TECHNICIAN OPERATIONS CONSOLE</span>
                  <h1>Active Maintenance Queue</h1>
                  <p>
                    Review incoming campus tickets, assign technicians, update
                    status, and log repair feedback.
                  </p>
                </div>
                <div className="banner-btns">
                  <button
                    type="button"
                    className="btn-outline"
                    onClick={() => loadAuthenticatedData(currentUser, filters)}
                  >
                    Refresh Queue
                  </button>
                </div>
              </section>

              <section className="metrics-strip">
                <div className="metric-box">
                  <span className="metric-label">Total Tickets</span>
                  <strong className="metric-num">{stats.total}</strong>
                </div>
                <div className="metric-box">
                  <span className="metric-label">Open</span>
                  <strong className="metric-num">{stats.openCount}</strong>
                </div>
                <div className="metric-box">
                  <span className="metric-label">In Progress</span>
                  <strong className="metric-num">{stats.activeCount}</strong>
                </div>
                <div className="metric-box">
                  <span className="metric-label">Resolved / Closed</span>
                  <strong className="metric-num">{stats.resolvedCount}</strong>
                </div>
              </section>

              {activeTab === "queue" && (
                <section className="panel-card">
                  <form className="filter-bar" onSubmit={handleApplyFilters}>
                    <input
                      type="search"
                      placeholder="Search ticket, room, reporter, feedback..."
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                    />
                    <select
                      value={filters.request_status}
                      onChange={(e) =>
                        setFilters((prev) => ({ ...prev, request_status: e.target.value }))
                      }
                    >
                      <option value="">All statuses</option>
                      <option value="open">Open</option>
                      <option value="in_progress">In Progress</option>
                      <option value="resolved">Resolved</option>
                      <option value="closed">Closed</option>
                    </select>
                    <select
                      value={filters.priority}
                      onChange={(e) =>
                        setFilters((prev) => ({ ...prev, priority: e.target.value }))
                      }
                    >
                      <option value="">All priorities</option>
                      <option value="low">Low</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                    </select>
                    <input
                      type="text"
                      placeholder="Room code (e.g. LAB-101)"
                      value={filters.room_code}
                      onChange={(e) =>
                        setFilters((prev) => ({ ...prev, room_code: e.target.value }))
                      }
                    />
                    <button type="submit" className="btn-outline btn-sm">
                      Filter
                    </button>
                    <button
                      type="button"
                      className="btn-outline btn-sm"
                      onClick={handleResetFilters}
                    >
                      Reset
                    </button>
                  </form>

                  {loading ? (
                    <div className="empty-state">Loading tickets...</div>
                  ) : visibleRequests.length === 0 ? (
                    <div className="empty-state">No tickets match these filters.</div>
                  ) : (
                    <div className="tickets-grid">
                      {visibleRequests.map(renderTechnicianCard)}
                    </div>
                  )}
                </section>
              )}
            </>
          )}

          {activeTab === "rooms" && (
            <section className="panel-card">
              <h2>Campus Rooms Directory</h2>
              <p className="panel-sub">
                Rooms registered in <code>campusfix_db</code>.
              </p>
              <div className="rooms-grid">
                {rooms.map((room) => (
                  <div className="room-card" key={room.room_id}>
                    <div className="room-code">{room.room_code}</div>
                    <div className="room-building">{room.building_name}</div>
                    <div className="room-meta">
                      Floor {room.floor_number ?? "—"} · Capacity{" "}
                      {room.capacity ?? "—"}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </main>
      )}

      {authModalOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Account authentication"
          onClick={closeAuth}
        >
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h2>
                {authView === "login"
                  ? "Log In to CampusFix"
                  : authView === "register"
                    ? "Create CampusFix Account"
                    : "Verify Your Email"}
              </h2>
              <button
                type="button"
                className="modal-close"
                onClick={closeAuth}
                aria-label="Close modal"
              >
                ×
              </button>
            </div>

            {error && <div className="banner alert-err">{error}</div>}
            {notice && <div className="banner alert-ok">{notice}</div>}
            {devCodeHint && (
              <div className="banner alert-ok">
                Dev verification code: <strong>{devCodeHint}</strong>
              </div>
            )}

            {authView === "login" && (
              <form className="auth-form" onSubmit={handleLoginSubmit}>
                <label>
                  Email Address
                  <input
                    type="email"
                    required
                    value={loginForm.email}
                    onChange={(e) =>
                      setLoginForm((prev) => ({ ...prev, email: e.target.value }))
                    }
                  />
                </label>
                <label>
                  Password
                  <input
                    type="password"
                    required
                    value={loginForm.password}
                    onChange={(e) =>
                      setLoginForm((prev) => ({ ...prev, password: e.target.value }))
                    }
                  />
                </label>
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={authLoading}
                >
                  {authLoading ? "Signing in..." : "Log In"}
                </button>
                <div className="auth-switch">
                  Need an account?{" "}
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => setAuthView("register")}
                  >
                    Register
                  </button>
                  {" · "}
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => setAuthView("verify")}
                  >
                    Verify Email
                  </button>
                </div>
              </form>
            )}

            {authView === "register" && (
              <form className="auth-form" onSubmit={handleRegisterSubmit}>
                <label>
                  Full Name
                  <input
                    type="text"
                    required
                    value={registerForm.full_name}
                    onChange={(e) =>
                      setRegisterForm((prev) => ({
                        ...prev,
                        full_name: e.target.value,
                      }))
                    }
                  />
                </label>
                <label>
                  Email Address
                  <input
                    type="email"
                    required
                    value={registerForm.email}
                    onChange={(e) =>
                      setRegisterForm((prev) => ({ ...prev, email: e.target.value }))
                    }
                  />
                </label>
                <label>
                  Password (min 6 characters)
                  <input
                    type="password"
                    minLength={6}
                    required
                    value={registerForm.password}
                    onChange={(e) =>
                      setRegisterForm((prev) => ({
                        ...prev,
                        password: e.target.value,
                      }))
                    }
                  />
                </label>
                <label>
                  Role
                  <select
                    value={registerForm.role}
                    onChange={(e) =>
                      setRegisterForm((prev) => ({ ...prev, role: e.target.value }))
                    }
                  >
                    <option value="student">Student</option>
                    <option value="staff">Staff</option>
                    <option value="technician">Technician</option>
                  </select>
                </label>
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={authLoading}
                >
                  {authLoading ? "Creating account..." : "Create Account"}
                </button>
                <div className="auth-switch">
                  Already have an account?{" "}
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => setAuthView("login")}
                  >
                    Log In
                  </button>
                </div>
              </form>
            )}

            {authView === "verify" && (
              <form className="auth-form" onSubmit={handleVerifySubmit}>
                <label>
                  Email Address
                  <input
                    type="email"
                    required
                    value={verifyForm.email}
                    onChange={(e) =>
                      setVerifyForm((prev) => ({ ...prev, email: e.target.value }))
                    }
                  />
                </label>
                <label>
                  6-Digit Verification Code
                  <input
                    type="text"
                    required
                    maxLength={12}
                    value={verifyForm.code}
                    onChange={(e) =>
                      setVerifyForm((prev) => ({ ...prev, code: e.target.value }))
                    }
                  />
                </label>
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={authLoading}
                >
                  {authLoading ? "Verifying..." : "Verify Email"}
                </button>
                <div className="auth-switch">
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => setAuthView("login")}
                  >
                    Back to Log In
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
