const byId = id => document.getElementById(id);
const elements = {
  eventName: document.getElementById('event-name'),
  eventDescription: document.getElementById('event-description'),
  eventStatus: document.getElementById('event-status'),
  eventStatusLabel: document.getElementById('event-status-label'),
  eventDetails: document.getElementById('event-details'),
  eventDateRow: document.getElementById('event-date-row'),
  eventDate: document.getElementById('event-date'),
  eventLocationRow: document.getElementById('event-location-row'),
  eventLocation: document.getElementById('event-location'),
  checkInDescription: document.getElementById('check-in-description'),
  form: document.getElementById('check-in-form'),
  input: document.getElementById('staff-name'),
  matches: document.getElementById('name-matches'),
  searchStatus: document.getElementById('name-search-status'),
  selectedPerson: document.getElementById('selected-person'),
  selectedName: document.getElementById('selected-name'),
  selectedDetails: document.getElementById('selected-details'),
  changeSelection: document.getElementById('change-selection'),
  operatorForm: byId('operator-form'),
  operatorEmail: byId('operator-email'),
  operatorPassword: byId('operator-password'),
  operatorSession: byId('operator-session'),
  verifyEmail: byId('verify-operator-email'),
  confirmation: byId('confirm-check-in'),
  submit: document.getElementById('submit-button'),
  feedback: document.getElementById('check-in-feedback'),
  refresh: document.getElementById('refresh-button'),
};

const manilaDateTime = new Intl.DateTimeFormat('en-PH', {
  timeZone: 'Asia/Manila',
  dateStyle: 'medium',
  timeStyle: 'short',
});

const manilaDate = new Intl.DateTimeFormat('en-PH', {
  timeZone: 'Asia/Manila',
  dateStyle: 'medium',
});

let currentEvent = null;
let selectedStaff = null;
let searchTimer;
let searchController;
let firebaseAuth;
let auth;
let authReady = false;
let operator = null;
let demo = false;
let eventVersion = 0;
const demoSessionKey = 'bansalancoop-check-in-demo';

async function requestJson(path, options = {}, freshToken = false) {
  const headers = new Headers(options.headers);
  if (path !== '/api/config') {
    let token;
    try {
      token = demo ? 'attendance-demo-admin' : await operator?.getIdToken(freshToken);
    } catch (error) {
      if (['auth/user-token-expired', 'auth/user-disabled', 'auth/invalid-user-token'].includes(error.code)) {
        error.code = 'AUTH_REQUIRED';
      }
      throw error;
    }
    if (token) headers.set('Authorization', `Bearer ${token}`);
  }
  const response = await fetch(path, {cache: 'no-store', ...options, headers});
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.message || 'The request did not complete. Please try again.');
    error.code = data.code;
    throw error;
  }
  return data;
}

function formatTime(value, format = manilaDateTime) {
  const time = typeof value === 'string' && new Date(value);
  return time && Number.isFinite(time.getTime()) ? format.format(time) : '';
}

function clearFeedback() {
  elements.feedback.hidden = true;
  elements.feedback.replaceChildren();
}

function showFeedback(type, title, message) {
  const heading = document.createElement('strong');
  const detail = document.createElement('p');
  heading.textContent = title;
  detail.textContent = message;
  elements.feedback.dataset.tone = type;
  elements.feedback.hidden = false;
  elements.feedback.replaceChildren(heading, detail);
}

