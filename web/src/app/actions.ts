/**
 * Server actions used by client forms and server-rendered forms.
 *
 * Every action re-authenticates through `getCurrentTeacher()`; the proxy's rate
 * limiter is not a substitute for ownership checks. Data access goes through
 * `@/lib/store`, which picks the local JSON or Mongo backend at runtime.
 *
 * Actions that redirect throw on success, so any code after `redirect(...)` is
 * unreachable. Actions bound to `useActionState` return a typed state object
 * instead of redirecting when they need to show a validation message.
 */
"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  addStudentsBulk,
  archiveClass,
  createClass,
  createIncident,
  deleteClass,
  deleteIncident,
  getBehaviors,
  getIncident,
  getSettings,
  isStudentInClass,
  removeStudentFromClass,
  resolveScannedStudent,
  restoreClass,
  selectClass,
  updateClass,
  updateIncident,
  updateStudent,
} from "@/lib/store";
import { classLabel } from "@/lib/format";
import { parseBulkStudents } from "@/lib/parse-students";
import { getCurrentTeacher } from "@/lib/session";

/** Create a class from the Settings → Add class form, then open the roster. */
export async function createClassAction(formData: FormData) {
  const teacher = await getCurrentTeacher();
  if (!teacher) throw new Error("Unauthorized");

  const name = String(formData.get("name") ?? "").trim();
  const period = String(formData.get("period") ?? "").trim();
  const room = String(formData.get("room") ?? "").trim();
  if (!name || !period) redirect("/classes/new?error=missing");

  try {
    await createClass(teacher.id, { name, period, room });
  } catch {
    redirect("/classes/new?error=create");
  }

  revalidatePath("/", "layout");
  redirect("/roster");
}

/** Save edits to a class from the edit page. */
export async function updateClassAction(formData: FormData) {
  const teacher = await getCurrentTeacher();
  if (!teacher) throw new Error("Unauthorized");

  const classId = String(formData.get("classId") ?? "");
  const name = String(formData.get("name") ?? "").trim();
  const period = String(formData.get("period") ?? "").trim();
  const room = String(formData.get("room") ?? "").trim();
  if (!classId) redirect("/settings");
  if (!name || !period) redirect(`/classes/${classId}/edit?error=missing`);

  try {
    await updateClass(teacher.id, classId, { name, period, room });
  } catch {
    redirect(`/classes/${classId}/edit?error=save`);
  }

  revalidatePath("/", "layout");
  redirect("/settings");
}

/** Soft-delete a class so it can be restored from Settings. */
export async function archiveClassAction(formData: FormData) {
  const teacher = await getCurrentTeacher();
  if (!teacher) throw new Error("Unauthorized");

  const classId = String(formData.get("classId") ?? "");
  if (!classId) return;
  await archiveClass(teacher.id, classId);

  revalidatePath("/", "layout");
  redirect("/settings");
}

/** Restore an archived class to the active list. */
export async function restoreClassAction(formData: FormData) {
  const teacher = await getCurrentTeacher();
  if (!teacher) throw new Error("Unauthorized");

  const classId = String(formData.get("classId") ?? "");
  if (!classId) return;
  await restoreClass(teacher.id, classId);

  revalidatePath("/", "layout");
  redirect("/settings");
}

/** Permanently delete a class, including its membership and incidents. */
export async function deleteClassAction(formData: FormData) {
  const teacher = await getCurrentTeacher();
  if (!teacher) throw new Error("Unauthorized");

  const classId = String(formData.get("classId") ?? "");
  if (!classId) return;
  await deleteClass(teacher.id, classId);

  revalidatePath("/", "layout");
  redirect("/settings");
}

/** Validation state returned by the student edit form. */
export type StudentEditState = {
  ok: false;
  message: string;
} | null;

/**
 * Save a student's name and external ID.
 *
 * Returns a message state for validation/conflict errors; on success it
 * revalidates affected pages and redirects to the student profile.
 */
export async function updateStudentAction(
  _previous: StudentEditState,
  formData: FormData,
): Promise<StudentEditState> {
  const teacher = await getCurrentTeacher();
  if (!teacher) return { ok: false, message: "Your session expired. Sign in again." };

  const studentId = String(formData.get("studentId") ?? "");
  const firstName = String(formData.get("firstName") ?? "").trim();
  const lastName = String(formData.get("lastName") ?? "").trim();
  const externalId = String(formData.get("externalId") ?? "").trim();
  if (!studentId) return { ok: false, message: "Missing student." };
  if (!firstName || !lastName || !externalId) {
    return { ok: false, message: "Add a first name, last name, and student ID." };
  }

  try {
    await updateStudent(teacher.id, studentId, { firstName, lastName, externalId });
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Could not save those changes.",
    };
  }

  revalidatePath("/roster");
  revalidatePath("/home");
  revalidatePath("/reports");
  revalidatePath(`/student/${studentId}`);
  redirect(`/student/${studentId}`);
}

