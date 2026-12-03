const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const csvParser = require('csv-parser');
const { AppError } = require('./errors');

const EMPLOYEE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_ROWS = 350;
const MANILA_TIME = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Manila', dateStyle: 'short', timeStyle: 'medium'
});

const ID_HEADERS = ['employeeid', 'staffid', 'idnumber', 'idno'];
const NAME_HEADERS = ['staffname', 'fullname', 'name'];
const UNIT_FIELDS = ['division', 'branch', 'position'];

function field(source, ...names) {
    const name = names.find((key) => Object.hasOwn(source, key));
    return name ? source[name].trim() : '';
}

function canonicalId(employeeId) {
    return employeeId.trim().toUpperCase();
}

function normalizedText(value) {
    return String(value ?? '').normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
        .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function staffChange(previous, row) {
    if (!previous) return 'add';
    if (previous.conflict || previous.staffName !== row.staffName
        || UNIT_FIELDS.some((fieldName) => (previous[fieldName] || '') !== (row[fieldName] || ''))) {
        return 'update';
    }
    return 'unchanged';
}

function emptySummary() {
    return { add: 0, update: 0, unchanged: 0, invalid: 0 };
}

function validateCsvQuoting(csv) {
    const cell = /(?:"(?:[^"]|"")*"|[^",\r\n]*)(?:,|\r\n|\r|\n|$)/y;
    while (cell.lastIndex < csv.length) {
        if (!cell.test(csv)) {
            throw new AppError(422, 'INVALID_CSV', 'Check for unclosed or misplaced quotation marks in the CSV file.');
        }
    }
}

function readHeaders(cells) {
    const headers = cells.map((cell) => cell.toLowerCase().replace(/[^a-z0-9]/g, ''));
    const hasName = NAME_HEADERS.some((name) => headers.includes(name))
        || (headers.includes('firstname') && headers.includes('lastname'));
    if (!hasName || !['division', 'branch'].some((unit) => headers.includes(unit))) {
        throw new AppError(422, 'INVALID_CSV', 'Include a name (or first and last name), and a division or branch.');
    }
    if (new Set(headers.filter(Boolean)).size !== headers.filter(Boolean).length) {
        throw new AppError(422, 'INVALID_CSV', 'Use a different heading for each CSV column.');
    }
    return headers;
}

function readStaffRow(line, source) {
    const inputId = field(source, ...ID_HEADERS);
    const employeeId = EMPLOYEE_ID.test(inputId) ? canonicalId(inputId) : inputId;
    const firstName = field(source, 'firstname');
    const lastName = field(source, 'lastname');
    const combinedName = firstName && lastName ? lastName + ', ' + firstName : '';
    const staffName = field(source, ...NAME_HEADERS) || combinedName;
    return {
        line, employeeId, staffName, branch: field(source, 'branch'),
        division: field(source, 'division'), position: field(source, 'position', 'designation')
    };
}

async function parseStaffCsv(csv) {
    if (typeof csv !== 'string' || !csv.trim() || csv.includes('\0')) {
        throw new AppError(422, 'INVALID_CSV', 'Select a UTF-8 CSV file containing staff records.');
    }

    const content = csv.replace(/^\uFEFF/, '');
    validateCsvQuoting(content);
    const buffer = Buffer.from(content, 'utf8');
    const parser = csvParser({ headers: false, maxRowBytes: 8192, outputByteOffset: true });
    const input = Readable.from([buffer]);
    const rows = [];
    const numberedRows = [];
    let headers;
    let line = 1;
    let offset = 0;

    try {
        for await (const { row, byteOffset } of input.pipe(parser)) {
            while (offset < byteOffset) {
                if (buffer[offset] === 10 || (buffer[offset] === 13 && buffer[offset + 1] !== 10)) line++;
                offset++;
            }
            const cells = Object.values(row);
            if (cells.every((value) => !value.trim())) continue;
            if (!headers) {
                headers = readHeaders(cells);
                continue;
            }
            if (cells.length !== headers.length) {
                throw new AppError(422, 'INVALID_CSV', 'Row ' + line + ' does not have the same number of columns as the header.');
            }
            const source = Object.fromEntries(headers.map((name, index) => [name, cells[index]]));
            const staff = readStaffRow(line, source);
            rows.push(staff);
            if (/^\d+$/.test(field(source, 'no'))) numberedRows.push(staff);
        }
    } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(422, 'INVALID_CSV', 'The staff CSV could not be read.');
    }

    // In a numbered HR list, unnumbered entries can be reference rows outside the roster.
    const selected = numberedRows.length ? numberedRows : rows;
    if (!selected.length) {
        throw new AppError(422, 'INVALID_CSV', 'The CSV file does not contain any staff records.');
    }
    if (selected.length > MAX_ROWS) {
        throw new AppError(422, 'INVALID_CSV', 'Import up to 350 staff records per CSV file.');
    }
    return selected;
}

function namedIdentity(record) {
    return [record.staffName, record.division, record.branch, record.position].map(normalizedText).join('\0');
}

function groupBy(entries, keyFor) {
    const index = new Map();
    for (const entry of entries) {
        const key = keyFor(entry);
        if (!index.has(key)) index.set(key, []);
        index.get(key).push(entry);
    }
    return index;
}

function rosterRevision(rows, staff) {
    const names = new Set(rows.map((record) => normalizedText(record.staffName)));
    const ids = new Set(rows.map((record) => record.employeeId).filter(Boolean));
    const relevant = Array.from(staff)
        .filter((record) => ids.has(record.employeeId) || names.has(normalizedText(record.staffName)))
        .sort((left, right) => left.employeeId.localeCompare(right.employeeId))
        .map((record) => [
            record.employeeId, record.staffName, record.branch || '', record.division || '',
            record.position || '', record.active !== false, record.conflict === true
        ]);
    return createHash('sha256').update(JSON.stringify({ rows, relevant })).digest('hex');
}

