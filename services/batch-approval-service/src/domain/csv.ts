import { parse } from 'csv-parse/sync';

export interface ParsedCandidateRow {
  rollNumber: string;
  name: string;
  phone: string;
  attendance: number;
  marks: number;
  practicalMarks: number | null;
}

export interface CsvRowError {
  row: number;
  field: string;
  message: string;
}

export type CsvParseResult =
  | { valid: true; rows: ParsedCandidateRow[] }
  | { valid: false; errors: CsvRowError[] };

export function parseCandidatesCsv(csvContent: string): CsvParseResult {
  let records: Record<string, string>[];
  try {
    records = parse(csvContent, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
    });
  } catch (err) {
    return {
      valid: false,
      errors: [{ row: 0, field: 'file', message: `Invalid CSV format: ${(err as Error).message}` }],
    };
  }

  if (records.length === 0) {
    return {
      valid: false,
      errors: [{ row: 0, field: 'file', message: 'CSV contains no candidate rows' }],
    };
  }

  const errors: CsvRowError[] = [];
  const rows: ParsedCandidateRow[] = [];
  const seenRolls = new Set<string>();
  const seenPhones = new Set<string>();

  records.forEach((rec, idx) => {
    const rowNum = idx + 2; // 1-indexed + header
    const rollNumber = (rec.roll_number || rec.rollNumber || '').trim();
    const name = (rec.name || '').trim();
    const phone = (rec.phone || '').trim();
    const attendanceRaw = (rec.attendance || '').trim();
    const marksRaw = (rec.marks || '').trim();
    const practicalRaw = (rec.practical_marks ?? rec.practicalMarks ?? '').trim();

    if (!rollNumber) {
      errors.push({ row: rowNum, field: 'roll_number', message: 'Roll number is required' });
    } else if (seenRolls.has(rollNumber)) {
      errors.push({ row: rowNum, field: 'roll_number', message: `Duplicate roll number '${rollNumber}'` });
    } else {
      seenRolls.add(rollNumber);
    }

    if (!name || name.length < 2) {
      errors.push({ row: rowNum, field: 'name', message: 'Valid candidate name is required' });
    }

    if (!/^\+?[1-9]\d{9,14}$/.test(phone)) {
      errors.push({ row: rowNum, field: 'phone', message: `Invalid phone number '${phone}'` });
    } else if (seenPhones.has(phone)) {
      errors.push({ row: rowNum, field: 'phone', message: `Duplicate phone '${phone}' in batch` });
    } else {
      seenPhones.add(phone);
    }

    const attendance = Number(attendanceRaw);
    if (attendanceRaw === '' || !Number.isInteger(attendance) || attendance < 0 || attendance > 100) {
      errors.push({ row: rowNum, field: 'attendance', message: 'Attendance must be an integer 0-100' });
    }

    const marks = Number(marksRaw);
    if (marksRaw === '' || !Number.isInteger(marks) || marks < 0 || marks > 100) {
      errors.push({ row: rowNum, field: 'marks', message: 'Marks must be an integer 0-100' });
    }

    let practicalMarks: number | null = null;
    if (practicalRaw !== '') {
      const p = Number(practicalRaw);
      if (!Number.isInteger(p) || p < 0 || p > 100) {
        errors.push({
          row: rowNum,
          field: 'practical_marks',
          message: 'Practical marks must be an integer 0-100 when provided',
        });
      } else {
        practicalMarks = p;
      }
    }

    if (errors.length === 0) {
      rows.push({
        rollNumber,
        name,
        phone,
        attendance,
        marks,
        practicalMarks,
      });
    }
  });

  if (errors.length > 0) {
    return { valid: false, errors };
  }
  return { valid: true, rows };
}
