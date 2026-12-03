const { randomUUID } = require('node:crypto');
const { Timestamp } = require('firebase-admin/firestore');
const { AppError } = require('./errors');
const { EMPLOYEE_ID, canonicalId, matchStaff, reviewStaffRows } = require('./roster-csv');
const { withRevision, staffForAdmin, requireRevision, planStaffChange, attendanceDetails } = require('./admin-records');

function isoTime(value) {
    const date = value?.toDate?.() ?? (value ? new Date(value) : null);
    return date && !Number.isNaN(date.valueOf()) ? date.toISOString() : null;
}

function eventRecord(id, data) {
    return {
        id,
        name: data.name,
        location: data.location,
        startAt: isoTime(data.startAt),
        status: data.status,
        createdAt: isoTime(data.createdAt),
        openedAt: isoTime(data.openedAt),
        closedAt: isoTime(data.closedAt)
    };
}

function attendanceRecord(data) {
    return {
        employeeId: String(data.employeeId ?? data.staff_id ?? ''),
        staffName: data.staffName ?? data.staff_name ?? '',
        branch: data.branch ?? '',
        division: data.division ?? '',
        position: data.position ?? '',
        timestamp: isoTime(data.timestamp)
    };
}

function rosterRecord(data) {
    const sourceEmployeeId = String(data.employeeId ?? data.staff_id ?? '').trim();
    return {
        employeeId: canonicalId(sourceEmployeeId),
        sourceEmployeeId,
        staffName: String(data.staffName ?? data.staff_name ?? '').trim(),
        branch: String(data.branch ?? '').trim(),
        division: String(data.division ?? '').trim(),
        position: String(data.position ?? '').trim(),
        active: data.active !== false
    };
}

function adminAttendance(id, data) {
    return withRevision({ id, ...attendanceRecord(data) });
}

function indexLegacyStaff(snapshot) {
    const index = new Map();
    for (const document of snapshot.docs) {
        const item = rosterRecord(document.data());
        if (!item.employeeId || !item.staffName) continue;
        const previous = index.get(item.employeeId);
        if (previous) {
            if (previous.staffName !== item.staffName || previous.branch !== item.branch
                || previous.division !== item.division || previous.position !== item.position
                || previous.active !== item.active) previous.conflict = true;
        } else {
            index.set(item.employeeId, item);
        }
    }
    return index;
}

function mergeStaff(oldSnapshot, currentSnapshot) {
    const index = indexLegacyStaff(oldSnapshot);
    for (const document of currentSnapshot.docs) {
        const record = rosterRecord(document.data());
        if (record.employeeId) index.set(record.employeeId, record);
    }
    return index;
}

function requireOpenEvent(activeEventId, eventId) {
    if (!activeEventId) {
        throw new AppError(409, 'EVENT_CLOSED', 'Check-in is closed. Ask the event organizer for help.');
    }
    if (activeEventId !== eventId) {
        throw new AppError(409, 'EVENT_CHANGED', 'The active event has changed. Review the new event and try again.');
    }
}