function renderEvent(state, event = null) {
  currentEvent = event;
  elements.eventStatus.dataset.state = state;
  elements.form.hidden = state !== 'open';
  elements.operatorForm.hidden = state !== 'locked' || !authReady;
  elements.verifyEmail.hidden = state !== 'verify';
  elements.refresh.hidden = ['open', 'loading', 'locked'].includes(state);
  byId('check-in-title').textContent = operator ? 'Staff check-in' : 'Operator sign-in';

  const date = formatTime(event?.startAt, manilaDate);
  elements.eventDate.textContent = date;
  elements.eventDateRow.hidden = !date;
  elements.eventLocation.textContent = event?.location || '';
  elements.eventLocationRow.hidden = !event?.location;
  elements.eventDetails.hidden = !date && !event?.location;

  const copy = {
    loading: ['Checking event status', 'Event attendance', 'Checking for a BansalanCoop event.', 'Getting the latest event details.'],
    locked: ['Operator access', 'Event attendance', 'Assigned operators record attendance at the event.', 'Use your assigned check-in account.'],
    open: ['Check-in open', event?.name, '', 'Find the attendee and record their check-in.'],
    closed: ['Check-in closed', 'No event is open', 'The event organizer will open check-in when the next event begins.', 'Refresh this page when your organizer announces that check-in is open.'],
    unassigned: ['Access required', 'Event attendance', 'An administrator assigns check-in operators to each event.', 'Ask the event administrator to assign this account, then select Refresh event.'],
    verify: ['Email verification required', 'Event attendance', 'Verify your email before recording attendance.', 'Open the verification email, then return here and select Refresh event.'],
    error: ['Connection issue', 'Event unavailable', 'We could not load the current event.', 'Check your connection, then refresh the event details.'],
  };
  const [status, title, description, instruction] = copy[state];
  elements.eventStatusLabel.textContent = status;
  elements.eventName.textContent = title;
  elements.eventDescription.textContent = description;
  elements.eventDescription.hidden = !description;
  elements.checkInDescription.textContent = instruction;
}

async function accessError(error) {
  if (error.code === 'AUTH_REQUIRED') {
    await endOperatorSession();
    showFeedback('info', 'Sign in again', 'Your operator session has expired.');
    return true;
  }
  if (error.code === 'OPERATOR_REQUIRED' || error.code === 'EMAIL_VERIFICATION_REQUIRED') {
    resetSelection();
    clearFeedback();
    renderEvent(error.code === 'OPERATOR_REQUIRED' ? 'unassigned' : 'verify');
    return true;
  }
  return false;
}

async function loadEvent(freshToken = false) {
  const version = ++eventVersion;
  resetSelection();
  if (!operator) {
    renderEvent('locked');
    return;
  }
  renderEvent('loading');
  try {
    const {event} = await requestJson('/api/event', {}, freshToken);
    if (version !== eventVersion) return;
    renderEvent(event ? 'open' : 'closed', event);
  } catch (error) {
    if (version !== eventVersion) return;
    if (!(await accessError(error))) renderEvent('error');
  }
}

function setOperator(user) {
  operator = user;
  elements.operatorSession.hidden = !user;
  byId('operator-account').textContent = user?.email || '';
  elements.operatorPassword.value = '';
  clearFeedback();
  void loadEvent();
}

async function endOperatorSession() {
  setOperator(null);
  if (demo) sessionStorage.removeItem(demoSessionKey);
  else if (auth.currentUser) await firebaseAuth.signOut(auth);
}

async function prepareOperator() {
  try {
    const config = await requestJson('/api/config');
    demo = config.demo;
    if (demo) {
      byId('operator-password-group').hidden = true;
      elements.operatorPassword.required = false;
      elements.operatorEmail.hidden = true;
      elements.operatorEmail.required = false;
      elements.operatorForm.querySelector('label[for="operator-email"]').hidden = true;
      byId('reset-operator-password').hidden = true;
      byId('sign-in-operator').textContent = 'Open demo check-in';
      authReady = true;
      setOperator(sessionStorage.getItem(demoSessionKey) ? { email: 'Demo operator' } : null);
      return;
    }
    if (!config.firebase) throw new Error('Operator sign-in is unavailable.');
    const sdk = 'https://www.gstatic.com/firebasejs/13.4.0';
    const [firebaseApp, authModule] = await Promise.all([
      import(`${sdk}/firebase-app.js`), import(`${sdk}/firebase-auth.js`),
    ]);
    firebaseAuth = authModule;
    auth = firebaseAuth.getAuth(firebaseApp.initializeApp(config.firebase, 'event-check-in'));
    await firebaseAuth.setPersistence(auth, firebaseAuth.browserSessionPersistence);
    authReady = true;
    firebaseAuth.onAuthStateChanged(auth, user => setOperator(user));
  } catch {
    renderEvent('error');
  }
}

