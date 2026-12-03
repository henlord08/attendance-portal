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

async function requestJson(path, options) {
  const response = await fetch(path, {cache: 'no-store', ...options});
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
  elements.refresh.hidden = state === 'open' || state === 'loading';

  const date = formatTime(event?.startAt, manilaDate);
  elements.eventDate.textContent = date;
  elements.eventDateRow.hidden = !date;
  elements.eventLocation.textContent = event?.location || '';
  elements.eventLocationRow.hidden = !event?.location;
  elements.eventDetails.hidden = !date && !event?.location;

  const copy = {
    loading: ['Checking event status', 'Event attendance', 'Checking for a BansalanCoop event.', 'Getting the latest event details.'],
    open: ['Check-in open', event?.name, '', 'Find your name to record your attendance for this event.'],
    closed: ['Check-in closed', 'No event is open', 'The event organizer will open check-in when the next event begins.', 'Refresh this page when your organizer announces that check-in is open.'],
    error: ['Connection issue', 'Event unavailable', 'We could not load the current event.', 'Check your connection, then refresh the event details.'],
  };
  const [status, title, description, instruction] = copy[state];
  elements.eventStatusLabel.textContent = status;
  elements.eventName.textContent = title;
  elements.eventDescription.textContent = description;
  elements.eventDescription.hidden = !description;
  elements.checkInDescription.textContent = instruction;
}

async function loadEvent() {
  resetSelection();
  renderEvent('loading');
  try {
    const {event} = await requestJson('/api/event');
    renderEvent(event ? 'open' : 'closed', event);
  } catch {
    renderEvent('error');
  }
}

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
  clearMatches();
  selectedStaff = null;
  if (clearName) elements.input.value = '';
  elements.selectedPerson.hidden = true;
  elements.searchStatus.hidden = false;
  elements.searchStatus.textContent = 'Enter at least two letters, then choose your name.';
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
    ? 'Choose your name from the results. Keep typing to narrow the list.'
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
      if (error.code === 'EVENT_CLOSED' || error.code === 'EVENT_CHANGED') {
        await loadEvent();
        showFeedback('info', 'Check-in status changed', 'Review the event shown on this page before trying again.');
      } else {
        elements.searchStatus.textContent = 'Search is unavailable. Check your connection and try typing again.';
      }
    }
  }, 250);
}

elements.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!currentEvent || !selectedStaff || elements.submit.disabled) return;

  clearFeedback();
  elements.submit.disabled = true;
  elements.changeSelection.disabled = true;
  elements.input.readOnly = true;
  elements.form.setAttribute('aria-busy', 'true');
  const originalLabel = [...elements.submit.childNodes];
  elements.submit.textContent = 'Recording attendance…';

  try {
    const result = await requestJson('/api/attend', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({eventId: currentEvent.id, staffKey: selectedStaff.staffKey}),
    });
    const staff = [result.staffName, personDetails(result) || personDetails(selectedStaff)].filter(Boolean).join(' · ');
    const time = formatTime(result.timestamp);
    const detail = [staff, time].filter(Boolean).join(' · ');
    if (result.status === 'already_recorded') {
      showFeedback('info', 'You’re already checked in', detail);
    } else {
      showFeedback('success', 'Attendance recorded', detail);
    }
    resetSelection();
  } catch (error) {
    if (error.code === 'EVENT_CLOSED' || error.code === 'EVENT_CHANGED') {
      await loadEvent();
      showFeedback('info', 'Check-in status changed', 'Review the event shown on this page before trying again.');
    } else if (['STAFF_NOT_FOUND', 'INVALID_INPUT', 'INVALID_SELECTION'].includes(error.code)) {
      resetSelection(false);
      queueSearch();
      showFeedback('error', 'Choose your name again', 'Your selection expired or the roster was updated.');
      elements.input.focus();
    } else if (error.code === 'STAFF_CONFLICT') {
      showFeedback('error', 'Employee record needs review', 'Ask the event organizer to verify your employee record.');
    } else {
      showFeedback('error', 'We couldn’t confirm your check-in', 'Check your connection and try again.');
    }
  } finally {
    elements.submit.replaceChildren(...originalLabel);
    elements.submit.disabled = !selectedStaff;
    elements.changeSelection.disabled = false;
    elements.input.readOnly = false;
    elements.form.removeAttribute('aria-busy');
  }
});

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
  loadEvent();
});

loadEvent();
