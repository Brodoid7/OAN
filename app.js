const dashboardState = {
  token: "",
  status: null,
  incidents: [],
  servers: [],
  operations: null
};

const viewTitles = {
  overview: "Overview",
  incidents: "Incidents",
  servers: "Protected servers",
  intelligence: "Alliance intel"
};

const authGate = document.getElementById("authGate");
const authForm = document.getElementById("authForm");
const authError = document.getElementById("authError");
const tokenInput = document.getElementById("dashboardToken");
const loadNotice = document.getElementById("loadNotice");
const refreshButton = document.getElementById("refreshButton");
const incidentFilter = document.getElementById("incidentFilter");
const incidentDialog = document.getElementById("incidentDialog");

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function makeElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined && text !== null) element.textContent = String(text);
  return element;
}

function setNotice(message, isError = false) {
  loadNotice.textContent = message;
  loadNotice.classList.toggle("is-error", isError);
  loadNotice.hidden = !message;
}

function formatDate(value, options = {}) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
    ...options
  }).format(date);
}

function formatRelativeTime(value) {
  if (!value) return "—";
  const timestamp = new Date(value).getTime();
  if (Number.isNaN(timestamp)) return "—";
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

async function getJson(url) {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${dashboardState.token}` },
    cache: "no-store"
  });
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  if (!response.ok) {
    throw new ApiError(payload.error || `Request failed (${response.status})`, response.status);
  }
  return payload;
}

function setGatewayStatus(status) {
  const online = status?.monitoring === "active";
  const label = online ? "Gateway connected" : "Gateway offline";
  const pill = document.getElementById("gatewayPill");
  const sidebarLabel = document.getElementById("sidebarConnection");
  const sidebarDot = document.getElementById("sidebarConnectionDot");
  const pillDot = pill.querySelector(".connection-dot");

  pill.querySelector("span:last-child").textContent = label;
  pill.classList.toggle("is-offline", !online);
  pillDot.classList.toggle("is-online", online);
  pillDot.classList.toggle("is-offline", !online);
  sidebarLabel.textContent = online ? "Gateway connected" : "Gateway offline";
  sidebarDot.classList.toggle("is-online", online);
  sidebarDot.classList.toggle("is-offline", !online);
}

function setMetric(id, value) {
  document.getElementById(id).textContent = String(value ?? 0);
}

function renderModules(modules = []) {
  const list = document.getElementById("moduleList");
  list.replaceChildren();
  if (!modules.length) {
    list.append(makeElement("p", "empty-copy", "No registered server module data."));
    return;
  }

  for (const module of modules) {
    const row = makeElement("div", "module-row");
    const name = makeElement("span", "module-name", module.name);
    const status = makeElement("span", `module-status ${module.status.replace(/\s+/g, "-")}`);
    const statusDot = makeElement("span", `mini-dot ${module.status === "enabled" ? "green" : module.status === "partial" ? "amber" : ""}`);
    const statusText = makeElement("span", null, module.status);
    const count = makeElement("span", "module-count", `${module.enabledServers}/${module.totalServers}`);
    status.append(statusDot, statusText, count);
    row.append(name, status);
    list.append(row);
  }
}

function makeSeverityBadge(severity) {
  const normalized = String(severity ?? "unknown").toLowerCase();
  const allowed = ["critical", "high", "medium", "suspicious", "low"];
  return makeElement("span", `severity-badge ${allowed.includes(normalized) ? normalized : ""}`, normalized);
}

function makeStateBadge(status) {
  const normalized = String(status ?? "unknown").toLowerCase().replace(/[^a-z_]/g, "");
  return makeElement("span", `state-badge ${normalized}`, String(status ?? "unknown").replaceAll("_", " "));
}

function incidentName(incident) {
  return String(incident.type ?? "unknown event").replace(/[:_]/g, " ");
}

function openIncidentDetails(incident) {
  document.getElementById("dialogTitle").textContent = incidentName(incident);
  document.getElementById("dialogSummary").textContent =
    incident.evidence?.summary ?? "No additional summary was recorded for this incident.";
  document.getElementById("dialogEvidence").textContent =
    JSON.stringify(incident.evidence ?? {}, null, 2);

  const meta = document.getElementById("dialogMeta");
  meta.replaceChildren();
  const fields = [
    ["Incident ID", incident.id],
    ["Server", incident.serverName ?? incident.guildId],
    ["Actor ID", incident.actorId],
    ["Severity", incident.severity],
    ["Status", incident.status],
    ["Opened", formatDate(incident.createdAt)]
  ];
  for (const [label, value] of fields) {
    const wrapper = makeElement("div");
    wrapper.append(makeElement("dt", null, label), makeElement("dd", null, value ?? "Not recorded"));
    meta.append(wrapper);
  }
  incidentDialog.showModal();
}

function makeInspectButton(incident) {
  const button = makeElement("button", "inspect-button", "Review");
  button.type = "button";
  button.addEventListener("click", () => openIncidentDetails(incident));
  return button;
}

function makeIncidentRow(incident, compact = false) {
  const row = document.createElement("tr");
  const time = makeElement("td", null, formatRelativeTime(incident.createdAt));
  const server = makeElement("td", "server-name", incident.serverName ?? incident.guildId ?? "Unknown");
  const event = makeElement("td");
  event.append(makeElement("span", "event-name", incidentName(incident)));
  if (incident.evidence?.summary) {
    event.append(makeElement("span", "event-sub", incident.evidence.summary));
  }

  if (compact) {
    const severity = makeElement("td");
    severity.append(makeSeverityBadge(incident.severity));
    row.append(event, server, severity, time);
    const action = makeElement("td");
    action.append(makeInspectButton(incident));
    row.append(action);
    return row;
  }

  const actor = makeElement("td", "server-name", incident.actorId ?? "Unknown");
  const severity = makeElement("td");
  severity.append(makeSeverityBadge(incident.severity));
  const state = makeElement("td");
  state.append(makeStateBadge(incident.status));
  const action = makeElement("td");
  action.append(makeInspectButton(incident));
  row.append(time, server, event, actor, severity, state, action);
  return row;
}

function renderRows(tableBody, items, emptyMessage, compact = false) {
  tableBody.replaceChildren();
  if (!items.length) {
    const row = document.createElement("tr");
    const cell = makeElement("td", "empty-cell", emptyMessage);
    cell.colSpan = compact ? 5 : 7;
    row.append(cell);
    tableBody.append(row);
    return;
  }
  tableBody.append(...items.map((incident) => makeIncidentRow(incident, compact)));
}

function renderIncidents() {
  const filter = incidentFilter.value;
  const incidents = filter === "all"
    ? dashboardState.incidents
    : dashboardState.incidents.filter((incident) => incident.status === filter);
  renderRows(document.getElementById("incidentRows"), incidents, "No incidents match this view.");

  const recent = dashboardState.incidents
    .filter((incident) => incident.status === "open")
    .slice(0, 5);
  renderRows(document.getElementById("recentIncidentRows"), recent, "No open incidents recorded.", true);
}

function renderServers() {
  const rows = document.getElementById("serverRows");
  rows.replaceChildren();
  const servers = dashboardState.servers;
  document.getElementById("serverCount").textContent = `${servers.length} ${servers.length === 1 ? "server" : "servers"}`;
  if (!servers.length) {
    const row = document.createElement("tr");
    const cell = makeElement("td", "empty-cell", "No servers have been registered yet.");
    cell.colSpan = 6;
    row.append(cell);
    rows.append(row);
    return;
  }

  for (const server of servers) {
    const row = document.createElement("tr");
    const nameCell = makeElement("td");
    nameCell.append(
      makeElement("div", "event-name", server.name),
      makeElement("span", "event-sub", server.id)
    );
    const connectionCell = makeElement("td");
    const connection = makeElement(
      "span",
      `status-cell ${server.connected ? "is-connected" : "is-disconnected"}`
    );
    connection.append(
      makeElement("span", `connection-dot ${server.connected ? "is-online" : "is-offline"}`),
      makeElement("span", null, server.connected ? "Connected" : "Offline")
    );
    connectionCell.append(connection);
    const protections = server.protections ?? {};
    for (const enabled of [protections.antiNuke, protections.antiRaid, protections.antiSpam]) {
      const cell = makeElement("td", `protection-cell ${enabled ? "is-enabled" : ""}`, enabled ? "Enabled" : "Off");
      row.append(cell);
    }
    const lockdown = makeElement(
      "td",
      `lockdown-cell ${server.lockdown ? "is-active" : ""}`,
      server.lockdown ? "Active" : "None"
    );
    row.prepend(nameCell, connectionCell);
    row.append(lockdown);
    rows.append(row);
  }
}

function confidenceLabel(value) {
  const confidence = Number(value);
  if (!Number.isFinite(confidence)) return null;
  const percentage = confidence <= 1 ? confidence * 100 : confidence;
  return `${Math.round(Math.max(0, Math.min(100, percentage)))}% confidence`;
}

function renderOperations() {
  const operations = dashboardState.operations ?? {};
  const approvals = operations.approvals ?? [];
  const approvalList = document.getElementById("approvalList");
  document.getElementById("approvalCount").textContent = String(approvals.length);
  approvalList.replaceChildren();
  if (!approvals.length) {
    approvalList.append(makeElement("p", "empty-copy", "No network operations are awaiting approval."));
  } else {
    for (const approval of approvals) {
      const item = makeElement("article", "operation-item");
      const main = makeElement("div", "operation-main");
      main.append(
        makeElement("strong", "operation-title", String(approval.scope ?? "Network operation").replaceAll("_", " ")),
        makeElement("span", "operation-meta", `Server ${approval.guildId ?? "unknown"} · requested ${formatRelativeTime(approval.createdAt)}`)
      );
      item.append(main, makeElement("span", "operation-count", `${approval.approvalCount ?? 0}/2 approvals`));
      approvalList.append(item);
    }
  }

  const intelligence = operations.threatIntelligence ?? {};
  const reports = intelligence.reports ?? [];
  const intelList = document.getElementById("intelList");
  intelList.replaceChildren();
  if (!reports.length) {
    intelList.append(makeElement("p", "empty-copy", "No shared threat reports have been recorded."));
    return;
  }
  for (const report of reports) {
    const item = makeElement("article", "intel-item");
    const main = makeElement("div", "intel-main");
    main.append(
      makeElement("strong", "intel-title", `${report.type ?? "Indicator"} report`),
      makeElement("span", "operation-meta", report.indicator ?? report.id ?? "Indicator value unavailable")
    );
    const meta = makeElement("span", "intel-meta");
    meta.append(makeStateBadge(report.status));
    const confidence = confidenceLabel(report.confidence);
    if (confidence) meta.append(makeElement("span", "confidence", confidence));
    item.append(main, meta);
    intelList.append(item);
  }
}

function renderDashboard() {
  const status = dashboardState.status ?? {};
  const operations = dashboardState.operations ?? {};
  setMetric("metricServers", status.protectedServers);
  setMetric("metricIncidents", status.activeIncidents);
  setMetric("metricApprovals", status.pendingApprovals);
  setMetric("metricIndicators", status.confirmedIndicators);
  setMetric("metricConnected", `${status.connectedServers ?? 0} connected`);
  setMetric("metricCritical", `${status.criticalIncidents ?? 0} critical`);
  setMetric("metricPendingIntel", `${operations.threatIntelligence?.pendingReview ?? 0} pending review`);
  setMetric("navIncidentCount", status.activeIncidents);
  setGatewayStatus(status);
  renderModules(status.modules ?? []);
  renderIncidents();
  renderServers();
  renderOperations();
  document.getElementById("lastUpdated").textContent = `Updated ${new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit"
  }).format(new Date())}`;
}

async function loadDashboard() {
  const [status, incidentResponse, serverResponse, operations] = await Promise.all([
    getJson("/api/status"),
    getJson("/api/incidents"),
    getJson("/api/servers"),
    getJson("/api/operations")
  ]);
  dashboardState.status = status;
  dashboardState.incidents = incidentResponse.incidents ?? [];
  dashboardState.servers = serverResponse.servers ?? [];
  dashboardState.operations = operations;
  renderDashboard();
  authGate.hidden = true;
  authError.textContent = "";
  setNotice("");
}

async function refreshDashboard() {
  refreshButton.disabled = true;
  try {
    await loadDashboard();
  } catch (error) {
    if (error.status === 401) {
      dashboardState.token = "";
      authGate.hidden = false;
      tokenInput.value = "";
      authError.textContent = "That token was not accepted. Check it and try again.";
      tokenInput.focus();
    } else if (error.status === 503) {
      authGate.hidden = false;
      authError.textContent = error.message;
    } else {
      setNotice(error.message || "Could not load dashboard data.", true);
    }
  } finally {
    refreshButton.disabled = false;
  }
}

function setView(view) {
  const selected = viewTitles[view] ? view : "overview";
  for (const button of document.querySelectorAll("[data-view-target]")) {
    button.classList.toggle("is-active", button.dataset.viewTarget === selected);
  }
  for (const panel of document.querySelectorAll(".view-panel")) {
    const visible = panel.id === `view-${selected}`;
    panel.hidden = !visible;
    panel.classList.toggle("is-visible", visible);
  }
  document.getElementById("pageTitle").textContent = viewTitles[selected];
  document.getElementById("pageHeading").textContent =
    selected === "overview" ? "Network overview" : viewTitles[selected];
  if (window.matchMedia("(max-width: 600px)").matches) {
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
}

for (const button of document.querySelectorAll("[data-view-target]")) {
  button.addEventListener("click", () => setView(button.dataset.viewTarget));
}

authForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  dashboardState.token = tokenInput.value;
  authError.textContent = "";
  await refreshDashboard();
});

refreshButton.addEventListener("click", refreshDashboard);
incidentFilter.addEventListener("change", renderIncidents);
document.getElementById("closeDialog").addEventListener("click", () => incidentDialog.close());
incidentDialog.addEventListener("click", (event) => {
  if (event.target === incidentDialog) incidentDialog.close();
});
document.getElementById("currentDate").textContent = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric"
}).format(new Date());
