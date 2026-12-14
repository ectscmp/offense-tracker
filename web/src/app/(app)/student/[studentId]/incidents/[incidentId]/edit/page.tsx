import { ArrowLeft, Pencil, Trash2 } from "lucide-react";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { deleteIncidentAction } from "@/app/actions";
import { Avatar } from "@/components/avatar";
import { BehaviorForm } from "@/components/behavior-form";
import { ConfirmForm } from "@/components/confirm-form";
import { classLabel, formatRelativeDay, nameOf } from "@/lib/format";
import {
  getBehaviors,
  getClass,
  getIncident,
  getSettings,
  getStudent,
  getStudentClass,
} from "@/lib/store";
import { getCurrentTeacher } from "@/lib/session";

/** Page metadata for the entry edit screen. */
export const metadata = {
  title: "Edit entry",
};

/**
 * Edit one saved behavior entry.
 *
 * The incident must belong to the signed-in teacher and to the student in the
 * URL. The form reuses `BehaviorForm` with the incident's current behaviors,
 * note, severity, and time pre-filled.
 */
export default async function EditIncidentPage({
  params,
}: {
  params: Promise<{ studentId: string; incidentId: string }>;
}) {
  const teacher = await getCurrentTeacher();
  if (!teacher) redirect("/login");

  const { studentId, incidentId } = await params;
  const student = await getStudent(teacher.id, studentId);
  if (!student) notFound();

  const incident = await getIncident(teacher.id, incidentId);
  if (!incident || incident.studentId !== student.id) notFound();

  const classroom =
    (await getClass(teacher.id, incident.classId)) ??
    (await getStudentClass(teacher.id, student.id));
  if (!classroom) notFound();

  const [behaviors, settings] = await Promise.all([
    getBehaviors(teacher.id),
    getSettings(teacher.id),
  ]);

  return (
    <main className="pb-40 lg:pb-12">
      <header className="flex items-center gap-3 px-5 pt-5 lg:px-10 lg:pt-8">
        <Link
          href={`/student/${student.id}`}
          aria-label={`Back to ${nameOf(student)}`}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-line bg-surface"
        >
          <ArrowLeft size={18} />
        </Link>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[10px] font-bold uppercase tracking-[0.12em] text-muted">
            {classLabel(classroom)}
          </p>
          <h1 className="truncate text-xl font-extrabold tracking-[-0.03em] lg:text-2xl">
            Edit entry
          </h1>
        </div>
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-soft text-brand">
          <Pencil size={16} />
        </span>
      </header>

      <div className="px-5 lg:px-10">
        <div className="lg:max-w-3xl">
          <section className="mt-4 flex items-center gap-3 rounded-3xl border border-line bg-surface p-4">
            <Avatar name={nameOf(student)} color={student.color} size="lg" />
            <div className="min-w-0 flex-1">
              <p className="text-base font-extrabold">{nameOf(student)}</p>
              <p className="mt-0.5 text-[11px] text-muted">
                Logged {formatRelativeDay(incident.occurredAt)}
              </p>
            </div>
            <span className="rounded-full bg-surface-2 px-2.5 py-1 text-[9px] font-bold uppercase tracking-wide text-muted">
              ID {student.externalId}
            </span>
          </section>

          <section className="mt-5 rounded-3xl border border-line bg-surface p-4">
            <BehaviorForm
              classId={classroom.id}
              studentId={student.id}
              behaviors={behaviors}
              showSeverity={settings.showSeverity}
              requireOtherNote={settings.requireOtherNote}
              incident={incident}
            />
          </section>

          <section className="mt-8 rounded-2xl border border-line bg-surface p-4">
            <div className="flex items-center gap-2">
              <Trash2 size={16} className="text-concern" />
              <h2 className="text-sm font-extrabold">Delete entry</h2>
            </div>
            <p className="mt-1.5 text-[11px] leading-5 text-muted">
              Permanently removes this entry and its behaviors from {nameOf(student)}’s history
              and reports. This cannot be undone.
            </p>
            <ConfirmForm
              action={deleteIncidentAction}
              confirmMessage={`Delete this entry for ${nameOf(student)}? This cannot be undone.`}
              hidden={{ incidentId: incident.id }}
              className="mt-3"
            >
              <button className="flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-concern/30 bg-concern-soft text-xs font-bold text-concern">
                <Trash2 size={16} />
                Delete entry
              </button>
            </ConfirmForm>
          </section>
        </div>
      </div>
    </main>
  );
}