function createFirestoreStore(db) {
    const events = db.collection('events');
    const employees = db.collection('employeeRoster');
    const legacyStaff = db.collection('staff');
    const legacyAttendance = db.collection('attendance');
    const current = db.collection('attendanceSettings').doc('current');
    const adminChanges = db.collection('attendanceAdminChanges');
    let searchCache;

    function employeeKey(employeeId) {
        return Buffer.from(canonicalId(employeeId)).toString('base64url');
    }

    async function readRoster(transaction) {
        const legacy = await transaction.get(legacyStaff);
        const stored = await transaction.get(employees);
        return { roster: mergeStaff(legacy, stored), stored };
    }

    function recordChange(transaction, actor, change) {
        transaction.create(adminChanges.doc(), { ...change, actor, timestamp: Timestamp.now() });
    }

    async function getActiveEvent() {
        const state = await current.get();
        const id = state.get('eventId');
        if (!id) return null;
        const snapshot = await events.doc(id).get();
        return snapshot.exists && snapshot.get('status') === 'open' ? eventRecord(snapshot.id, snapshot.data()) : null;
    }

    async function searchStaff(eventId, query) {
        const event = await getActiveEvent();
        requireOpenEvent(event?.id, eventId);
        if (!searchCache || searchCache.expires <= Date.now()) {
            const entry = { expires: Date.now() + 15000 };
            entry.roster = listStaff().catch((error) => {
                if (searchCache === entry) searchCache = null;
                throw error;
            });
            searchCache = entry;
        }
        const staff = await searchCache.roster;
        return matchStaff(staff.filter((record) => EMPLOYEE_ID.test(record.employeeId)), query);
    }

    function checkIn(eventId, employeeId) {
        return db.runTransaction(async (transaction) => {
            const state = await transaction.get(current);
            requireOpenEvent(state.get('eventId'), eventId);

            const eventRef = events.doc(eventId);
            const key = employeeKey(employeeId);
            const checkInRef = eventRef.collection('checkins').doc(key);
            const rosterRef = employees.doc(key);
            const [event, existing, employee] = await transaction.getAll(eventRef, checkInRef, rosterRef);
            if (!event.exists || event.get('status') !== 'open') {
                throw new AppError(409, 'EVENT_CLOSED', 'Check-in is closed. Ask the event organizer for help.');
            }

            const eventName = event.get('name');
            if (existing.exists) {
                const record = attendanceRecord(existing.data());
                return { ...record, status: 'already_recorded', eventName };
            }

            let staff;
            if (employee.exists) {
                staff = rosterRecord(employee.data());
            } else {
                const normalized = canonicalId(employeeId);
                const aliases = new Set([employeeId, normalized, employeeId.toLowerCase()]);
                if (/^(0|[1-9]\d*)$/.test(employeeId) && Number.isSafeInteger(Number(employeeId))) {
                    aliases.add(Number(employeeId));
                }
                const oldRecords = await transaction.get(legacyStaff.where('staff_id', 'in', [...aliases]));
                staff = indexLegacyStaff(oldRecords).get(normalized);
            }
            if (staff?.conflict) {
                throw new AppError(409, 'STAFF_CONFLICT', 'Ask the event organizer to verify your employee record.');
            }
            if (!staff?.active) {
                throw new AppError(404, 'STAFF_NOT_FOUND', 'This staff record is unavailable. Search again or ask the event organizer.');
            }

            const timestamp = Timestamp.now();
            const { employeeId: verifiedId, staffName, branch, division, position } = staff;
            const record = { employeeId: verifiedId, staffName, branch, division, position, timestamp };
            transaction.create(checkInRef, record);
            return { ...attendanceRecord(record), status: 'recorded', eventName };
        });
    }

    async function listEvents() {
        const [snapshot, state] = await Promise.all([
            events.orderBy('createdAt', 'desc').get(),
            current.get()
        ]);
        return { events: snapshot.docs.map((document) => eventRecord(document.id, document.data())), activeEventId: state.get('eventId') ?? null };
    }

    async function createEvent(input, userId) {
        const reference = events.doc();
        const data = {
            name: input.name,
            location: input.location,
            startAt: input.startAt ? Timestamp.fromDate(new Date(input.startAt)) : null,
            status: 'draft',
            createdAt: Timestamp.now(),
            createdBy: userId
        };
        await reference.create(data);
        return eventRecord(reference.id, data);
    }

    function changeEvent(id, action, userId) {
        return db.runTransaction(async (transaction) => {
            const reference = events.doc(id);
            const [snapshot, state] = await transaction.getAll(reference, current);
            if (!snapshot.exists) throw new AppError(404, 'EVENT_NOT_FOUND', 'This event could not be found.');

            const event = eventRecord(snapshot.id, snapshot.data());
            const activeId = state.get('eventId');
            const time = Timestamp.now();
            if (action === 'open') {
                if (event.status === 'open' && activeId === id) return event;
                if (event.status !== 'draft') {
                    throw new AppError(409, 'EVENT_STATE', 'Only a draft event can be opened.');
                }
                if (activeId) {
                    throw new AppError(409, 'EVENT_ALREADY_OPEN', 'Close the current event before opening another.');
                }
                transaction.update(reference, { status: 'open', openedAt: time, openedBy: userId });
                transaction.set(current, { eventId: id });
                return { ...event, status: 'open', openedAt: isoTime(time) };
            }

            if (event.status === 'closed') return event;
            if (event.status !== 'open' || activeId !== id) {
                throw new AppError(409, 'EVENT_STATE', 'Only the current open event can be closed.');
            }
            transaction.update(reference, { status: 'closed', closedAt: time, closedBy: userId });
            transaction.set(current, { eventId: null });
            return { ...event, status: 'closed', closedAt: isoTime(time) };
        });
    }

    async function listAttendance(id) {
        const reference = events.doc(id);
        const collection = id === 'legacy' ? legacyAttendance : reference.collection('checkins');
        if (id !== 'legacy' && !(await reference.get()).exists) {
            throw new AppError(404, 'EVENT_NOT_FOUND', 'This event could not be found.');
        }
        const snapshot = await collection.get();
        return snapshot.docs.map((document) => adminAttendance(document.id, document.data())).sort((a, b) =>
            (b.timestamp || '').localeCompare(a.timestamp || '') || a.staffName.localeCompare(b.staffName)
        );
    }

    function changeAttendance(id, recordId, action, input, revision, actor) {
        return db.runTransaction(async (transaction) => {
            const event = events.doc(id);
            const legacy = id === 'legacy';
            const collection = legacy ? legacyAttendance : event.collection('checkins');
            if (!legacy && !(await transaction.get(event)).exists) {
                throw new AppError(404, 'EVENT_NOT_FOUND', 'This event could not be found.');
            }
            const source = recordId ? collection.doc(recordId) : null;
            let before = null;
            if (source) {
                const snapshot = await transaction.get(source);
                if (!snapshot.exists) throw new AppError(404, 'ATTENDANCE_NOT_FOUND', 'This check-in could not be found.');
                before = adminAttendance(snapshot.id, snapshot.data());
                requireRevision(before, revision, 'This check-in');
            }

            if (action === 'delete') {
                transaction.delete(source);
                recordChange(transaction, actor, { kind: 'attendance', action, eventId: id, before, after: null });
                return null;
            }

            let member;
            if (input.employeeId) member = (await readRoster(transaction)).roster.get(input.employeeId);
            const next = attendanceDetails(input, before, member);
            const target = !source || (!legacy && member) ? collection.doc(employeeKey(next.employeeId)) : source;
            if ((!source || source.id !== target.id) && (await transaction.get(target)).exists) {
                throw new AppError(409, 'DUPLICATE_ATTENDANCE', 'This staff member already has a check-in for the event.');
            }

            const data = { ...next, timestamp: Timestamp.fromDate(new Date(next.timestamp)) };
            if (legacy) {
                data.staff_id = next.employeeId;
                data.staff_name = next.staffName;
            }
            if (source && source.id === target.id) {
                transaction.update(target, data);
            } else {
                transaction.create(target, data);
                if (source) transaction.delete(source);
            }
            const after = adminAttendance(target.id, data);
            recordChange(transaction, actor, { kind: 'attendance', action, eventId: id, before, after });
            return after;
        });
    }

    async function listStaff() {
        const [oldSnapshot, currentSnapshot] = await Promise.all([legacyStaff.get(), employees.get()]);
        return [...mergeStaff(oldSnapshot, currentSnapshot).values()].sort((a, b) => a.staffName.localeCompare(b.staffName)
            || a.employeeId.localeCompare(b.employeeId));
    }

    async function changeStaff(id, action, input, revision, actor) {
        const employeeId = id || `N-${randomUUID().toUpperCase()}`;
        const result = await db.runTransaction(async (transaction) => {
            const { roster } = await readRoster(transaction);
            const { before, next } = planStaffChange(roster, employeeId, action, input, revision);
            const reference = employees.doc(employeeKey(employeeId));
            const data = { ...next, updatedAt: Timestamp.now(), updatedBy: actor };
            if (action === 'add') transaction.create(reference, data);
            else transaction.set(reference, data, { merge: true });
            const after = staffForAdmin(next);
            recordChange(transaction, actor, { kind: 'staff', action, employeeId, before, after });
            return after;
        });
        searchCache = null;
        return result;
    }

    async function importStaff(rows, userId, revision) {
        const result = await db.runTransaction(async (transaction) => {
            const { roster, stored: currentSnapshot } = await readRoster(transaction);
            const preview = reviewStaffRows(rows, roster.values());
            const { summary } = preview;

            if (preview.revision !== revision) {
                if (summary.add === 0 && summary.update === 0 && summary.invalid === 0) return summary;
                throw new AppError(409, 'STAFF_CHANGED', 'The roster changed after preview. Preview the file again.');
            }
            if (summary.invalid) {
                throw new AppError(422, 'INVALID_CSV', 'Resolve all invalid records in the preview before importing.');
            }

            const stored = new Set(currentSnapshot.docs.map((document) => document.id));
            const timestamp = Timestamp.now();
            for (const { employeeId, staffName, branch, division, position, active, action } of preview.rows) {
                const key = employeeKey(employeeId);
                if (action === 'unchanged' && stored.has(key)) continue;
                transaction.set(employees.doc(key), {
                    employeeId, staffName, branch, division, position, active,
                    updatedAt: timestamp, updatedBy: userId
                });
            }
            return summary;
        });
        searchCache = null;
        return result;
    }

    return {
        getActiveEvent, searchStaff, checkIn, listEvents, createEvent, changeEvent,
        listAttendance, changeAttendance, listStaff, changeStaff, importStaff
    };
}

module.exports = { createFirestoreStore };
