export interface CourseRule {
  version: number;
  minAttendance: number;
  minMarks: number;
  requiresPractical: boolean;
  minPracticalMarks: number | null;
  largeBatchThreshold: number;
}

export interface CandidateMetrics {
  attendance: number;
  marks: number;
  practicalMarks: number | null;
}

export interface EvaluationResult {
  qualified: boolean;
  reason: string;
}

export function evaluateCandidate(candidate: CandidateMetrics, rule: CourseRule): EvaluationResult {
  const failures: string[] = [];

  if (candidate.attendance < rule.minAttendance) {
    failures.push(`Attendance ${candidate.attendance}% < min ${rule.minAttendance}%`);
  }
  if (candidate.marks < rule.minMarks) {
    failures.push(`Marks ${candidate.marks} < min ${rule.minMarks}`);
  }
  if (rule.requiresPractical) {
    const minPrac = rule.minPracticalMarks ?? 0;
    if (candidate.practicalMarks === null || candidate.practicalMarks === undefined) {
      failures.push(`Practical marks required (min ${minPrac})`);
    } else if (candidate.practicalMarks < minPrac) {
      failures.push(`Practical marks ${candidate.practicalMarks} < min ${minPrac}`);
    }
  }

  if (failures.length === 0) {
    return {
      qualified: true,
      reason: `Passed all criteria under Rule v${rule.version}`,
    };
  }

  return {
    qualified: false,
    reason: `Failed under Rule v${rule.version}: ${failures.join('; ')}`,
  };
}
