const element = (id) => document.getElementById(id);
const navButtons = [...document.querySelectorAll('[data-view]')];
const manilaTimezone = 'Asia/Manila';
const dateDisplay = new Intl.DateTimeFormat('en-PH', {
    dateStyle: 'medium', timeZone: manilaTimezone,
});
const timestampDisplay = new Intl.DateTimeFormat('en-PH', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: manilaTimezone,
});
const inputTimeDisplay = new Intl.DateTimeFormat('en', {
    timeZone: manilaTimezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const shareDisplay = new Intl.NumberFormat('en-PH', { style: 'percent', maximumFractionDigits: 1 });
const groupingButtons = [...document.querySelectorAll('[data-attendance-group]')];
const statusLabels = {
    draft: 'Draft',
    open: 'Check-in open',
    closed: 'Archived',
    archived: 'Archived',
    active: 'Active',
    inactive: 'Removed',
};
const changeLabels = {
    add: 'Add',
    update: 'Update',
    unchanged: 'Unchanged',
    invalid: 'Invalid',
};

const firebaseVersion = '13.4.0';
const demoSessionKey = 'bansalancoop-attendance-demo';
let auth;
let firebaseAuth;
let demoMode = false;
let sessionController = new AbortController();
let events = [];
let activeEventId = null;
let eventVersion = 0;
let reportRecords = [];
let loadedReportEventId = null;
let reportGrouping = 'division';
let reportVersion = 0;
let staff = [];
let staffVersion = 0;
let previewCsv = '';
let previewRevision = '';
let previewVersion = 0;
let pendingAction = null;
let staffEditor = null;
let attendanceEditor = null;
let operatorEditor = null;

class ApiError extends Error {
    constructor(status, details) {
        super(details?.message || `The attendance service returned an error (${status}).`);
        this.status = status;
    }
}

function setNotice(id, message, type = 'info') {
    const container = element(id);
    container.textContent = message;
    container.className = `notice notice-${type}`;
    container.hidden = !message;
}

function showFailure(id, error) {
    if (error.name !== 'AbortError') setNotice(id, error.message, 'error');
}

async function request(path, { method = 'GET', body, publicRequest = false, download = false } = {}) {
    const headers = {};
    const signal = publicRequest ? undefined : sessionController.signal;
    if (!publicRequest) {
        headers.Authorization = demoMode
            ? 'Bearer attendance-demo-admin'
            : `Bearer ${await auth.currentUser?.getIdToken()}`;
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(path, {
        method, headers, signal, cache: 'no-store',
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
        const details = await response.json().catch(() => null);
        if (!publicRequest && !element('workspace').hidden && [401, 403].includes(response.status)) {
            await endSession();
            setNotice('auth-status', 'Please sign in again with an authorized admin account.', 'error');
        }
        throw new ApiError(response.status, details);
    }
    if (response.status === 204) return null;
    return download ? response : response.json();
}

function setButtonBusy(button, busy, busyText) {
    if (busy) {
        button.dataset.idleText = button.textContent;
        button.textContent = busyText;
    } else if (button.dataset.idleText) {
        button.textContent = button.dataset.idleText;
        delete button.dataset.idleText;
    }
    button.disabled = busy;
}

function clearWorkspace() {
    sessionController.abort();
    sessionController = new AbortController();
    events = [];
    staff = [];
    activeEventId = null;
    reportRecords = [];
    loadedReportEventId = null;
    reportGrouping = 'division';
    eventVersion += 1;
    reportVersion += 1;
    staffVersion += 1;
    clearPreview();
    pendingAction = null;
    staffEditor = null;
    attendanceEditor = null;
    operatorEditor = null;
    element('sign-in-view').hidden = false;
    element('workspace').hidden = true;
    element('session').hidden = true;
    element('account-email').textContent = '';
    element('password').value = '';
    element('active-event-state').textContent = 'STAFF CHECK-IN';
    element('active-event-title').textContent = 'Loading events…';
    element('active-event-details').textContent = '';
    element('view-active-report').hidden = true;
    element('manage-active-operators').hidden = true;
    element('close-active-event').hidden = true;
    element('roster-csv').value = '';
    element('report-search').value = '';
    element('staff-search').value = '';
    element('staff-status-filter').value = 'active';
    for (const id of ['event-form', 'staff-form', 'attendance-form']) element(id).reset();
    element('attendance-person').replaceChildren();
    element('operator-list').replaceChildren();
    element('operator-assignment-form').reset();
    element('attendance-overview').hidden = true;
    for (const id of ['event-rows', 'report-rows', 'attendance-bars', 'staff-rows', 'report-event']) {
        element(id).replaceChildren();
    }
    for (const id of ['refresh-events', 'refresh-staff']) {
        setButtonBusy(element(id), false);
    }
    for (const id of ['event-dialog', 'confirm-dialog', 'staff-dialog', 'attendance-dialog', 'operators-dialog']) {
        element(id).close();
    }
    for (const id of ['workspace-status', 'event-form-status', 'confirm-status', 'staff-form-status', 'attendance-form-status']) {
        setNotice(id, '');
    }
}

async function endSession() {
    clearWorkspace();
    if (demoMode) {
        sessionStorage.removeItem(demoSessionKey);
    } else if (auth?.currentUser) {
        await firebaseAuth.signOut(auth);
    }
}

async function initializeSession() {
    const signal = sessionController.signal;
    try {
        const account = await request('/api/admin/session');
        if (signal.aborted) return;
        element('account-email').textContent = account.email || account.name || '';
        element('session').hidden = false;
        element('sign-in-view').hidden = true;
        element('workspace').hidden = false;
        switchView('events', true);
        await loadEvents();
    } catch (error) {
        if (signal.aborted) return;
        await endSession();
        showFailure('auth-status', error);
    }
}

function signInFailure(error) {
    const messages = {
        'auth/invalid-credential': 'The email address or password is incorrect.',
        'auth/user-disabled': 'This admin account is disabled.',
        'auth/network-request-failed': 'Sign-in could not connect. Check your connection and try again.',
        'auth/too-many-requests': 'Too many attempts. Wait a moment and try again.',
    };
    setNotice('auth-status', messages[error.code] || error.message, 'error');
}

async function prepareAuth() {
    try {
        const config = await request('/api/config', { publicRequest: true });
        demoMode = config.demo;
        if (demoMode) {
            for (const id of ['email', 'password']) {
                element(id).hidden = true;
                element(id).required = false;
                document.querySelector(`label[for="${id}"]`).hidden = true;
            }
            element('submit-sign-in').textContent = 'Open demo admin';
            element('demo-note').textContent = 'Local demo mode uses sample data.';
            element('demo-note').hidden = false;
        } else {
            if (!config.firebase) throw new Error('Admin sign-in has yet to be configured.');
            const firebaseBase = `https://www.gstatic.com/firebasejs/${firebaseVersion}`;
            const [firebaseApp, authModule] = await Promise.all([
                import(`${firebaseBase}/firebase-app.js`),
                import(`${firebaseBase}/firebase-auth.js`),
            ]);
            firebaseAuth = authModule;
            auth = firebaseAuth.getAuth(firebaseApp.initializeApp(config.firebase));
            await firebaseAuth.setPersistence(auth, firebaseAuth.browserSessionPersistence);
            firebaseAuth.onAuthStateChanged(auth, (user) => {
                if (user) initializeSession();
                else if (!element('workspace').hidden) clearWorkspace();
            });
        }
        setNotice('auth-status', '');
        element('submit-sign-in').disabled = false;
        if (demoMode && sessionStorage.getItem(demoSessionKey)) await initializeSession();
    } catch (error) {
        signInFailure(error);
    }
}

function switchView(view, focus = false) {
    for (const button of navButtons) {
        const selected = button.dataset.view === view;
        element(`${button.dataset.view}-view`).hidden = !selected;
        if (selected) button.setAttribute('aria-current', 'page');
        else button.removeAttribute('aria-current');
    }
    setNotice('workspace-status', '');
    if (focus) element(`${view}-title`).focus();
}

function actionButton(label, callback) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button button-outline button-small';
    button.textContent = label;
    button.addEventListener('click', callback);
    return button;
}

function recordActions(name, edit, action, change, destructive = true) {
    const actions = document.createElement('div');
    actions.className = 'row-actions';
    const editButton = actionButton('Edit', edit);
    const changeButton = actionButton(action, change);
    editButton.setAttribute('aria-label', `Edit ${name}`);
    changeButton.setAttribute('aria-label', `${action} ${name}`);
    if (destructive) changeButton.classList.add('record-delete');
    actions.append(editButton, changeButton);
    return actions;
}

function makeCell(label, content) {
    const cell = document.createElement('td');
    cell.dataset.label = label;
    cell.setAttribute('role', 'cell');
    if (content instanceof Node) cell.append(content);
    else cell.textContent = content || '—';
    return cell;
}

function makeName(title, detail) {
    const heading = document.createElement('span');
    heading.className = 'table-name';
    heading.textContent = title;
    if (!detail) return heading;
    const subheading = document.createElement('span');
    subheading.className = 'table-detail';
    subheading.textContent = detail;
    const fragment = document.createDocumentFragment();
    fragment.append(heading, subheading);
    return fragment;
}

function badge(status) {
    const node = document.createElement('span');
    node.className = `pill pill-${status}`;
    node.textContent = statusLabels[status] || status;
    return node;
}

function formattedDate(iso, formatter) {
    if (!iso) return '';
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? '' : formatter.format(date);
}

function currentManilaDate() {
    return manilaDateTimeInput(new Date()).slice(0, 10);
}

function manilaDateTimeInput(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const parts = inputTimeDisplay.formatToParts(date);
    const fields = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    return `${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}:${fields.second}`;
}

function renderEvents() {
    const current = events.find(({ id }) => id === activeEventId);
    element('active-event-state').textContent = current ? 'CHECK-IN OPEN' : 'STAFF CHECK-IN';
    element('active-event-title').textContent = current?.name || 'No event open';
    element('active-event-details').textContent = current
        ? [formattedDate(current.startAt, dateDisplay), current.location].filter(Boolean).join(' · ') || 'Check-in is open.'
        : 'Open a draft event when staff are ready to check in.';
    element('view-active-report').hidden = !current;
    element('manage-active-operators').hidden = !current;
    element('close-active-event').hidden = !current;

    const rows = events.map((event) => {
        const row = document.createElement('tr');
        row.setAttribute('role', 'row');
        const actions = document.createElement('div');
        actions.className = 'row-actions';
        if (event.status === 'draft') {
            const button = actionButton('Open check-in', () => confirmEvent(event, 'open'));
            button.disabled = Boolean(activeEventId);
            if (activeEventId) button.title = 'Close the current event before opening another one.';
            actions.append(button);
        } else {
            actions.append(actionButton('View records', () => openReport(event.id)));
        }
        if (event.id !== 'legacy' && event.id !== activeEventId) {
            actions.append(actionButton('Operators', () => openOperatorEditor(event)));
        }
        row.append(
            makeCell('Event', makeName(event.name, event.location)),
            makeCell('Date', formattedDate(event.startAt, dateDisplay)),
            makeCell('Status', badge(event.status)),
            makeCell('Actions', actions),
        );
        return row;
    });
    element('event-rows').replaceChildren(...rows);
    element('events-empty').textContent = 'No events have been created yet.';
    element('events-empty').hidden = Boolean(rows.length);

    const select = element('report-event');
    const previous = select.value;
    select.replaceChildren(...events.map((event) => new Option(
        event.id === 'legacy' ? event.name : `${event.name} · ${statusLabels[event.status] || event.status}`, event.id,
    )));
    if (!events.length) select.add(new Option('No events available', ''));
    if (events.some(({ id }) => id === previous)) select.value = previous;
    else if (activeEventId) select.value = activeEventId;
    updateReportButtons();
}

async function loadEvents() {
    const button = element('refresh-events');
    const version = ++eventVersion;
    if (!button.disabled) setButtonBusy(button, true, 'Refreshing…');
    try {
        const result = await request('/api/admin/events');
        if (version !== eventVersion) return;
        events = result.events;
        activeEventId = result.activeEventId;
        renderEvents();
    } catch (error) {
        if (version !== eventVersion) return;
        showFailure('workspace-status', error);
        if (!events.length) {
            element('active-event-title').textContent = 'Events could not be loaded';
            element('active-event-details').textContent = 'Select Refresh to try again.';
            element('events-empty').textContent = 'No events are available to display.';
        }
    } finally {
        if (version === eventVersion) setButtonBusy(button, false);
    }
}

function confirmAction({ title, details, label, destructive = false, action }) {
    element('confirm-title').textContent = title;
    element('confirm-details').textContent = details;
    element('confirm-action').textContent = label;
    element('confirm-action').className = destructive ? 'button button-danger' : 'button button-primary';
    pendingAction = action;
    setNotice('confirm-status', '');
    element('confirm-dialog').showModal();
}

function confirmEvent(event, action) {
    const close = action === 'close';
    confirmAction({
        title: close ? 'Close this event?' : 'Open check-in?',
        details: close
            ? `Closing ${event.name} stops check-in and saves its attendance in the archive.`
            : `Assigned operators can record check-ins for ${event.name}.`,
        label: close ? 'Close & archive' : 'Open check-in',
        destructive: close,
        action: async () => {
            await request(`/api/admin/events/${encodeURIComponent(event.id)}/${action}`, { method: 'POST' });
            return {
                message: close ? 'Event closed. Its attendance is available in the archive.' : 'Check-in is now open.',
                refresh: loadEvents,
            };
        },
    });
}

function operatorPath(editor) {
    return `/api/admin/events/${encodeURIComponent(editor.id)}/operators`;
}

async function loadOperators(editor, message = '') {
    const { operators, editable } = await request(operatorPath(editor));
    if (operatorEditor !== editor || !element('operators-dialog').open) return;
    element('operator-assignment-form').hidden = !editable;
    element('operators-help').hidden = !editable;
    const rows = operators.map((operator) => {
        const row = document.createElement('li');
        const email = document.createElement('span');
        email.textContent = operator.email;
        row.append(email);
        if (editable) {
            const revoke = actionButton('Revoke access', () => revokeOperator(editor, operator, revoke));
            revoke.setAttribute('aria-label', `Revoke access for ${operator.email}`);
            row.append(revoke);
        }
        return row;
    });
    element('operator-list').replaceChildren(...rows);
    setNotice('operators-status', message || (rows.length ? '' : 'There are no assigned operators.'), message ? 'success' : 'info');
}

async function openOperatorEditor(event) {
    const editor = { id: event.id };
    operatorEditor = editor;
    element('operators-event').textContent = event.name;
    element('operator-assignment-form').reset();
    element('operator-assignment-form').hidden = true;
    element('operators-help').hidden = true;
    element('operator-list').replaceChildren();
    setNotice('operators-status', 'Loading operators…');
    element('operators-dialog').showModal();
    try {
        await loadOperators(editor);
    } catch (error) {
        if (operatorEditor === editor) showFailure('operators-status', error);
    }
}

async function revokeOperator(editor, operator, button) {
    setButtonBusy(button, true, 'Revoking…');
    try {
        await request(`${operatorPath(editor)}/${encodeURIComponent(operator.uid)}`, { method: 'DELETE' });
        await loadOperators(editor, 'Operator access revoked.');
        if (operatorEditor === editor) element('assignment-email').focus();
    } catch (error) {
        if (operatorEditor === editor) showFailure('operators-status', error);
    } finally {
        setButtonBusy(button, false);
    }
}

function searchText(value) {
    return value.toLocaleLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '');
}

function staffDivision(record) {
    return record.division || record.branch;
}

function matchingRows(rows, input) {
    const words = searchText(input.value.trim()).split(/[\s,]+/);
    return rows.filter((record) => {
        const text = searchText([record.staffName, record.division, record.branch].join(' '));
        return words.every((word) => text.includes(word));
    });
}

function recordsCount(filtered, total, singular, plural) {
    const noun = total === 1 ? singular : plural;
    const totalLabel = `${total.toLocaleString()} ${noun}`;
    return filtered === total ? totalLabel : `Showing ${filtered.toLocaleString()} of ${totalLabel}`;
}

function attendanceGroups(records, field) {
    const named = new Map();
    let missing = 0;
    for (const record of records) {
        const label = String(record[field] ?? '').trim().replace(/\s+/g, ' ');
        if (!label) {
            missing += 1;
            continue;
        }
        const key = label.normalize('NFKC').toLocaleLowerCase('en-PH');
        const group = named.get(key);
        if (group) group.count += 1;
        else named.set(key, { label, count: 1 });
    }
    const rows = [...named.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'en-PH'));
    if (missing) rows.push({ label: `No ${field} recorded`, count: missing });
    return { rows, represented: named.size };
}

function renderAttendanceOverview() {
    const total = reportRecords.length;
    const divisions = attendanceGroups(reportRecords, 'division');
    const branches = attendanceGroups(reportRecords, 'branch');
    const breakdown = reportGrouping === 'division' ? divisions : branches;

    element('attendance-total').textContent = total.toLocaleString('en-PH');
    element('attendance-divisions').textContent = divisions.represented.toLocaleString('en-PH');
    element('attendance-branches').textContent = branches.represented.toLocaleString('en-PH');
    element('attendance-breakdown-title').textContent = `Check-ins by ${reportGrouping}`;
    for (const button of groupingButtons) {
        button.setAttribute('aria-pressed', String(button.dataset.attendanceGroup === reportGrouping));
    }

    const chart = element('attendance-bars');
    chart.replaceChildren(...breakdown.rows.map(({ label, count }) => {
        const share = count / total;
        const row = document.createElement('li');
        const header = document.createElement('div');
        const name = document.createElement('span');
        const amount = document.createElement('span');
        const track = document.createElement('div');
        const fill = document.createElement('span');
        header.className = 'attendance-bar-label';
        name.textContent = label;
        amount.textContent = `${count.toLocaleString('en-PH')} · ${shareDisplay.format(share)}`;
        track.className = 'attendance-bar-track';
        track.setAttribute('aria-hidden', 'true');
        fill.style.width = `${share * 100}%`;
        track.append(fill);
        header.append(name, amount);
        row.append(header, track);
        return row;
    }));
    chart.hidden = total === 0;
    element('attendance-bars-empty').hidden = total > 0;
    element('attendance-overview').hidden = false;
}

function renderReport() {
    const matches = matchingRows(reportRecords, element('report-search'));
    element('report-summary').textContent = recordsCount(matches.length, reportRecords.length, 'check-in', 'check-ins');
    const rows = matches.map((record) => {
        const row = document.createElement('tr');
        row.setAttribute('role', 'row');
        row.append(
            makeCell('Staff name', makeName(record.staffName)),
            makeCell('Division', record.division || '—'),
            makeCell('Branch', record.branch || '—'),
            makeCell('Check-in time', record.checkedInByEmail
                ? makeName(formattedDate(record.timestamp, timestampDisplay), record.checkedInByEmail)
                : formattedDate(record.timestamp, timestampDisplay)),
            makeCell('Actions', recordActions(record.staffName, () => openAttendanceEditor(record),
                'Delete', () => confirmAttendanceDelete(record))),
        );
        return row;
    });
    element('report-rows').replaceChildren(...rows);
    element('report-empty').textContent = reportRecords.length
        ? 'No check-ins match your search.'
        : 'No check-ins have been recorded for this event.';
    element('report-empty').hidden = Boolean(rows.length);
}

function openReport(id) {
    switchView('attendance', true);
    if (id) element('report-event').value = id;
    element('report-search').value = '';
    loadReport();
}

function updateReportButtons(loading = false) {
    const selectedId = element('report-event').value;
    const available = Boolean(selectedId);
    element('report-search').disabled = !available || loading;
    element('refresh-report').disabled = !available || loading;
    element('export-report').disabled = !available || loading;
    element('add-check-in').disabled = !available || selectedId === 'legacy' || loading;
}

async function loadReport() {
    const id = element('report-event').value;
    const version = ++reportVersion;
    const empty = element('report-empty');
    const refreshing = Boolean(id && loadedReportEventId === id);
    setNotice('workspace-status', '');
    if (!refreshing) {
        reportRecords = [];
        loadedReportEventId = null;
        element('attendance-overview').hidden = true;
        element('report-rows').replaceChildren();
        element('report-summary').textContent = '';
        empty.hidden = false;
        empty.textContent = id ? 'Loading attendance…' : 'No events are available to report on.';
    }
    updateReportButtons(Boolean(id));
    if (!id) return;
    try {
        const result = await request(`/api/admin/events/${encodeURIComponent(id)}/attendance`);
        if (version !== reportVersion) return;
        reportRecords = result.records;
        loadedReportEventId = id;
        renderAttendanceOverview();
        renderReport();
    } catch (error) {
        if (version !== reportVersion) return;
        if (!refreshing) empty.textContent = 'Attendance could not be loaded. Select Refresh to try again.';
        showFailure('workspace-status', error);
    } finally {
        if (version === reportVersion) updateReportButtons();
    }
}

function renderStaff() {
    const status = element('staff-status-filter').value;
    const listed = staff.filter((member) => member.active === (status === 'active'));
    const matches = matchingRows(listed, element('staff-search'));
    element('staff-summary').textContent = recordsCount(matches.length, listed.length, `${status} employee`, `${status} employees`);
    const rows = matches.map((member) => {
        const row = document.createElement('tr');
        row.setAttribute('role', 'row');
        row.append(
            makeCell('Staff name', makeName(member.staffName)),
            makeCell('Division', member.division),
            makeCell('Branch', member.branch),
            makeCell('Status', badge(member.active ? 'active' : 'inactive')),
            makeCell('Actions', recordActions(member.staffName, () => openStaffEditor(member),
                member.active ? 'Remove' : 'Restore', () => confirmStaffStatus(member), member.active)),
        );
        return row;
    });
    element('staff-rows').replaceChildren(...rows);
    element('staff-empty').textContent = listed.length
        ? 'No employees match your search.'
        : `There are no ${status} staff.`;
    element('staff-empty').hidden = Boolean(rows.length);
}

async function loadStaff() {
    const button = element('refresh-staff');
    const version = ++staffVersion;
    if (!button.disabled) setButtonBusy(button, true, 'Refreshing…');
    try {
        const result = await request('/api/admin/staff');
        if (version !== staffVersion) return;
        staff = result.staff;
        renderStaff();
    } catch (error) {
        if (version !== staffVersion) return;
        showFailure('workspace-status', error);
        if (!staff.length) element('staff-empty').textContent = 'The staff roster could not be loaded.';
    } finally {
        if (version === staffVersion) setButtonBusy(button, false);
    }
}

function openStaffEditor(member = null) {
    staffEditor = { member };
    const form = element('staff-form');
    form.reset();
    for (const field of ['staffName', 'division', 'branch', 'position']) {
        form.elements[field].value = member?.[field] || '';
    }
    element('staff-dialog-title').textContent = member ? 'Edit staff' : 'Add staff';
    setNotice('staff-form-status', '');
    element('staff-dialog').showModal();
    element('staff-name-input').focus();
}

function confirmStaffStatus(member) {
    const remove = member.active;
    const path = `/api/admin/staff/${encodeURIComponent(member.employeeId)}`;
    confirmAction({
        title: remove ? 'Remove staff from the roster?' : 'Restore staff to the roster?',
        details: remove
            ? `${member.staffName} will be removed from staff check-in search. Recorded attendance is retained.`
            : `${member.staffName} will appear in staff check-in search again.`,
        label: remove ? 'Remove staff' : 'Restore staff',
        destructive: remove,
        action: async () => {
            await request(remove ? path : `${path}/restore`, {
                method: remove ? 'DELETE' : 'POST', body: { revision: member.revision },
            });
            return { message: remove ? 'Staff removed from check-in search.' : 'Staff restored.', refresh: loadStaff };
        },
    });
}

function fillAttendanceDetails(record) {
    const form = element('attendance-form');
    for (const field of ['staffName', 'division', 'branch']) form.elements[field].value = record?.[field] || '';
}

function renderAttendancePeople() {
    const select = element('attendance-person');
    const selected = select.value;
    const matches = matchingRows(attendanceEditor.roster, element('attendance-staff-search'));
    const previouslySelected = attendanceEditor.roster.find((record) => record.employeeId === selected);
    if (previouslySelected && !matches.includes(previouslySelected)) matches.unshift(previouslySelected);

    const placeholder = attendanceEditor.record ? 'Keep recorded staff member'
        : matches.length ? 'Choose a staff member' : 'No staff match';
    select.replaceChildren(new Option(placeholder, ''), ...matches.map((record) => {
        const label = [...new Set([record.staffName, record.division, record.branch, record.position,
            record.active ? '' : 'Removed'].filter(Boolean))].join(' · ');
        return new Option(label, record.employeeId);
    }));
    select.value = selected;
}

async function openAttendanceEditor(record = null) {
    const eventId = element('report-event').value;
    const event = events.find(({ id }) => id === eventId);
    if (!event || (!record && eventId === 'legacy')) return;

    const form = element('attendance-form');
    const dialog = element('attendance-dialog');
    const select = element('attendance-person');
    form.reset();
    fillAttendanceDetails(record);
    const time = element('attendance-time-input');
    time.value = manilaDateTimeInput(record ? record.timestamp : event.status === 'open' ? new Date() : null);
    const editor = { eventId, record, roster: [], initialTime: time.value };
    attendanceEditor = editor;
    element('attendance-dialog-title').textContent = record ? 'Edit check-in' : 'Add check-in';
    element('attendance-dialog-event').textContent = event.name;
    element('attendance-staff-search').value = '';
    element('attendance-staff-search').disabled = true;
    select.required = !record;
    select.disabled = true;
    select.replaceChildren(new Option('Loading staff…', ''));
    element('save-attendance').disabled = !record;
    setNotice('attendance-form-status', '');
    dialog.showModal();

    try {
        const { staff: roster } = await request('/api/admin/staff');
        if (attendanceEditor !== editor || !dialog.open) return;
        editor.roster = roster;
        renderAttendancePeople();
        select.disabled = false;
        element('attendance-staff-search').disabled = false;
        element('save-attendance').disabled = false;
    } catch (error) {
        if (attendanceEditor !== editor || !dialog.open) return;
        select.replaceChildren(new Option(record ? 'Keep recorded staff member' : 'Staff directory unavailable', ''));
        showFailure('attendance-form-status', error);
    }
}

function attendancePath(id, recordId) {
    const base = `/api/admin/events/${encodeURIComponent(id)}/attendance`;
    return recordId ? `${base}/${encodeURIComponent(recordId)}` : base;
}

function confirmAttendanceDelete(record) {
    const path = attendancePath(element('report-event').value, record.id);
    confirmAction({
        title: 'Delete this check-in?',
        details: `The check-in for ${record.staffName} will be removed from this event’s totals and CSV exports.`,
        label: 'Delete check-in', destructive: true,
        action: async () => {
            await request(path, { method: 'DELETE', body: { revision: record.revision } });
            return { message: 'Check-in deleted.', refresh: loadReport };
        },
    });
}

async function refreshAfterChange(refresh, message) {
    setNotice('workspace-status', '');
    await refresh();
    if (!element('workspace').hidden && element('workspace-status').hidden) {
        setNotice('workspace-status', message, 'success');
    }
}

async function saveRecord({ name, path, body, editing, refresh, message }) {
    const dialog = element(`${name}-dialog`);
    const button = element(`save-${name}`);
    if (button.disabled) return;
    setButtonBusy(button, true, 'Saving…');
    setDialogBusy(dialog, true);
    setNotice(`${name}-form-status`, '');
    try {
        await request(path, { method: editing ? 'PATCH' : 'POST', body });
        dialog.close();
        await refreshAfterChange(refresh, message);
    } catch (error) {
        showFailure(`${name}-form-status`, error);
    } finally {
        setButtonBusy(button, false);
        setDialogBusy(dialog, false);
    }
}

function clearPreview() {
    previewCsv = '';
    previewRevision = '';
    previewVersion += 1;
    element('import-review').hidden = true;
    element('import-summary').textContent = '';
    element('import-issues').replaceChildren();
    element('apply-import').disabled = true;
}

function setDialogBusy(dialog, busy) {
    dialog.toggleAttribute('data-busy', busy);
    for (const button of dialog.querySelectorAll('[data-close]')) button.disabled = busy;
}

function renderPreview({ summary, rows }) {
    const counts = [
        `${summary.add} new`,
        `${summary.update} updated`,
        `${summary.unchanged} unchanged`,
        `${summary.invalid} with errors`,
    ];
    element('import-review').hidden = false;
    element('import-summary').textContent = counts.join(' · ');
    const entries = rows.filter(({ action }) => action !== 'unchanged').map((row) => {
        const item = document.createElement('li');
        const description = [row.staffName, staffDivision(row)].filter(Boolean).join(' · ');
        item.textContent = [
            `Row ${row.line}`,
            changeLabels[row.action] || row.action,
            description,
            row.message,
        ].filter(Boolean).join(' — ');
        return item;
    });
    element('import-issues').replaceChildren(...entries);
    element('import-issues').hidden = !entries.length;
    element('apply-import').disabled = Boolean(summary.invalid || !(summary.add || summary.update));
}

for (const button of navButtons) {
    button.addEventListener('click', () => {
        const view = button.dataset.view;
        if (view === 'attendance') {
            openReport();
        } else {
            switchView(view, true);
            if (view === 'staff') loadStaff();
        }
    });
}

element('sign-in-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = element('submit-sign-in');
    setButtonBusy(button, true, 'Signing in…');
    setNotice('auth-status', '');
    try {
        if (demoMode) {
            sessionStorage.setItem(demoSessionKey, '1');
            await initializeSession();
        } else {
            await firebaseAuth.signInWithEmailAndPassword(auth, element('email').value.trim(), element('password').value);
            element('password').value = '';
        }
    } catch (error) {
        signInFailure(error);
    } finally {
        setButtonBusy(button, false);
    }
});