/** Remove a student from the current class, deleting them if it was their last. */
export async function removeStudentAction(formData: FormData) {
  const teacher = await getCurrentTeacher();
  if (!teacher) throw new Error("Unauthorized");

  const classId = String(formData.get("classId") ?? "");
  const studentId = String(formData.get("studentId") ?? "");
  if (!classId || !studentId) redirect("/roster");

  await removeStudentFromClass(teacher.id, classId, studentId);

  revalidatePath("/roster");
  revalidatePath("/home");
  revalidatePath("/reports");
  redirect("/roster");
}

/** Result state for the bulk student importer, including per-line errors. */
export type StudentImportState = {
  ok: boolean;
  message: string;
  details?: string[];
} | null;

/** Persist the teacher's current class when they use the class switcher. */
export async function selectClassAction(formData: FormData) {
  const teacher = await getCurrentTeacher();
  if (!teacher) throw new Error("Unauthorized");
  const classId = String(formData.get("classId") ?? "");
  if (!classId) return;
  await selectClass(teacher.id, classId);
  revalidatePath("/", "layout");
}

/**
 * Validate and import pasted roster text into the selected class.
 *
 * Parsing happens before any write. Invalid lines are returned as details so
 * the form can show them inline; successful imports report added/joined/skipped
 * counts.
 */
export async function addStudentsAction(
  _previous: StudentImportState,
  formData: FormData,
): Promise<StudentImportState> {
  const teacher = await getCurrentTeacher();
  if (!teacher) return { ok: false, message: "Your session expired. Sign in again." };

  const classId = String(formData.get("classId") ?? "");
  const text = String(formData.get("students") ?? "");
  const parsed = parseBulkStudents(text);

  if (!parsed.rows.length) {
    return { ok: false, message: "Paste at least one student first." };
  }
  if (parsed.errors.length) {
    return {
      ok: false,
      message: `Fix ${parsed.errors.length} line${parsed.errors.length === 1 ? "" : "s"} before importing.`,
      details: parsed.errors.slice(0, 8).map((row) => `Line ${row.line}: ${row.error}`),
    };
  }

  try {
    const result = await addStudentsBulk(teacher.id, classId, parsed.rows);
    revalidatePath("/roster");
    revalidatePath("/home");
    revalidatePath("/reports");
    const parts = [];
    if (result.added) parts.push(`${result.added} new`);
    if (result.enrolled) parts.push(`${result.enrolled} joined`);
    if (result.skipped) parts.push(`${result.skipped} skipped`);
    return {
      ok: true,
      message: parts.length ? parts.join(" · ") : "No new students to add.",
    };
  } catch {
    return { ok: false, message: "Could not add students. Check the class and try again." };
  }
}

/** Result of resolving a scanned or manually entered code. */
export type ScanResult =
  | { ok: true; href: string; name: string; classroom: string }
  | { ok: false; message: string };

/**
 * Resolve a scanned code to a student profile URL.
 *
 * Accepts QR tokens and student IDs (see `resolveScannedStudent`). Selecting the
 * student's class is a side effect handled by the store.
 */
export async function resolveScanAction(code: string): Promise<ScanResult> {
  const teacher = await getCurrentTeacher();
  if (!teacher) return { ok: false, message: "Your session expired. Sign in again." };
  const resolved = await resolveScannedStudent(teacher.id, code);
  if (!resolved) {
    return {
      ok: false,
      message: "That code doesn't match a student in your classes. Try the roster search.",
    };
  }
  revalidatePath("/", "layout");
  return {
    ok: true,
    href: `/student/${resolved.student.id}`,
    name: [resolved.student.firstName, resolved.student.lastName].join(" "),
    classroom: classLabel(resolved.classroom),
  };
}

/** Validation state returned by the behavior entry form. */
export type IncidentFormState = {
  ok: false;
  message: string;
} | null;

/**
 * Validate and save a behavior entry.
 *
 * Enforces enrollment, a non-empty behavior selection, and any note requirement
 * (explicit `requiresNote` or the system "Other" option when enabled). Severity
 * is only stored when settings expose it and the value is one of low/medium/
 * high. On success it redirects to Home with a confirmation flag.
 */
