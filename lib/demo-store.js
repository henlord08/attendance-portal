const { randomUUID } = require('node:crypto');
const { AppError } = require('./errors');
const { canonicalId, matchStaff, reviewStaffRows } = require('./roster-csv');
const { withRevision, staffForAdmin, requireRevision, planStaffChange, attendanceDetails } = require('./admin-records');
const { requireOperator } = require('./check-in-access');

function createDemoStore({ now = () => new Date() } = {}) {
    const sampleStaff = [
        { employeeId: '000101', staffName: 'Alex Rivera', branch: 'Main Office', division: 'Member Relations', position: '', active: true },
        { employeeId: '000102', staffName: 'Mika Reyes', branch: 'Operations', division: '', position: '', active: true },
        { employeeId: '000103', staffName: 'Sam Bautista', branch: 'Member Services', division: '', position: '', active: true },
        { employeeId: '000104', staffName: 'Alex Rivera', branch: 'North Branch', division: 'Member Relations', position: '', active: true },
    ];
    const staff = new Map(sampleStaff.map(person => [person.employeeId, person]));
    const openedAt = now().toISOString();
    const activeEvent = {
        id: 'demo-staff-assembly',
        name: 'Staff General Assembly',
        location: 'BansalanCoop Function Hall',
        startAt: openedAt,
        createdAt: openedAt,
        openedAt,
        closedAt: null,
        status: 'open',
    };
    const previousDate = new Date(now().getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const previousEvent = {
        id: 'demo-wellness-day',
        name: 'Staff Wellness Day',
        location: 'Activity Center',
        startAt: previousDate,
        createdAt: previousDate,
        openedAt: previousDate,
        closedAt: previousDate,
        status: 'closed',
    };
    const events = new Map([[activeEvent.id, activeEvent], [previousEvent.id, previousEvent]]);
    const attendance = new Map([
        [activeEvent.id, new Map()],
        [previousEvent.id, new Map(sampleStaff.map(({ active, ...person }) => [
            person.employeeId,
            { ...person, timestamp: previousDate },
        ]))],
        ['legacy', new Map([['000103', {
            employeeId: '000103', staffName: 'Sam Bautista', branch: 'Member Services', division: '', position: '', timestamp: previousDate,
        }]])],
    ]);
    let activeEventId = activeEvent.id;
    const operators = new Map();

    function findEvent(id) {
        const event = events.get(id);
        if (!event) throw new AppError(404, 'EVENT_NOT_FOUND', 'Event was not found.');
        return event;
    }

    function requireActiveEvent(eventId) {
        if (!activeEventId) throw new AppError(409, 'EVENT_CLOSED', 'Check-in is closed.');
        if (eventId !== activeEventId) {
            throw new AppError(409, 'EVENT_CHANGED', 'This event is no longer open for check-in.');
        }
        return events.get(eventId);
    }

    function authorizeOperator(eventId, identity) {
        if (identity.admin !== true) requireOperator(identity, operators.get(eventId)?.get(identity.uid));
    }

    return {
        async getActiveEvent() {
            return events.get(activeEventId) || null;
        },

        authorizeOperator,

        async searchStaff(eventId, query, identity) {
            requireActiveEvent(eventId);
            authorizeOperator(eventId, identity);
            return matchStaff([...staff.values()], query);
        },

        async checkIn(eventId, employeeId, identity) {
            const { name: eventName } = requireActiveEvent(eventId);
            authorizeOperator(eventId, identity);
            const key = canonicalId(employeeId);
            const records = attendance.get(eventId);
            const existing = records.get(key);
            if (existing) {
                const { staffName, branch, division, position, timestamp } = existing;
                return { staffName, branch, division, position, timestamp, eventName, status: 'already_recorded' };
            }

            const person = staff.get(key);
            if (!person?.active) throw new AppError(404, 'STAFF_NOT_FOUND', 'The selected staff record was not found.');
            const { staffName, branch, division, position } = person;
            const timestamp = now().toISOString();
            records.set(key, { employeeId: person.employeeId, staffName, branch, division, position, timestamp,
                checkedInBy: identity.uid, checkedInByEmail: identity.email || '' });
            return { staffName, branch, division, position, timestamp, eventName, status: 'recorded' };
        },

        async listEvents() {
            return { events: [...events.values()].sort((left, right) => right.createdAt.localeCompare(left.createdAt)), activeEventId };
        },

        async listOperators(id) {
            const event = findEvent(id);
            return { operators: [...(operators.get(id)?.values() || [])], editable: event.status !== 'closed' };
        },

        async changeOperator(id, operator, action) {
            const event = findEvent(id);
            if (event.status === 'closed') throw new AppError(409, 'EVENT_STATE', 'Archived operator assignments are read-only.');
            if (!operators.has(id)) operators.set(id, new Map());
            const assigned = operators.get(id);
            if (action === 'revoke') assigned.delete(operator.uid);
            else assigned.set(operator.uid, operator);
            return operator;
        },

        async createEvent({ name, location, startAt }) {
            const event = {
                id: randomUUID(), name, location, startAt, status: 'draft',
                createdAt: now().toISOString(), openedAt: null, closedAt: null,
            };
            events.set(event.id, event);
            attendance.set(event.id, new Map());
            return event;
        },

        async changeEvent(id, action) {
            const event = findEvent(id);
            if (action === 'open') {
                if (event.status === 'open' && activeEventId === id) return event;
                if (event.status !== 'draft') throw new AppError(409, 'EVENT_STATE', 'Only a draft event can be opened.');
                if (activeEventId) throw new AppError(409, 'EVENT_ALREADY_OPEN', 'Close the current event before opening another.');
                activeEventId = id;
                const opened = { ...event, status: 'open', openedAt: now().toISOString() };
                events.set(id, opened);
                return opened;
            }

            if (event.status === 'closed') return event;
            if (event.status !== 'open' || activeEventId !== id) {
                throw new AppError(409, 'EVENT_STATE', 'Only an open event can be closed.');
            }
            activeEventId = null;
            const closed = { ...event, status: 'closed', closedAt: now().toISOString() };
            events.set(id, closed);
            return closed;
        },

        async listAttendance(id) {
            if (id !== 'legacy') findEvent(id);
            return [...attendance.get(id)].map(([recordId, record]) => withRevision({ id: recordId, ...record }))
                .sort((left, right) => right.timestamp.localeCompare(left.timestamp));
        },

        async changeAttendance(id, recordId, action, input, revision) {
            if (id !== 'legacy') findEvent(id);
            const records = attendance.get(id);
            const existing = records.get(recordId);
            if (recordId && !existing) throw new AppError(404, 'ATTENDANCE_NOT_FOUND', 'This check-in could not be found.');
            if (existing) requireRevision(withRevision({ id: recordId, ...existing }), revision, 'This check-in');
            if (action === 'delete') {
                records.delete(recordId);
                return null;
            }
            const next = attendanceDetails(input, existing, staff.get(input.employeeId));
            if (existing?.checkedInBy) {
                next.checkedInBy = existing.checkedInBy;
                next.checkedInByEmail = existing.checkedInByEmail;
            }
            const target = id === 'legacy' ? recordId : canonicalId(next.employeeId);
            if (target !== recordId && records.has(target)) {
                throw new AppError(409, 'DUPLICATE_ATTENDANCE', 'This staff member already has a check-in for the event.');
            }
            if (recordId && recordId !== target) records.delete(recordId);
            records.set(target, next);
            return withRevision({ id: target, ...next });
        },

        async listStaff() {
            return [...staff.values()].sort((left, right) => left.staffName.localeCompare(right.staffName));
        },

        async changeStaff(id, action, input, revision) {
            const employeeId = id || `N-${randomUUID().toUpperCase()}`;
            const { next } = planStaffChange(staff, employeeId, action, input, revision);
            staff.set(employeeId, next);
            return staffForAdmin(next);
        },

        async importStaff(rows, userId, expectedRevision) {
            const { rows: reviewed, summary, revision } = reviewStaffRows(rows, [...staff.values()]);
            if (summary.invalid || ((summary.add || summary.update) && revision !== expectedRevision)) {
                throw new AppError(409, 'STAFF_CHANGED', 'The roster changed after preview. Preview the file again.');
            }
            for (const { employeeId, staffName, branch, division, position, active, action } of reviewed) {
                if (action === 'unchanged') continue;
                staff.set(canonicalId(employeeId), { employeeId, staffName, branch, division, position, active });
            }
            return summary;
        },
    };
}

module.exports = { createDemoStore };