function validText(value, maxLength) {
    return value.length <= maxLength && !/[\r\n\0]/.test(value);
}

function matchExisting(row, candidates, localCount) {
    const unitFields = UNIT_FIELDS.filter((key) => row[key]);
    if (candidates.length === 1 && localCount === 1) {
        const [candidate] = candidates;
        const conflicts = unitFields.some((key) => key !== 'position' && candidate[key]
            && normalizedText(candidate[key]) !== normalizedText(row[key]));
        return conflicts ? null : candidate;
    }
    const compatible = candidates.filter((candidate) =>
        unitFields.some((key) => normalizedText(candidate[key]) === normalizedText(row[key]))
        && unitFields.every((key) => !candidate[key] || normalizedText(candidate[key]) === normalizedText(row[key]))
    );
    if (compatible.length === 1) return compatible[0];
    if (compatible.length > 1) return null;
    // A prior record without a comparable division or branch might still be this person.
    if (candidates.some((candidate) => !unitFields.some((key) => key !== 'position' && candidate[key]))) {
        return null;
    }
    return undefined;
}

function reviewStaffRows(rows, staff) {
    const roster = Array.from(staff);
    const byId = new Map(roster.map((record) => [canonicalId(record.employeeId), record]));
    const byName = groupBy(roster, (record) => normalizedText(record.staffName));
    const fileByName = groupBy(rows, (record) => normalizedText(record.staffName));
    const duplicates = groupBy(rows, (record) => record.employeeId ? 'id:' + record.employeeId : 'name:' + namedIdentity(record));

    const reviewed = rows.map((row) => {
        const name = normalizedText(row.staffName);
        const identity = row.employeeId ? 'id:' + row.employeeId : 'name:' + namedIdentity(row);
        let message = '';
        if (row.employeeId && !EMPLOYEE_ID.test(row.employeeId)) {
            message = 'Enter an employee ID using letters, numbers, periods, hyphens, or underscores.';
        } else if (!name || !validText(row.staffName, 150)) {
            message = 'Enter a staff name of up to 150 characters on one line.';
        } else if (!(normalizedText(row.division) || normalizedText(row.branch))
            || UNIT_FIELDS.some((key) => !validText(row[key] || '', 100))) {
            message = 'Enter a division or branch, with no more than 100 characters per field.';
        } else if (duplicates.get(identity).length > 1) {
            message = 'More than one row has this employee identifier or the same name and organizational details.';
        }

        let previous;
        if (!message) {
            previous = row.employeeId ? byId.get(row.employeeId)
                : matchExisting(row, byName.get(name) || [], fileByName.get(name).length);
            if (previous === null) {
                message = 'This name matches existing records without enough information to identify the person.';
            } else if (previous?.conflict && (!row.employeeId || !row.branch)) {
                message = 'Existing records disagree. Confirm this person and their branch before importing.';
            }
        }
        if (message) return { ...row, action: 'invalid', message };

        const employeeId = previous?.employeeId || row.employeeId
            || 'N-' + createHash('sha256').update(namedIdentity(row)).digest('hex').slice(0, 40).toUpperCase();
        const record = { ...row, employeeId, active: previous?.active !== false };
        for (const key of UNIT_FIELDS) record[key] ||= previous?.[key] || '';
        return { ...record, action: staffChange(previous, record), message: '' };
    });

    const resolved = groupBy(reviewed.filter(({ action }) => action !== 'invalid'), (record) => record.employeeId);
    const summary = emptySummary();
    for (const row of reviewed) {
        if (row.action !== 'invalid' && resolved.get(row.employeeId).length > 1) {
            row.action = 'invalid';
            row.message = 'More than one row would update the same staff record.';
        }
        summary[row.action]++;
    }

    return { rows: reviewed, summary, revision: rosterRevision(rows, roster) };
}

function matchStaff(staff, query) {
    const search = normalizedText(query);
    if (search.length < 2) return [];
    const terms = search.split(' ');
    const activeStaff = Array.from(staff).filter((record) => record.active !== false && !record.conflict);
    const choices = groupBy(activeStaff, namedIdentity);
    return activeStaff
        .filter((record) => choices.get(namedIdentity(record)).length === 1
            && terms.every((term) => normalizedText(record.staffName).split(' ').some((word) => word.startsWith(term))))
        .sort((left, right) => {
            const rank = (record) => {
                const name = normalizedText(record.staffName);
                return name === search ? 0 : name.startsWith(search) ? 1 : 2;
            };
            return rank(left) - rank(right) || left.staffName.localeCompare(right.staffName)
                || namedIdentity(left).localeCompare(namedIdentity(right));
        })
        .slice(0, 8);
}

function csvCell(value) {
    const text = String(value ?? '');
    const escaped = /^[\s]*[=+\-@]/.test(text) || /^[\t\r\n]/.test(text) ? "'" + text : text;
    return '"' + escaped.replaceAll('"', '""') + '"';
}

function attendanceCsv(records) {
    const lines = ['division,branch,staff_name,timestamp_ph'];
    for (const record of records) {
        const date = new Date(record.timestamp);
        const time = record.timestamp && !Number.isNaN(date.valueOf()) ? MANILA_TIME.format(date) : '';
        lines.push([record.division, record.branch, record.staffName, time].map(csvCell).join(','));
    }
    return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

module.exports = {
    EMPLOYEE_ID, canonicalId, emptySummary, staffChange, rosterRevision, namedIdentity,
    parseStaffCsv, reviewStaffRows, matchStaff, attendanceCsv
};
