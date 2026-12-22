export const API_BASE_URL =
    import.meta.env.VITE_API_BASE_URL || "http://127.0.0.1:8000";

const TOKEN_STORAGE_KEY = "campusfix_token";

let unauthorizedHandler = null;

export function setUnauthorizedHandler(handler) {
    unauthorizedHandler = typeof handler === "function" ? handler : null;
}

export function getAuthToken() {
    try {
        return localStorage.getItem(TOKEN_STORAGE_KEY) || "";
    } catch {
        return "";
    }
}

export function setAuthToken(token) {
    try {
        if (token) {
            localStorage.setItem(TOKEN_STORAGE_KEY, token);
        } else {
            localStorage.removeItem(TOKEN_STORAGE_KEY);
        }
    } catch {
        // Ignore storage errors in restricted contexts
    }
}

export function clearAuthToken() {
    setAuthToken("");
}

function extractErrorMessage(errBody, fallback) {
    if (!errBody) return fallback;
    const detail = errBody.detail ?? errBody.message ?? errBody;

    if (typeof detail === "string") return detail;
    if (Array.isArray(detail)) {
        return detail
            .map((item) => {
                if (typeof item === "string") return item;
                const field = Array.isArray(item?.loc) ? item.loc.slice(-1)[0] : "";
                const msg = item?.msg || JSON.stringify(item);
                return field ? `${field}: ${msg}` : msg;
            })
            .join(" · ");
    }
    if (typeof detail === "object") {
        return detail.msg || detail.error || JSON.stringify(detail);
    }
    return fallback;
}

function buildAuthHeaders(extraHeaders = {}) {
    const token = getAuthToken();
    const headers = { ...extraHeaders };
    if (token && !headers.Authorization && !headers.authorization) {
        headers.Authorization = `Bearer ${token}`;
    }
    return headers;
}

async function handleErrorResponse(response, fallback) {
    if (response.status === 401) {
        clearAuthToken();
        if (unauthorizedHandler) {
            unauthorizedHandler();
        }
    }

    try {
        const errBody = await response.json();
        throw new Error(extractErrorMessage(errBody, fallback));
    } catch (err) {
        if (err instanceof Error && err.message !== fallback) {
            throw err;
        }
        throw new Error(fallback);
    }
}

async function request(path, options = {}) {
    const isFormData = options.body instanceof FormData;
    const headers = buildAuthHeaders({
        ...(isFormData ? {} : { "Content-Type": "application/json" }),
        ...(options.headers || {}),
    });

    const response = await fetch(`${API_BASE_URL}${path}`, {
        ...options,
        headers,
    });

    if (!response.ok) {
        await handleErrorResponse(response, `Request failed (HTTP ${response.status})`);
    }

    return response.json();
}

export function fetchHealth() {
    return request("/health");
}

export function fetchRooms() {
    return request("/rooms");
}

export function fetchRequests(filters = {}) {
    const params = new URLSearchParams();
    if (filters.request_status) params.set("request_status", filters.request_status);
    if (filters.priority) params.set("priority", filters.priority);
    if (filters.room_code) params.set("room_code", filters.room_code.trim());
    if (filters.user_id) params.set("user_id", String(filters.user_id));

    const query = params.toString();
    return request(query ? `/requests?${query}` : "/requests");
}

export function createRequest(payload) {
    return request("/requests", {
        method: "POST",
        body: JSON.stringify(payload),
    });
}

export async function uploadRequestAttachment(requestId, uploadedBy, file) {
    const formData = new FormData();
    if (uploadedBy != null) {
        formData.append("uploaded_by", String(uploadedBy));
    }
    formData.append("file", file);

    const response = await fetch(`${API_BASE_URL}/requests/${requestId}/attachments`, {
        method: "POST",
        headers: buildAuthHeaders(),
        body: formData,
    });

    if (!response.ok) {
        await handleErrorResponse(response, `Upload failed (HTTP ${response.status})`);
    }

    return response.json();
}

export function updateRequestStatus(requestId, payload) {
    return request(`/requests/${requestId}/status`, {
        method: "PATCH",
        body: JSON.stringify(payload),
    });
}

export function assignTechnician(requestId, payload) {
    return request(`/requests/${requestId}/assignments`, {
        method: "POST",
        body: JSON.stringify(payload),
    });
}

export function registerAccount(payload) {
    return request("/auth/register", {
        method: "POST",
        body: JSON.stringify(payload),
    });
}

export function verifyEmailCode(payload) {
    return request("/auth/verify-email", {
        method: "POST",
        body: JSON.stringify(payload),
    });
}

export async function loginAccount(payload) {
    const data = await request("/auth/login", {
        method: "POST",
        body: JSON.stringify(payload),
    });
    if (data?.token) {
        setAuthToken(data.token);
    }
    return data;
}

export function fetchCurrentUser() {
    return request("/auth/me");
}

export async function fetchTechnicians() {
    return request("/technicians");
}

export function fetchRequestLogs(requestId) {
    return request(`/requests/${requestId}/logs`);
}