element('sign-out').addEventListener('click', async () => {
    try {
        await endSession();
        element(demoMode ? 'submit-sign-in' : 'email').focus();
    } catch (error) {
        signInFailure(error);
    }
});

element('show-event-form').addEventListener('click', () => {
    element('event-form').reset();
    element('event-date').value = currentManilaDate();
    setNotice('event-form-status', '');
    element('event-dialog').showModal();
    element('event-name').focus();
});

element('event-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const button = element('save-event');
    const dialog = element('event-dialog');
    setButtonBusy(button, true, 'Creating…');
    setDialogBusy(dialog, true);
    setNotice('event-form-status', '');
    try {
        await request('/api/admin/events', {
            method: 'POST',
            body: {
                name: form.get('name').trim(),
                location: form.get('venue').trim(),
                startAt: `${form.get('date')}T00:00:00+08:00`,
            },
        });
        dialog.close();
        setNotice('workspace-status', 'Event created. Open check-in when staff are ready.', 'success');
        await loadEvents();
    } catch (error) {
        showFailure('event-form-status', error);
    } finally {
        setButtonBusy(button, false);
        setDialogBusy(dialog, false);
    }
});

for (const button of document.querySelectorAll('[data-close]')) {
    button.addEventListener('click', () => element(button.dataset.close).close());
}
for (const dialog of document.querySelectorAll('dialog')) {
    dialog.addEventListener('cancel', (event) => {
        if (dialog.hasAttribute('data-busy')) event.preventDefault();
    });
}