elements.operatorForm.addEventListener('submit', async event => {
  event.preventDefault();
  clearFeedback();
  const button = byId('sign-in-operator');
  button.disabled = true;
  try {
    if (demo) {
      sessionStorage.setItem(demoSessionKey, '1');
      setOperator({ email: 'Demo operator' });
    } else {
      await firebaseAuth.signInWithEmailAndPassword(auth, elements.operatorEmail.value.trim(), elements.operatorPassword.value);
    }
  } catch (error) {
    const message = error.code === 'auth/too-many-requests' ? 'Wait a moment and try again.' : 'Check the email address and password for your operator account.';
    showFeedback('error', 'Sign-in failed', message);
  } finally {
    button.disabled = false;
  }
});

byId('reset-operator-password').addEventListener('click', async event => {
  if (!elements.operatorEmail.reportValidity()) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await firebaseAuth.sendPasswordResetEmail(auth, elements.operatorEmail.value.trim());
    showFeedback('info', 'Check your email', 'If your account is registered, Firebase will send a password setup link.');
  } catch (error) {
    if (error.code === 'auth/user-not-found') {
      showFeedback('info', 'Check your email', 'If your account is registered, Firebase will send a password setup link.');
    } else {
      showFeedback('error', 'Could not send the link', 'Check your connection or try again in a moment.');
    }
  } finally {
    button.disabled = false;
  }
});

elements.verifyEmail.addEventListener('click', async () => {
  elements.verifyEmail.disabled = true;
  try {
    await firebaseAuth.sendEmailVerification(operator);
    showFeedback('info', 'Verification email sent', 'Open it, then select Refresh event here.');
  } catch {
    showFeedback('error', 'Could not send verification email', 'Check your connection or try again in a moment.');
  } finally {
    elements.verifyEmail.disabled = false;
  }
});

byId('sign-out-operator').addEventListener('click', () => {
  endOperatorSession().catch(() => showFeedback('error', 'Sign-out did not finish', 'Try signing out again.'));
});

function personDetails(person) {
  return [...new Set([person.division, person.branch, person.position].filter(Boolean))].join(' · ');
}

function clearMatches() {
  clearTimeout(searchTimer);
  searchController?.abort();
  elements.matches.replaceChildren();
  elements.matches.hidden = true;
}

function resetSelection(clearName = true) {
  if (elements.confirmation.open) elements.confirmation.close();
  clearMatches();
  selectedStaff = null;
  if (clearName) elements.input.value = '';
  elements.selectedPerson.hidden = true;
  elements.searchStatus.hidden = false;
  elements.searchStatus.textContent = 'Enter at least two letters, then select the attendee.';
  elements.submit.disabled = true;
}

function selectStaff(person) {
  clearMatches();
  selectedStaff = person;
  elements.input.value = person.staffName;
  elements.selectedName.textContent = person.staffName;
  elements.selectedDetails.textContent = personDetails(person);
  elements.selectedDetails.hidden = !elements.selectedDetails.textContent;
  elements.selectedPerson.hidden = false;
  elements.searchStatus.hidden = true;
  elements.submit.disabled = false;
  elements.submit.focus();
}

function renderMatches(matches) {
  const options = matches.map((person) => {
    const option = document.createElement('li');
    const button = document.createElement('button');
    const name = document.createElement('strong');
    name.textContent = person.staffName;
    button.type = 'button';
    button.append(name);
    const details = personDetails(person);
    if (details) {
      const subtitle = document.createElement('span');
      subtitle.textContent = details;
      button.append(subtitle);
    }
    button.addEventListener('click', () => selectStaff(person));
    option.append(button);
    return option;
  });
  elements.matches.replaceChildren(...options);
  elements.matches.hidden = !options.length;
  elements.searchStatus.textContent = options.length
    ? 'Select the attendee. Keep typing to narrow the list.'
    : 'No names found. Try a different spelling or search by last name.';
}

function queueSearch() {
  clearFeedback();
  resetSelection(false);
  const query = elements.input.value.trim();
  if (!currentEvent || query.length < 2) return;

  const eventId = currentEvent.id;
  const controller = new AbortController();
  searchController = controller;
  elements.searchStatus.textContent = 'Finding names…';
  searchTimer = setTimeout(async () => {
    try {
      const {matches} = await requestJson('/api/staff/search', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({eventId, query}),
        signal: controller.signal,
      });
      if (!controller.signal.aborted) renderMatches(matches);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (await accessError(error)) return;
      if (error.code === 'EVENT_CLOSED' || error.code === 'EVENT_CHANGED') {
        await loadEvent();
        showFeedback('info', 'Check-in status changed', 'Review the event shown on this page before trying again.');
      } else {
        elements.searchStatus.textContent = 'Search is unavailable. Check your connection and try typing again.';
      }
    }
  }, 250);
}

