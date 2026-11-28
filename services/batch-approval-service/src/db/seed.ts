import crypto from 'node:crypto';
import { hashApiKey } from '@skillpass/shared';
import { BatchDb } from './index.js';
import { centres, courseRuleVersions, courses, users } from './schema.js';

export async function seedDemoData(db: BatchDb): Promise<void> {
  const existingUsers = await db.select().from(users).limit(1);
  if (existingUsers.length > 0) return;

  const pwHash = hashApiKey('password123');

  await db.insert(centres).values([
    { id: 'centre-1', code: 'NSM-BLR-01', name: 'Bengaluru Skill Academy', district: 'Bengaluru' },
    { id: 'centre-2', code: 'NSM-MYS-01', name: 'Mysuru Tech Institute', district: 'Mysuru' },
  ]);

  await db.insert(users).values([
    {
      id: 'user-centre-1',
      email: 'centre@skillpass.gov.in',
      passwordHash: pwHash,
      name: 'Ravi Kumar (Centre Admin)',
      role: 'CENTRE',
      district: 'Bengaluru',
      centreId: 'centre-1',
    },
    {
      id: 'user-dist-1',
      email: 'district1@skillpass.gov.in',
      passwordHash: pwHash,
      name: 'Anita Sharma (District Officer 1)',
      role: 'DISTRICT_OFFICER',
      district: 'Bengaluru',
    },
    {
      id: 'user-dist-2',
      email: 'district2@skillpass.gov.in',
      passwordHash: pwHash,
      name: 'Vikram Rao (District Officer 2)',
      role: 'DISTRICT_OFFICER',
      district: 'Bengaluru',
    },
    {
      id: 'user-quality-1',
      email: 'quality@skillpass.gov.in',
      passwordHash: pwHash,
      name: 'Meera Nair (Quality Officer)',
      role: 'QUALITY_OFFICER',
    },
    {
      id: 'user-state-1',
      email: 'state@skillpass.gov.in',
      passwordHash: pwHash,
      name: 'Dr. S. Iyer (State Officer)',
      role: 'STATE_OFFICER',
    },
    {
      id: 'user-cand-1',
      email: 'candidate@skillpass.gov.in',
      passwordHash: pwHash,
      name: 'Aarav Patel (Candidate)',
      role: 'CANDIDATE',
      candidateId: `cand_${crypto.createHash('sha1').update('+919876543210:R101').digest('hex').slice(0, 12)}`,
    },
  ]);

  await db.insert(courses).values([
    { id: 'course-web', code: 'FSWD-101', name: 'Full-Stack Web Development' },
    { id: 'course-solar', code: 'SOLAR-201', name: 'Solar PV Technician' },
  ]);

  await db.insert(courseRuleVersions).values([
    {
      id: crypto.randomUUID(),
      courseId: 'course-web',
      version: 1,
      minAttendance: 75,
      minMarks: 50,
      requiresPractical: false,
      minPracticalMarks: null,
      largeBatchThreshold: 50,
      createdBy: 'user-state-1',
    },
    {
      id: crypto.randomUUID(),
      courseId: 'course-solar',
      version: 1,
      minAttendance: 80,
      minMarks: 55,
      requiresPractical: true,
      minPracticalMarks: 60,
      largeBatchThreshold: 50,
      createdBy: 'user-state-1',
    },
  ]);
}