element('confirm-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!pendingAction) return;
    const button = element('confirm-action');
    const dialog = element('confirm-dialog');
    setButtonBusy(button, true, 'Working…');
    setDialogBusy(dialog, true);
    setNotice('confirm-status', '');
    try {
        const { message, refresh } = await pendingAction();
        dialog.close();
        await refreshAfterChange(refresh, message);
        if (!element('workspace').hidden && document.activeElement === document.body) {
            const view = navButtons.find((button) => button.hasAttribute('aria-current'))?.dataset.view;
            element(`${view}-title`)?.focus();
        }
    } catch (error) {
        showFailure('confirm-status', error);
    } finally {
        setButtonBusy(button, false);
        setDialogBusy(dialog, false);
    }
});

element('confirm-dialog').addEventListener('close', (event) => {
    if (!event.currentTarget.open) pendingAction = null;
});
element('staff-dialog').addEventListener('close', (event) => {
    if (!event.currentTarget.open) staffEditor = null;
});
element('attendance-dialog').addEventListener('close', (event) => {
    if (!event.currentTarget.open) attendanceEditor = null;
});
element('operators-dialog').addEventListener('close', (event) => {
    if (!event.currentTarget.open) operatorEditor = null;
});
element('manage-active-operators').addEventListener('click', () => {
    const event = events.find(({ id }) => id === activeEventId);
    if (event) openOperatorEditor(event);
});
element('operator-assignment-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const editor = operatorEditor;
    if (!editor) return;
    const button = element('assign-operator');
    setButtonBusy(button, true, 'Assigning…');
    setDialogBusy(element('operators-dialog'), true);
    try {
        await request(operatorPath(editor), { method: 'POST', body: { email: element('assignment-email').value } });
        element('assignment-email').value = '';
        await loadOperators(editor, 'Operator assigned to this event.');
    } catch (error) {
        if (operatorEditor === editor) showFailure('operators-status', error);
    } finally {
        setButtonBusy(button, false);
        setDialogBusy(element('operators-dialog'), false);
    }
});
element('add-staff').addEventListener('click', () => openStaffEditor());
element('staff-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (!staffEditor) return;
    const { member } = staffEditor;
    const body = Object.fromEntries(new FormData(event.currentTarget));
    if (member) body.revision = member.revision;
    saveRecord({ name: 'staff', path: member ? `/api/admin/staff/${encodeURIComponent(member.employeeId)}` : '/api/admin/staff',
        body, editing: Boolean(member), refresh: loadStaff, message: member ? 'Staff updated.' : 'Staff added.' });
});
element('add-check-in').addEventListener('click', () => openAttendanceEditor());
element('attendance-staff-search').addEventListener('input', () => renderAttendancePeople());
element('attendance-person').addEventListener('change', (event) => {
    if (!attendanceEditor) return;
    const member = attendanceEditor.roster.find((record) => record.employeeId === event.currentTarget.value);
    fillAttendanceDetails(member || attendanceEditor.record);
});
element('attendance-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (!attendanceEditor) return;
    const { eventId, record, initialTime } = attendanceEditor;
    const { localTime, ...body } = Object.fromEntries(new FormData(event.currentTarget));
    body.timestamp = record?.timestamp && localTime === initialTime ? record.timestamp : `${localTime}+08:00`;
    if (record) body.revision = record.revision;
    saveRecord({ name: 'attendance', path: attendancePath(eventId, record?.id), body, editing: Boolean(record),
        refresh: loadReport, message: record ? 'Check-in updated.' : 'Check-in added.' });
});
element('refresh-events').addEventListener('click', loadEvents);
element('view-active-report').addEventListener('click', () => openReport(activeEventId));
element('close-active-event').addEventListener('click', () => {
    const current = events.find(({ id }) => id === activeEventId);
    if (current) confirmEvent(current, 'close');
});
element('report-event').addEventListener('change', loadReport);
for (const button of groupingButtons) {
    button.addEventListener('click', () => {
        reportGrouping = button.dataset.attendanceGroup;
        renderAttendanceOverview();
    });
}
element('report-search').addEventListener('input', renderReport);
element('refresh-report').addEventListener('click', loadReport);