elements.form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!operator || !currentEvent || !selectedStaff || elements.submit.disabled || elements.confirmation.open) return;

  const details = byId('confirmation-details');
  byId('confirmation-person').textContent = selectedStaff.staffName;
  details.textContent = personDetails(selectedStaff);
  details.hidden = !details.textContent;
  byId('confirmation-event').textContent = currentEvent.name;
  elements.confirmation.showModal();
});

byId('cancel-check-in').addEventListener('click', () => elements.confirmation.close());
byId('approve-check-in').addEventListener('click', () => {
  if (!elements.confirmation.open) return;
  elements.confirmation.close();
  if (!operator || !currentEvent || !selectedStaff || elements.submit.disabled) return;
  void recordCheckIn(currentEvent.id, selectedStaff);
});

async function recordCheckIn(eventId, person) {
  clearFeedback();
  elements.submit.disabled = true;
  elements.changeSelection.disabled = true;
  elements.input.readOnly = true;
  elements.form.setAttribute('aria-busy', 'true');
  const originalLabel = [...elements.submit.childNodes];
  const session = operator;
  elements.submit.textContent = 'Recording attendance…';

  try {
    const result = await requestJson('/api/attend', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({eventId, staffKey: person.staffKey}),
    });
    if (session !== operator) return;
    const staff = [result.staffName, personDetails(result) || personDetails(person)].filter(Boolean).join(' · ');
    const time = formatTime(result.timestamp);
    const detail = [staff, time].filter(Boolean).join(' · ');
    if (result.status === 'already_recorded') {
      showFeedback('info', 'Already checked in', detail);
    } else {
      showFeedback('success', 'Attendance recorded', detail);
    }
    resetSelection();
  } catch (error) {
    if (session !== operator || await accessError(error)) return;
    if (error.code === 'EVENT_CLOSED' || error.code === 'EVENT_CHANGED') {
      await loadEvent();
      showFeedback('info', 'Check-in status changed', 'Review the event shown on this page before trying again.');
    } else if (['STAFF_NOT_FOUND', 'INVALID_INPUT', 'INVALID_SELECTION'].includes(error.code)) {
      resetSelection(false);
      queueSearch();
      showFeedback('error', 'Select the attendee again', 'The selection expired or the roster was updated.');
      elements.input.focus();
    } else if (error.code === 'STAFF_CONFLICT') {
      showFeedback('error', 'Employee record needs review', 'Ask the event organizer to verify your employee record.');
    } else {
      showFeedback('error', 'We couldn’t confirm this check-in', 'Check your connection and try again.');
    }
  } finally {
    elements.submit.replaceChildren(...originalLabel);
    elements.submit.disabled = !selectedStaff;
    elements.changeSelection.disabled = false;
    elements.input.readOnly = false;
    elements.form.removeAttribute('aria-busy');
  }
}

elements.input.addEventListener('input', queueSearch);
elements.input.addEventListener('keydown', (event) => {
  const firstMatch = elements.matches.querySelector('button');
  if (event.key === 'ArrowDown' && firstMatch) {
    event.preventDefault();
    firstMatch.focus();
  }
});
elements.matches.addEventListener('keydown', (event) => {
  const current = event.target.closest('li');
  if (!current) return;
  const nextOption = event.key === 'ArrowDown' ? current.nextElementSibling : current.previousElementSibling;
  if (event.key === 'Escape' || (event.key === 'ArrowUp' && !nextOption)) {
    event.preventDefault();
    elements.input.focus();
  } else if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
    event.preventDefault();
    nextOption?.querySelector('button')?.focus();
  }
});
elements.changeSelection.addEventListener('click', () => {
  clearFeedback();
  resetSelection();
  elements.input.focus();
});
elements.refresh.addEventListener('click', () => {
  clearFeedback();
  if (authReady) loadEvent(true);
  else prepareOperator();
});

prepareOperator();