export async function saveIncidentAction(
  _previous: IncidentFormState,
  formData: FormData,
): Promise<IncidentFormState> {
  const teacher = await getCurrentTeacher();
  if (!teacher) return { ok: false, message: "Your session expired. Sign in again." };

  const classId = String(formData.get("classId") ?? "");
  const studentId = String(formData.get("studentId") ?? "");
  const note = String(formData.get("note") ?? "").trim();
  const behaviorIds = formData.getAll("behaviors").map(String);
  if (!classId || !studentId) return { ok: false, message: "Missing student or class." };
  if (!(await isStudentInClass(teacher.id, classId, studentId))) {
    return { ok: false, message: "That student is not in this class." };
  }
  if (!behaviorIds.length) return { ok: false, message: "Choose at least one behavior." };

  const available = await getBehaviors(teacher.id);
  const chosen = available.filter((behavior) => behaviorIds.includes(behavior.id));
  if (!chosen.length) return { ok: false, message: "Those behaviors are no longer available." };

  const settings = await getSettings(teacher.id);
  const needsNote = chosen.some(
    (behavior) => behavior.requiresNote || (behavior.system && settings.requireOtherNote),
  );
  if (needsNote && !note) {
    return { ok: false, message: "Add a note for the behavior that requires context." };
  }

  const rawSeverity = String(formData.get("severity") ?? "");
  const severity = settings.showSeverity && ["low", "medium", "high"].includes(rawSeverity)
    ? rawSeverity
    : null;

  try {
    await createIncident({
      teacherId: teacher.id,
      classId,
      studentId,
      behaviors: chosen,
      note,
      severity,
    });
  } catch {
    return { ok: false, message: "Could not save that entry. Try again." };
  }

  revalidatePath("/home");
  revalidatePath("/roster");
  revalidatePath(`/student/${studentId}`);
  redirect("/home?saved=1");
}

/**
 * Validate and save edits to an existing behavior entry.
 *
 * Applies the same enrollment, behavior, note, and severity rules as
 * `saveIncidentAction`. The entry's student and class are never changed; on
 * success the teacher returns to the student profile.
 */
export async function updateIncidentAction(
  _previous: IncidentFormState,
  formData: FormData,
): Promise<IncidentFormState> {
  const teacher = await getCurrentTeacher();
  if (!teacher) return { ok: false, message: "Your session expired. Sign in again." };

  const incidentId = String(formData.get("incidentId") ?? "");
  if (!incidentId) return { ok: false, message: "Missing entry." };
  const incident = await getIncident(teacher.id, incidentId);
  if (!incident) return { ok: false, message: "That entry could not be found." };

  const note = String(formData.get("note") ?? "").trim();
  const behaviorIds = formData.getAll("behaviors").map(String);
  if (!behaviorIds.length) return { ok: false, message: "Choose at least one behavior." };

  const available = await getBehaviors(teacher.id);
  const chosen = available.filter((behavior) => behaviorIds.includes(behavior.id));
  if (!chosen.length) return { ok: false, message: "Those behaviors are no longer available." };

  const settings = await getSettings(teacher.id);
  const needsNote = chosen.some(
    (behavior) => behavior.requiresNote || (behavior.system && settings.requireOtherNote),
  );
  if (needsNote && !note) {
    return { ok: false, message: "Add a note for the behavior that requires context." };
  }

  const rawSeverity = String(formData.get("severity") ?? "");
  const severity = settings.showSeverity && ["low", "medium", "high"].includes(rawSeverity)
    ? rawSeverity
    : null;

  const rawOccurredAt = String(formData.get("occurredAt") ?? "").trim();
  let occurredAt: string | undefined;
  if (rawOccurredAt) {
    const parsed = new Date(rawOccurredAt);
    if (Number.isNaN(parsed.getTime())) {
      return { ok: false, message: "Enter a valid date and time." };
    }
    occurredAt = parsed.toISOString();
  }

  try {
    await updateIncident(teacher.id, incidentId, {
      behaviors: chosen,
      note,
      severity,
      occurredAt,
    });
  } catch {
    return { ok: false, message: "Could not save those changes. Try again." };
  }

  revalidatePath("/home");
  revalidatePath("/roster");
  revalidatePath("/reports");
  revalidatePath(`/student/${incident.studentId}`);
  redirect(`/student/${incident.studentId}?updated=1`);
}

/** Permanently delete a saved behavior entry and return to the student profile. */
export async function deleteIncidentAction(formData: FormData) {
  const teacher = await getCurrentTeacher();
  if (!teacher) throw new Error("Unauthorized");

  const incidentId = String(formData.get("incidentId") ?? "");
  if (!incidentId) redirect("/home");
  const incident = await getIncident(teacher.id, incidentId);
  if (!incident) redirect("/roster");

  await deleteIncident(teacher.id, incidentId);

  revalidatePath("/home");
  revalidatePath("/roster");
  revalidatePath("/reports");
  revalidatePath(`/student/${incident.studentId}`);
  redirect(`/student/${incident.studentId}?deleted=1`);
}