element('export-report').addEventListener('click', async () => {
    const id = element('report-event').value;
    if (!id) return;
    const button = element('export-report');
    setButtonBusy(button, true, 'Preparing CSV…');
    try {
        const response = await request(`/api/admin/events/${encodeURIComponent(id)}/export`, { download: true });
        const filename = response.headers.get('content-disposition')?.match(/filename="?([^";]+)"?/i)?.[1];
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement('a');
        link.href = url;
        link.download = filename || 'attendance.csv';
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
        showFailure('workspace-status', error);
    } finally {
        setButtonBusy(button, false);
        updateReportButtons();
    }
});

element('staff-search').addEventListener('input', renderStaff);
element('staff-status-filter').addEventListener('change', renderStaff);
element('refresh-staff').addEventListener('click', loadStaff);
element('roster-csv').addEventListener('change', clearPreview);

element('import-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const file = element('roster-csv').files[0];
    if (!file) return;
    clearPreview();
    const version = previewVersion;
    setNotice('workspace-status', '');
    const button = element('preview-import');
    setButtonBusy(button, true, 'Reading roster…');
    try {
        const maximumBytes = 220 * 1024;
        if (file.size >= maximumBytes) throw new Error('The roster file is too large. Split it into smaller CSV files.');
        const csv = await file.text();
        if (version !== previewVersion) return;
        const encoded = new TextEncoder().encode(JSON.stringify({ csv }));
        if (encoded.length >= maximumBytes) throw new Error('The roster file is too large. Split it into smaller CSV files.');
        const result = await request('/api/admin/staff/preview', { method: 'POST', body: { csv } });
        if (version !== previewVersion) return;
        previewCsv = csv;
        previewRevision = result.revision;
        renderPreview(result);
    } catch (error) {
        if (version === previewVersion) showFailure('workspace-status', error);
    } finally {
        setButtonBusy(button, false);
    }
});

element('apply-import').addEventListener('click', () => {
    const csv = previewCsv;
    const revision = previewRevision;
    if (!csv || !revision) return;
    confirmAction({
        title: 'Apply this roster update?',
        details: 'The validated rows will update the staff directory used for check-in.',
        label: 'Apply update',
        action: async () => {
            let result;
            try {
                result = await request('/api/admin/staff/import', { method: 'POST', body: { csv, revision } });
            } catch (error) {
                if (error.status === 409) clearPreview();
                throw error;
            }
            element('roster-csv').value = '';
            clearPreview();
            return {
                message: `Roster updated. ${result.summary.add} added and ${result.summary.update} updated.`,
                refresh: loadStaff,
            };
        },
    });
});

prepareAuth();
