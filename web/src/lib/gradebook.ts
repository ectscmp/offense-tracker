import { nameOf } from "./format";
import type { BehaviorTone, ReportLogEntry, Student } from "./types";

/**
 * One paste-ready behavior line for a student.
 *
 * Positive behaviors are intentionally left out of gradebook summaries: the
 * list is for deductions, not praise. `id` is unique per incident/behavior pair
 * so React can render multiple behaviors from the same entry safely.
 */
export type GradebookLine = {
  id: string;
  /** ID of the incident the line came from, used for edit links. */
  incidentId: string;
  occurredAt: string;
  label: string;
  note: string;
  tone: BehaviorTone;
};

/** A student's concern lines for the selected date range. */
export type GradebookGroup = {
  student: Student;
  lines: GradebookLine[];
  /** Newline-delimited text ready to copy into a gradebook. */
  text: string;
};

/** Collapse note whitespace so one entry never breaks the one-line format. */
function cleanNote(note: string) {
  return note.replace(/\s+/g, " ").trim();
}

/** Local month/day label such as `9/4`, matching common gradebook dates. */
function shortDay(value: string) {
  const date = new Date(value);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

/** Render one behavior line as `9/4: Off-task: note` (note omitted when blank). */
function lineText(line: GradebookLine) {
  const prefix = `${shortDay(line.occurredAt)}: ${line.label}`;
  return line.note ? `${prefix}: ${line.note}` : prefix;
}

/** Student groups sort by last name, then first name, case-insensitive. */
function byStudentName(a: GradebookGroup, b: GradebookGroup) {
  const last = a.student.lastName.localeCompare(b.student.lastName, "en", {
    sensitivity: "base",
  });
  if (last !== 0) return last;
  return a.student.firstName.localeCompare(b.student.firstName, "en", {
    sensitivity: "base",
  });
}

/**
 * Group report entries by student and turn them into `date: event: note` lines.
 *
 * Each behavior in an incident becomes its own line so a single entry can carry
 * more than one deduction. Lines are chronological and students are sorted by
 * last name. The returned `text` never includes the student's name; callers add
 * a heading when copying a whole class.
 */
export function buildGradebookGroups(log: ReportLogEntry[]): GradebookGroup[] {
  const drafts = new Map<string, { student: Student; lines: GradebookLine[] }>();

  for (const incident of log) {
    const behaviors = incident.behaviors.filter((behavior) => behavior.tone !== "positive");
    if (!behaviors.length) continue;

    const draft = drafts.get(incident.student.id) ?? {
      student: incident.student,
      lines: [],
    };
    const note = cleanNote(incident.note);

    for (const behavior of behaviors) {
      draft.lines.push({
        id: `${incident.id}:${behavior.id}`,
        incidentId: incident.id,
        occurredAt: incident.occurredAt,
        label: behavior.label,
        note,
        tone: behavior.tone,
      });
    }

    drafts.set(incident.student.id, draft);
  }

  return [...drafts.values()]
    .map((draft) => {
      const lines = draft.lines.sort(
        (a, b) =>
          new Date(a.occurredAt).getTime() - new Date(b.occurredAt).getTime() ||
          a.label.localeCompare(b.label),
      );
      return {
        student: draft.student,
        lines,
        text: lines.map(lineText).join("\n"),
      };
    })
    .sort(byStudentName);
}

/** Join every student group with a name heading, separated by blank lines. */
export function gradebookText(groups: GradebookGroup[]) {
  return groups.map((group) => `${nameOf(group.student)}\n${group.text}`).join("\n\n");
}
