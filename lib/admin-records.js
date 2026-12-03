const { createHash } = require('node:crypto');
const { AppError } = require('./errors');
const { namedIdentity } = require('./roster-csv');

function withRevision(record) {
    const revision = createHash('sha256').update(JSON.stringify(record)).digest('hex');
    return { ...record, revision };
}

function staffForAdmin(record) {
    const { sourceEmployeeId, ...publicRecord } = record;
    return withRevision(publicRecord);
}

function requireRevision(record, revision, subject) {
    if (record.revision !== revision) {
        throw new AppError(409, 'RECORD_CHANGED', `${subject} changed. Refresh the list and try again.`);
    }
}

function planStaffChange(roster, id, action, input, revision) {
    const current = roster.get(id);
    const adding = action === 'add';
    if (!adding) {
        if (!current) throw new AppError(404, 'STAFF_NOT_FOUND', 'This staff record could not be found.');
        requireRevision(staffForAdmin(current), revision, 'This staff record');
    }

    const before = current ? staffForAdmin(current) : null;
    const details = input || current;
    const active = action === 'remove' ? false : adding || action === 'restore' || current.active !== false;
    const next = {
        employeeId: id,
        staffName: details.staffName,
        branch: details.branch,
        division: details.division,
        position: details.position,
        active
    };

    if (active) {
        const name = namedIdentity(next);
        const match = Array.from(roster.values()).find((record) =>
            record.employeeId !== id && (adding || record.active !== false) && namedIdentity(record) === name
        );
        if (match) {
            throw new AppError(409, 'STAFF_EXISTS', match.active === false
                ? 'This staff record was removed. Restore it from the roster.'
                : 'A staff record with the same name and organizational details already exists.');
        }
    }

    return { before, next };
}

function attendanceDetails(input, previous, staff) {
    if (input.employeeId && (!staff || staff.conflict)) {
        throw new AppError(404, 'STAFF_NOT_FOUND', 'The selected staff record could not be used. Refresh the roster and try again.');
    }
    return {
        employeeId: staff?.employeeId || previous?.employeeId || '',
        staffName: input.staffName,
        branch: input.branch,
        division: input.division,
        position: staff?.position ?? previous?.position ?? '',
        timestamp: input.timestamp
    };
}

module.exports = { withRevision, staffForAdmin, requireRevision, planStaffChange, attendanceDetails };
