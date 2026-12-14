import { randomUUID } from "node:crypto";
import { MongoClient, MongoServerError, type Collection, type Db } from "mongodb";
import type {
  Behavior,
  BehaviorTone,
  Classroom,
  DashboardData,
  DateWindow,
  Incident,
  ReportData,
  ReportLogEntry,
  RosterStudent,
  Student,
  Teacher,
} from "./types";
import { endOfToday, nameOf, startOfDaysAgo, startOfToday } from "./format";
import type { BulkStudentRow } from "./parse-students";

/*
 * MongoDB persistence (Railway app + MongoDB Atlas cluster).
 *
 * Everything lives behind this module so pages and server actions never touch
 * the driver directly. The connection is created lazily on the first request so
 * `next build` can collect route metadata without a database.
 *
 * Collections:
 *   teachers   profile + currently selected class
 *   classes    teacher-owned classrooms
 *   students   teacher-owned students; `classIds` embeds class membership
 *   behaviors  per-teacher behavior vocabulary
 *   incidents  one document per entry; `behaviors` is a denormalized snapshot
 *   settings   per-teacher form preferences
 */

const uri = process.env.MONGODB_URI?.trim() ?? "";
const dbName = process.env.MONGODB_DB?.trim() || "offense_tracker";

/**
 * MongoDB document for a teacher. `_id` is the normalized email address, which
 * makes first-time sign-in idempotent and keeps the unique index meaningful.
 */
type TeacherDoc = {
  _id: string;
  email: string;
  name: string;
  selectedClassId: string | null;
  createdAt: Date;
};

/**
 * Classroom document. `archivedAt` doubles as the soft-delete flag; active
 * queries filter it to `null`.
 */
type ClassDoc = {
  _id: string;
  teacherId: string;
  period: string;
  name: string;
  room: string;
  color: string;
  archivedAt: Date | null;
  createdAt: Date;
};

/**
 * Student document. `externalIdLower` backs the per-teacher unique index so
 * IDs compare case-insensitively, while `qrToken` is an opaque scan key.
 * `classIds` embeds membership, avoiding a join collection.
 */
type StudentDoc = {
  _id: string;
  teacherId: string;
  firstName: string;
  lastName: string;
  externalId: string;
  externalIdLower: string;
  qrToken: string;
  color: string;
  classIds: string[];
  createdAt: Date;
};

/** Behavior vocabulary document, ordered by `sortOrder` for the entry form. */
type BehaviorDoc = {
  _id: string;
  teacherId: string;
  label: string;
  tone: BehaviorTone;
  icon: string;
  active: boolean;
  system: boolean;
  requiresNote: boolean;
  sortOrder: number;
};

/**
 * Behavior snapshot embedded in an incident. Editing or deactivating a behavior
 * later must not change historical entries, so the display fields are copied.
 */
type IncidentBehaviorDoc = {
  id: string;
  label: string;
  tone: BehaviorTone;
  icon: string;
};

/** One saved behavior entry for a student in a class. */
type IncidentDoc = {
  _id: string;
  teacherId: string;
  studentId: string;
  classId: string;
  occurredAt: Date;
  note: string;
  severity: string | null;
  source: string;
  behaviors: IncidentBehaviorDoc[];
  createdAt: Date;
};

/** Per-teacher entry-form preferences. `_id` matches the teacher ID. */
type SettingsDoc = {
  _id: string;
  teacherId: string;
  showSeverity: boolean;
  requireOtherNote: boolean;
  haptics: boolean;
  warnDuplicates: boolean;
};

/** Typed handles for every collection used by this module. */
type Collections = {
  teachers: Collection<TeacherDoc>;
  classes: Collection<ClassDoc>;
  students: Collection<StudentDoc>;
  behaviors: Collection<BehaviorDoc>;
  incidents: Collection<IncidentDoc>;
  settings: Collection<SettingsDoc>;
};

/** A live connection bundle: raw `Db` for probes plus typed collections. */
type Connection = Collections & { db: Db };

/**
 * Process-wide connection cache. Next.js can evaluate this module multiple
 * times in development, so storing the promise on `globalThis` prevents a new
 * Mongo client on every hot reload.
 */
const globalForMongo = globalThis as unknown as {
  __offenseMongo?: Promise<Connection>;
};

/**
 * Lazily open the MongoDB connection, ensure indexes, and return typed
 * collections.
 *
 * The promise is cached so concurrent requests share one client. A rejected
 * promise is cleared so a transient failure can be retried on the next request.
 */
function connect(): Promise<Connection> {
  if (!uri) {
    return Promise.reject(
      new Error(
        "MONGODB_URI is not set. Copy web/.env.example to web/.env.local and add your MongoDB connection string.",
      ),
    );
  }
  if (!globalForMongo.__offenseMongo) {
    globalForMongo.__offenseMongo = (async () => {
      const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
      await client.connect();
      const db = client.db(dbName);
      await ensureIndexes(db);
      return { db, ...collections(db) };
    })();
    // A failed first connection should not be cached forever.
    globalForMongo.__offenseMongo.catch(() => {
      globalForMongo.__offenseMongo = undefined;
    });
  }
  return globalForMongo.__offenseMongo;
}

/** Bind typed collection handles to a database instance. */
function collections(db: Db): Collections {
  return {
    teachers: db.collection<TeacherDoc>("teachers"),
    classes: db.collection<ClassDoc>("classes"),
    students: db.collection<StudentDoc>("students"),
    behaviors: db.collection<BehaviorDoc>("behaviors"),
    incidents: db.collection<IncidentDoc>("incidents"),
    settings: db.collection<SettingsDoc>("settings"),
  };
}

/**
 * Create the indexes the app relies on. Index creation is idempotent, so this
 * runs on every cold start and repairs a database that was provisioned without
 * them.
 *
 * The unique students index is scoped to `(teacherId, externalIdLower)` so two
 * teachers can use the same school ID, while an ID stays unique per teacher.
 * `qrToken` is globally unique because scan links carry only the token.
 */
async function ensureIndexes(db: Db) {
  const { teachers, classes, students, behaviors, incidents } = collections(db);
  await Promise.all([
    teachers.createIndex({ email: 1 }, { unique: true }),
    classes.createIndex({ teacherId: 1, createdAt: 1 }),
    students.createIndex({ teacherId: 1, externalIdLower: 1 }, { unique: true }),
    students.createIndex({ qrToken: 1 }, { unique: true }),
    students.createIndex({ teacherId: 1, classIds: 1 }),
    behaviors.createIndex({ teacherId: 1, sortOrder: 1 }),
    incidents.createIndex({ teacherId: 1, classId: 1, occurredAt: -1 }),
    incidents.createIndex({ teacherId: 1, studentId: 1, occurredAt: -1 }),
  ]);
}

/** Health probe for the Railway healthcheck. */
export async function pingDatabase(): Promise<void> {
  const { db } = await connect();
  await db.command({ ping: 1 });
}

/** Generate an opaque QR token with no personal information in it. */
function newQrToken() {
  return randomUUID().replaceAll("-", "");
}

/** Palette used to distinguish classes in the switcher and settings list. */
const CLASS_COLORS = ["#6366f1", "#0ea5e9", "#10b981", "#f59e0b", "#8b5cf6", "#f43f5e"];
/** Palette assigned randomly to new students for avatars. */
const STUDENT_COLORS = ["#f59e0b", "#0ea5e9", "#8b5cf6", "#10b981", "#ef4444", "#ec4899", "#14b8a6", "#f97316", "#6366f1", "#84cc16"];

/**
 * Detect a MongoDB duplicate-key error (code 11000).
 *
 * Callers catch this to turn insert races into user-friendly outcomes instead
 * of leaking driver internals.
 */
function isDuplicateKey(error: unknown) {
  return error instanceof MongoServerError && error.code === 11000;
}

/** Stable roster sort order: last name, then first name, case-insensitive. */
function byName(a: { lastName: string; firstName: string }, b: { lastName: string; firstName: string }) {
  const last = a.lastName.localeCompare(b.lastName, "en", { sensitivity: "base" });
  if (last !== 0) return last;
  return a.firstName.localeCompare(b.firstName, "en", { sensitivity: "base" });
}

/** Convert a class document into the serializable API shape. */
function mapClass(doc: ClassDoc): Classroom {
  return {
    id: doc._id,
    teacherId: doc.teacherId,
    period: doc.period,
    name: doc.name,
    room: doc.room,
    color: doc.color,
    archivedAt: doc.archivedAt ? doc.archivedAt.toISOString() : null,
  };
}

/** Convert a student document into the serializable API shape. */
function mapStudent(doc: StudentDoc): Student {
  return {
    id: doc._id,
    firstName: doc.firstName,
    lastName: doc.lastName,
    externalId: doc.externalId,
    qrToken: doc.qrToken || "",
    color: doc.color,
  };
}

/** Convert a behavior document into the serializable API shape. */
function mapBehavior(doc: BehaviorDoc): Behavior {
  return {
    id: doc._id,
    label: doc.label,
    tone: doc.tone,
    icon: doc.icon,
    system: doc.system,
    requiresNote: doc.requiresNote,
  };
}

/** Convert an incident document (including embedded behaviors) for the UI. */
function mapIncident(doc: IncidentDoc): Incident {
  return {
    id: doc._id,
    studentId: doc.studentId,
    classId: doc.classId,
    occurredAt: doc.occurredAt.toISOString(),
    note: doc.note,
    severity: doc.severity,
    source: doc.source,
    behaviors: doc.behaviors.map((behavior) => ({
      id: behavior.id,
      label: behavior.label,
      tone: behavior.tone,
      icon: behavior.icon,
    })),
  };
}

/**
 * Percentage of behavior instances with a positive tone for a given match
 * filter.
 *
 * The count is per behavior, not per entry: one entry with two behaviors
 * contributes two instances. Returns 0 when nothing matches.
 */
async function positiveShare(match: Record<string, unknown>): Promise<number> {
  const { incidents } = await connect();
  const [row] = await incidents
    .aggregate<{ positive: number; total: number }>([
      { $match: match },
      { $unwind: "$behaviors" },
      {
        $group: {
          _id: null,
          positive: { $sum: { $cond: [{ $eq: ["$behaviors.tone", "positive"] }, 1, 0] } },
          total: { $sum: 1 },
        },
      },
    ])
    .toArray();
  return row?.total ? Math.round((Number(row.positive) / Number(row.total)) * 100) : 0;
}

/**
 * Ensure a teacher record exists and return it with a valid selected class.
 *
 * First sign-in creates the teacher, seeds the default behavior vocabulary and
 * settings, and picks the first class (if any). Subsequent sign-ins refresh the
 * display name. If a previous seed stopped part way through, settings are the
 * completion marker and are re-seeded.
 */
export async function ensureTeacher(input: { email: string; name: string }): Promise<Teacher> {
  const email = input.email.trim().toLowerCase();
  if (!email) throw new Error("A teacher email is required.");
  const { teachers, settings } = await connect();
  const now = new Date();

  try {
    await teachers.insertOne({
      _id: email,
      email,
      name: input.name,
      selectedClassId: null,
      createdAt: now,
    });
    await seedTeacher(email);
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    const existing = await teachers.findOne({ _id: email });
    if (existing && existing.name !== input.name) {
      await teachers.updateOne({ _id: email }, { $set: { name: input.name } });
    }
    // Recover from a first-run seed that stopped part way through. Settings are
    // written last, so their presence means the defaults were fully seeded.
    const defaults = await settings.findOne({ _id: email });
    if (!defaults) await seedTeacher(email);
  }

  const teacher = await teachers.findOne({ _id: email });
  if (!teacher) throw new Error("Could not create teacher.");

  let selectedClassId = teacher.selectedClassId;
  if (!selectedClassId || !(await getClass(email, selectedClassId))) {
    const first = (await getClasses(email))[0];
    selectedClassId = first?.id ?? null;
    if (selectedClassId !== teacher.selectedClassId) {
      await teachers.updateOne({ _id: email }, { $set: { selectedClassId } });
    }
  }

  return {
    id: teacher._id,
    email: teacher.email,
    name: teacher.name,
    selectedClassId,
  };
}

/** Active classes for a teacher, ordered oldest first then by period. */
export async function getClasses(teacherId: string): Promise<Classroom[]> {
  const { classes } = await connect();
  const docs = await classes
    .find({ teacherId, archivedAt: null })
    .sort({ createdAt: 1, period: 1 })
    .toArray();
  return docs.map(mapClass);
}

/** Archived classes for a teacher, most recently archived first. */
export async function getArchivedClasses(teacherId: string): Promise<Classroom[]> {
  const { classes } = await connect();
  const docs = await classes
    .find({ teacherId, archivedAt: { $exists: true, $ne: null } })
    .sort({ archivedAt: -1 })
    .toArray();
  return docs.map(mapClass);
}

/** Look up one active class owned by the teacher. */
export async function getClass(teacherId: string, classId: string): Promise<Classroom | undefined> {
  const { classes } = await connect();
  const doc = await classes.findOne({ _id: classId, teacherId, archivedAt: null });
  return doc ? mapClass(doc) : undefined;
}

/**
 * The teacher's selected class, falling back to their first active class.
 *
 * The fallback is persisted so later requests do not repeat the lookup. Returns
 * `undefined` when the teacher has no active classes.
 */
export async function getSelectedClass(teacherId: string): Promise<Classroom | undefined> {
  const { teachers } = await connect();
  const teacher = await teachers.findOne({ _id: teacherId }, { projection: { selectedClassId: 1 } });
  if (teacher?.selectedClassId) {
    const selected = await getClass(teacherId, teacher.selectedClassId);
    if (selected) return selected;
  }
  const first = (await getClasses(teacherId))[0];
  if (first) {
    await teachers.updateOne({ _id: teacherId }, { $set: { selectedClassId: first.id } });
  }
  return first;
}

/** Persist the selected class after verifying it belongs to the teacher. */
export async function selectClass(teacherId: string, classId: string): Promise<void> {
  if (!(await getClass(teacherId, classId))) throw new Error("Class not found.");
  const { teachers } = await connect();
  await teachers.updateOne({ _id: teacherId }, { $set: { selectedClassId: classId } });
}

/**
 * Create a class, assign the next palette color, and select it for the teacher.
 *
 * A numeric period is normalized to `Period N`; a blank room becomes `TBD`.
 */
export async function createClass(
  teacherId: string,
  input: { name: string; period: string; room: string },
): Promise<Classroom> {
  const name = input.name.trim();
  const rawPeriod = input.period.trim();
  if (!name || !rawPeriod) throw new Error("A class name and period are required.");
  const period = /^\d+$/.test(rawPeriod) ? `Period ${rawPeriod}` : rawPeriod;
  const room = input.room.trim() || "TBD";
  const id = randomUUID();
  const color = CLASS_COLORS[(await getClasses(teacherId)).length % CLASS_COLORS.length];

  const { classes, teachers } = await connect();
  const doc: ClassDoc = {
    _id: id,
    teacherId,
    period,
    name,
    room,
    color,
    archivedAt: null,
    createdAt: new Date(),
  };
  await classes.insertOne(doc);
  await teachers.updateOne({ _id: teacherId }, { $set: { selectedClassId: id } });
  return mapClass(doc);
}

/** Update an active class's name, period, and room, normalizing like create. */
export async function updateClass(
  teacherId: string,
  classId: string,
  input: { name: string; period: string; room: string },
): Promise<Classroom> {
  const name = input.name.trim();
  const rawPeriod = input.period.trim();
  if (!name || !rawPeriod) throw new Error("A class name and period are required.");
  const period = /^\d+$/.test(rawPeriod) ? `Period ${rawPeriod}` : rawPeriod;
  const room = input.room.trim() || "TBD";

  const { classes } = await connect();
  const result = await classes.updateOne(
    { _id: classId, teacherId, archivedAt: null },
    { $set: { name, period, room } },
  );
  if (!result.matchedCount) throw new Error("Class not found.");

  const updated = await classes.findOne({ _id: classId, teacherId });
  if (!updated) throw new Error("Class not found.");
  return mapClass(updated);
}

/**
 * If the removed class was selected, move the selection to the first remaining
 * active class (or clear it).
 */
async function selectFallbackClass(teacherId: string, removedClassId: string) {
  const { teachers } = await connect();
  const teacher = await teachers.findOne(
    { _id: teacherId },
    { projection: { selectedClassId: 1 } },
  );
  if (teacher?.selectedClassId !== removedClassId) return;

  const next = (await getClasses(teacherId))[0];
  await teachers.updateOne(
    { _id: teacherId },
    { $set: { selectedClassId: next?.id ?? null } },
  );
}

/**
 * Soft-delete a class by stamping `archivedAt`.
 *
 * Roster membership and incidents are preserved so the class can be restored.
 */
export async function archiveClass(teacherId: string, classId: string): Promise<void> {
  const { classes } = await connect();
  const result = await classes.updateOne(
    { _id: classId, teacherId, archivedAt: null },
    { $set: { archivedAt: new Date() } },
  );
  if (!result.matchedCount) throw new Error("Class not found.");
  await selectFallbackClass(teacherId, classId);
}

/** Restore an archived class to the active list. */
export async function restoreClass(teacherId: string, classId: string): Promise<void> {
  const { classes } = await connect();
  const result = await classes.updateOne(
    { _id: classId, teacherId, archivedAt: { $ne: null } },
    { $set: { archivedAt: null } },
  );
  if (!result.matchedCount) throw new Error("Archived class not found.");
}

/**
 * Permanently delete a class and everything tied to it.
 *
 * - Removes the class document.
 * - Pulls the class ID from every enrolled student's `classIds`.
 * - Deletes incidents for the class.
 * - Deletes students who were enrolled only in this class, plus their incidents.
 */
export async function deleteClass(teacherId: string, classId: string): Promise<void> {
  const { classes, students, incidents } = await connect();
  const doc = await classes.findOne({ _id: classId, teacherId });
  if (!doc) throw new Error("Class not found.");

  const affected = await students
    .find({ teacherId, classIds: classId }, { projection: { _id: 1 } })
    .toArray();

  await Promise.all([
    classes.deleteOne({ _id: classId, teacherId }),
    students.updateMany({ teacherId, classIds: classId }, { $pull: { classIds: classId } }),
    incidents.deleteMany({ teacherId, classId }),
  ]);

  // A student enrolled only in this class no longer belongs to any roster.
  const affectedIds = affected.map((student) => student._id);
  if (affectedIds.length) {
    const orphans = await students
      .find(
        { _id: { $in: affectedIds }, teacherId, classIds: { $size: 0 } },
        { projection: { _id: 1 } },
      )
      .toArray();
    const orphanIds = orphans.map((student) => student._id);
    if (orphanIds.length) {
      await incidents.deleteMany({ teacherId, studentId: { $in: orphanIds } });
      await students.deleteMany({ _id: { $in: orphanIds }, teacherId });
    }
  }

  await selectFallbackClass(teacherId, classId);
}

/** Student counts keyed by class ID, used by the class switcher. */
export async function getClassCounts(teacherId: string): Promise<Record<string, number>> {
  const { students } = await connect();
  const rows = await students
    .aggregate<{ _id: string; count: number }>([
      { $match: { teacherId } },
      { $unwind: "$classIds" },
      { $group: { _id: "$classIds", count: { $sum: 1 } } },
    ])
    .toArray();
  return Object.fromEntries(rows.map((row) => [row._id, Number(row.count)]));
}

/**
 * Roster rows for a class with per-student counts in the date range.
 *
 * Two aggregations run in parallel: one for entries/positive/concern inside the
 * range and one for the most recent entry of all time. The rows are merged in
 * memory so a student with no activity still appears with zero counts.
 *
 * The default range is the trailing 30 local days.
 */
export async function getRoster(
  teacherId: string,
  classId: string,
  range: DateWindow = { from: startOfDaysAgo(29), to: endOfToday() },
): Promise<RosterStudent[]> {
  const { students, incidents } = await connect();
  const docs = await students.find({ teacherId, classIds: classId }).toArray();
  docs.sort(byName);

  const ids = docs.map((doc) => doc._id);
  const [activity, lastRows] = ids.length
    ? await Promise.all([
        incidents
          .aggregate<{
            _id: string;
            entries: number;
            positive: number;
            concern: number;
          }>([
            {
              $match: {
                teacherId,
                classId,
                studentId: { $in: ids },
                occurredAt: { $gte: range.from, $lte: range.to },
              },
            },
            {
              $project: {
                // Keep the grouping key; an inclusion projection drops every
                // field it does not name and would bucket all rows under null.
                studentId: 1,
                positive: {
                  $size: {
                    $filter: {
                      input: "$behaviors",
                      as: "behavior",
                      cond: { $eq: ["$$behavior.tone", "positive"] },
                    },
                  },
                },
                concern: {
                  $size: {
                    $filter: {
                      input: "$behaviors",
                      as: "behavior",
                      cond: { $eq: ["$$behavior.tone", "concern"] },
                    },
                  },
                },
              },
            },
            {
              $group: {
                _id: "$studentId",
                entries: { $sum: 1 },
                positive: { $sum: "$positive" },
                concern: { $sum: "$concern" },
              },
            },
          ])
          .toArray(),
        incidents
          .aggregate<{ _id: string; lastAt: Date }>([
            { $match: { teacherId, classId, studentId: { $in: ids } } },
            { $group: { _id: "$studentId", lastAt: { $max: "$occurredAt" } } },
          ])
          .toArray(),
      ])
    : [[], []];
  const byStudent = new Map(activity.map((row) => [row._id, row]));
  const lastByStudent = new Map(lastRows.map((row) => [row._id, row.lastAt]));

  return docs.map((doc) => {
    const row = byStudent.get(doc._id);
    const lastAt = lastByStudent.get(doc._id);
    return {
      ...mapStudent(doc),
      entries: Number(row?.entries ?? 0),
      positive: Number(row?.positive ?? 0),
      concern: Number(row?.concern ?? 0),
      lastAt: lastAt ? lastAt.toISOString() : null,
    };
  });
}

/**
 * Dashboard aggregates for one class: roster size, today's entry and student
 * counts, positive share, the students logged today, and the five latest
 * entries of all time.
 */
export async function getDashboard(teacherId: string, classroom: Classroom): Promise<DashboardData> {
  const { students, incidents } = await connect();
  const today = startOfToday();
  const match = { teacherId, classId: classroom.id };

  const [rosterCount, todayDocs, latestDocs, recentRows, share] = await Promise.all([
    students.countDocuments({ teacherId, classIds: classroom.id }),
    incidents.find({ ...match, occurredAt: { $gte: today } }).sort({ occurredAt: -1 }).toArray(),
    incidents.find(match).sort({ occurredAt: -1 }).limit(5).toArray(),
    incidents
      .aggregate<{ _id: string; count: number; lastAt: Date }>([
        { $match: { ...match, occurredAt: { $gte: today } } },
        {
          $group: {
            _id: "$studentId",
            count: { $sum: 1 },
            lastAt: { $max: "$occurredAt" },
          },
        },
        { $sort: { lastAt: -1 } },
        { $limit: 5 },
      ])
      .toArray(),
    positiveShare({ ...match, occurredAt: { $gte: today } }),
  ]);

  const todayIncidents = todayDocs.map(mapIncident);
  const latest = latestDocs.map(mapIncident);

  const studentIds = new Set<string>([
    ...recentRows.map((row) => row._id),
    ...latest.map((incident) => incident.studentId),
  ]);
  const studentDocs = studentIds.size
    ? await students.find({ _id: { $in: [...studentIds] }, teacherId }).toArray()
    : [];
  const studentById = new Map(studentDocs.map((doc) => [doc._id, doc]));

  return {
    classroom,
    rosterCount,
    todayEntries: todayIncidents.length,
    todayStudents: new Set(todayIncidents.map((incident) => incident.studentId)).size,
    positiveShare: share,
    recentStudents: recentRows.flatMap((row) => {
      const student = studentById.get(row._id);
      if (!student) return [];
      return [
        {
          id: student._id,
          name: `${student.firstName} ${student.lastName}`,
          initials: `${student.firstName.charAt(0)}${student.lastName.charAt(0)}`.toUpperCase(),
          color: student.color,
          count: Number(row.count),
        },
      ];
    }),
    latest: latest.map((incident) => {
      const student = studentById.get(incident.studentId);
      return {
        ...incident,
        student: student
          ? mapStudent(student)
          : {
              id: incident.studentId,
              firstName: "Unknown",
              lastName: "",
              externalId: "",
              qrToken: "",
              color: "#64748b",
            },
      };
    }),
  };
}

/** Active behavior vocabulary, ordered for the entry form. */
export async function getBehaviors(teacherId: string): Promise<Behavior[]> {
  const { behaviors } = await connect();
  const docs = await behaviors
    .find({ teacherId, active: true })
    .sort({ sortOrder: 1, label: 1 })
    .toArray();
  return docs.map(mapBehavior);
}

/**
 * Per-teacher form settings with defaults applied when no document exists.
 *
 * Defaults: severity hidden, "Other" note required, haptics on, duplicate
 * warnings on.
 */
export async function getSettings(teacherId: string) {
  const { settings } = await connect();
  const doc = await settings.findOne({ _id: teacherId });

  return {
    showSeverity: Boolean(doc?.showSeverity ?? false),
    requireOtherNote: Boolean(doc?.requireOtherNote ?? true),
    haptics: Boolean(doc?.haptics ?? true),
    warnDuplicates: Boolean(doc?.warnDuplicates ?? true),
  };
}

/** Whether the student is enrolled in the given class. */
export async function isStudentInClass(
  teacherId: string,
  classId: string,
  studentId: string,
): Promise<boolean> {
  const { students } = await connect();
  const count = await students.countDocuments({ _id: studentId, teacherId, classIds: classId });
  return count > 0;
}

/**
 * Resolve which active class a student belongs to.
 *
 * Prefers the teacher's selected class when the student is enrolled in it,
 * otherwise the first matching class. Returns `undefined` when the student has
 * no active class.
 */
export async function getStudentClass(
  teacherId: string,
  studentId: string,
): Promise<Classroom | undefined> {
  const { students } = await connect();
  const student = await students.findOne(
    { _id: studentId, teacherId },
    { projection: { classIds: 1 } },
  );
  if (!student?.classIds?.length) return undefined;

  const selected = await getSelectedClass(teacherId);
  if (selected && student.classIds.includes(selected.id)) return selected;

  const classes = await getClasses(teacherId);
  return classes.find((candidate) => student.classIds.includes(candidate.id));
}

/**
 * Save one behavior entry for a student in a class.
 *
 * Validates enrollment and requires at least one behavior, then snapshots the
 * chosen behavior labels/tones/icons. `occurredAt` defaults to now. Returns the
 * new incident ID.
 */
export async function createIncident(input: {
  teacherId: string;
  classId: string;
  studentId: string;
  behaviors: Behavior[];
  note: string;
  severity: string | null;
  occurredAt?: string;
}): Promise<string> {
  if (!(await isStudentInClass(input.teacherId, input.classId, input.studentId))) {
    throw new Error("Student is not in this class.");
  }
  if (!input.behaviors.length) throw new Error("Choose at least one behavior.");

  const { incidents } = await connect();
  const id = randomUUID();
  const now = new Date();

  await incidents.insertOne({
    _id: id,
    teacherId: input.teacherId,
    studentId: input.studentId,
    classId: input.classId,
    occurredAt: input.occurredAt ? new Date(input.occurredAt) : now,
    note: input.note,
    severity: input.severity,
    source: "form",
    behaviors: input.behaviors.map((behavior) => ({
      id: behavior.id,
      label: behavior.label,
      tone: behavior.tone,
      icon: behavior.icon,
    })),
    createdAt: now,
  });

  return id;
}

/** Look up one incident owned by the teacher. */
export async function getIncident(
  teacherId: string,
  incidentId: string,
): Promise<Incident | undefined> {
  const { incidents } = await connect();
  const doc = await incidents.findOne({ _id: incidentId, teacherId });
  return doc ? mapIncident(doc) : undefined;
}

/**
 * Update an existing behavior entry.
 *
 * Ownership is enforced by `teacherId`; the student, class, source, and creation
 * timestamp are preserved. Chosen behaviors are re-snapshotted so historical
 * totals reflect the edit. `occurredAt` keeps the current timestamp when omitted.
 */
export async function updateIncident(
  teacherId: string,
  incidentId: string,
  input: {
    behaviors: Behavior[];
    note: string;
    severity: string | null;
    occurredAt?: string;
  },
): Promise<Incident> {
  if (!input.behaviors.length) throw new Error("Choose at least one behavior.");

  const { incidents } = await connect();
  const existing = await incidents.findOne({ _id: incidentId, teacherId });
  if (!existing) throw new Error("Entry not found.");

  let occurredAt = existing.occurredAt;
  if (input.occurredAt) {
    const parsed = new Date(input.occurredAt);
    if (Number.isNaN(parsed.getTime())) throw new Error("Enter a valid date and time.");
    occurredAt = parsed;
  }

  const result = await incidents.updateOne(
    { _id: incidentId, teacherId },
    {
      $set: {
        occurredAt,
        note: input.note,
        severity: input.severity,
        behaviors: input.behaviors.map((behavior) => ({
          id: behavior.id,
          label: behavior.label,
          tone: behavior.tone,
          icon: behavior.icon,
        })),
      },
    },
  );
  if (!result.matchedCount) throw new Error("Entry not found.");

  const updated = await incidents.findOne({ _id: incidentId, teacherId });
  if (!updated) throw new Error("Entry not found.");
  return mapIncident(updated);
}

/** Permanently delete one behavior entry owned by the teacher. */
export async function deleteIncident(teacherId: string, incidentId: string): Promise<void> {
  const { incidents } = await connect();
  const result = await incidents.deleteOne({ _id: incidentId, teacherId });
  if (!result.deletedCount) throw new Error("Entry not found.");
}

/**
 * Import a batch of parsed students into a class.
 *
 * For each row:
 * - invalid rows are skipped;
 * - an existing student ID joins this class instead of duplicating the record;
 * - an already-enrolled student is skipped;
 * - otherwise a new student is created with a fresh QR token.
 *
 * Insert races are handled by re-reading after a duplicate-key error. Returns
 * `added`, `enrolled`, and `skipped` counts for the form summary.
 */
export async function addStudentsBulk(
  teacherId: string,
  classId: string,
  rows: BulkStudentRow[],
): Promise<{ added: number; enrolled: number; skipped: number }> {
  if (!(await getClass(teacherId, classId))) throw new Error("Class not found.");

  const { students } = await connect();
  const now = new Date();
  let added = 0;
  let enrolled = 0;
  let skipped = 0;

  for (const row of rows) {
    if (row.error) {
      skipped++;
      continue;
    }

    const externalIdLower = row.externalId.trim().toLowerCase();
    const existing = await students.findOne({ teacherId, externalIdLower });
    if (existing) {
      if (existing.classIds.includes(classId)) {
        skipped++;
      } else {
        await students.updateOne({ _id: existing._id }, { $addToSet: { classIds: classId } });
        enrolled++;
      }
      continue;
    }

    try {
      await students.insertOne({
        _id: randomUUID(),
        teacherId,
        firstName: row.firstName,
        lastName: row.lastName,
        externalId: row.externalId.trim(),
        externalIdLower,
        qrToken: newQrToken(),
        color: STUDENT_COLORS[Math.floor(Math.random() * STUDENT_COLORS.length)],
        classIds: [classId],
        createdAt: now,
      });
      added++;
    } catch (error) {
      // Another request inserted the same student between the lookup and here.
      if (!isDuplicateKey(error)) throw error;
      const raced = await students.findOne({ teacherId, externalIdLower });
      if (raced && !raced.classIds.includes(classId)) {
        await students.updateOne({ _id: raced._id }, { $addToSet: { classIds: classId } });
        enrolled++;
      } else {
        skipped++;
      }
    }
  }

  return { added, enrolled, skipped };
}

/** Add a single student by delegating to the bulk importer. */
export async function addStudent(
  teacherId: string,
  classId: string,
  input: { firstName: string; lastName: string; externalId: string },
) {
  return addStudentsBulk(teacherId, classId, [
    {
      line: 1,
      raw: "",
      firstName: input.firstName,
      lastName: input.lastName,
      externalId: input.externalId,
    },
  ]);
}

/** Look up one student owned by the teacher. */
export async function getStudent(teacherId: string, studentId: string): Promise<Student | undefined> {
  const { students } = await connect();
  const doc = await students.findOne({ _id: studentId, teacherId });
  return doc ? mapStudent(doc) : undefined;
}

/**
 * Update a student's name and external ID.
 *
 * Student IDs are compared case-insensitively per teacher; conflicts are
 * rejected before the write and again if a concurrent insert wins the race.
 * Historical incidents are unaffected because they store snapshots.
 */
export async function updateStudent(
  teacherId: string,
  studentId: string,
  input: { firstName: string; lastName: string; externalId: string },
): Promise<Student> {
  const firstName = input.firstName.trim();
  const lastName = input.lastName.trim();
  const externalId = input.externalId.trim();
  if (!firstName || !lastName || !externalId) {
    throw new Error("A first name, last name, and student ID are required.");
  }

  const { students } = await connect();
  const externalIdLower = externalId.toLowerCase();
  const duplicate = await students.findOne({
    teacherId,
    externalIdLower,
    _id: { $ne: studentId },
  });
  if (duplicate) throw new Error("That student ID is already used by another student.");

  try {
    const result = await students.updateOne(
      { _id: studentId, teacherId },
      { $set: { firstName, lastName, externalId, externalIdLower } },
    );
    if (!result.matchedCount) throw new Error("Student not found.");
  } catch (error) {
    if (isDuplicateKey(error)) {
      throw new Error("That student ID is already used by another student.");
    }
    throw error;
  }

  const updated = await students.findOne({ _id: studentId, teacherId });
  if (!updated) throw new Error("Student not found.");
  return mapStudent(updated);
}

/**
 * Remove a student from one class.
 *
 * If the student has other classes, only membership changes. If this was their
 * final class, the student record and all of their incidents are deleted.
 */
export async function removeStudentFromClass(
  teacherId: string,
  classId: string,
  studentId: string,
): Promise<void> {
  const { students, incidents } = await connect();
  const student = await students.findOne({ _id: studentId, teacherId });
  if (!student) throw new Error("Student not found.");
  if (!student.classIds.includes(classId)) throw new Error("Student is not in this class.");

  const remaining = student.classIds.filter((id) => id !== classId);
  if (remaining.length) {
    await students.updateOne(
      { _id: studentId, teacherId },
      { $set: { classIds: remaining } },
    );
    return;
  }

  await students.deleteOne({ _id: studentId, teacherId });
  await incidents.deleteMany({ teacherId, studentId });
}

/**
 * Reduce any accepted scan payload to the opaque token or student ID:
 * legacy `ot://student/<token>`, printed `https://host/s/<token>` links,
 * `?code=<token>` links, or a plain ID.
 */
function scannedKey(rawCode: string): string {
  const code = rawCode.trim();
  const legacy = code.match(/^ot:\/\/student\/(.+)$/i);
  if (legacy) return legacy[1].trim();

  if (/^https?:\/\//i.test(code)) {
    try {
      const url = new URL(code);
      const param = url.searchParams.get("code")?.trim();
      if (param) return param;
      const short = url.pathname.match(/^\/s\/([^/]+)\/?$/i);
      if (short) return decodeURIComponent(short[1]).trim();
    } catch {
      // Not a usable URL; fall through and treat it as a raw code.
    }
  }

  return code;
}

/**
 * Resolve a scanned code to a student and class.
 *
 * Accepts a QR token or a student ID, selects the student's class, and returns
 * `null` when nothing matches or the student has no active class.
 */
export async function resolveScannedStudent(
  teacherId: string,
  rawCode: string,
): Promise<{ student: Student; classroom: Classroom } | null> {
  const key = scannedKey(rawCode);
  if (!key) return null;

  const { students } = await connect();
  const doc = await students.findOne({
    teacherId,
    $or: [{ qrToken: key }, { externalIdLower: key.toLowerCase() }],
  });
  if (!doc) return null;

  const classroom = await getStudentClass(teacherId, doc._id);
  if (!classroom) return null;

  const selected = await getSelectedClass(teacherId);
  if (selected?.id !== classroom.id) await selectClass(teacherId, classroom.id);

  return { student: mapStudent(doc), classroom };
}

/** The ten most recent entries for a student in a class, newest first. */
export async function getStudentHistory(
  teacherId: string,
  classId: string,
  studentId: string,
): Promise<Incident[]> {
  const { incidents } = await connect();
  const docs = await incidents
    .find({ teacherId, classId, studentId })
    .sort({ occurredAt: -1 })
    .limit(10)
    .toArray();
  return docs.map(mapIncident);
}

/**
 * Aggregated report data for one class and inclusive date window.
 *
 * The summary, behavior totals by student, student totals, chronological
 * entries, and positive share run in parallel. Behavior rows are merged and
 * sorted by count, and the entry log gives the UI gradebook-ready copy text.
 */
export async function getReport(
  teacherId: string,
  classId: string,
  range: DateWindow,
): Promise<ReportData> {
  const { students, incidents } = await connect();
  const match = { teacherId, classId, occurredAt: { $gte: range.from, $lte: range.to } };

  const [summaryRow, behaviorRows, studentRows, entryDocs, share] = await Promise.all([
    incidents
      .aggregate<{ entries: number; students: string[] }>([
        { $match: match },
        {
          $group: {
            _id: null,
            entries: { $sum: 1 },
            students: { $addToSet: "$studentId" },
          },
        },
      ])
      .toArray()
      .then((rows) => rows[0]),
    incidents
      .aggregate<{
        _id: { label: string; tone: BehaviorTone; studentId: string };
        count: number;
      }>([
        { $match: match },
        { $unwind: "$behaviors" },
        {
          $group: {
            _id: {
              label: "$behaviors.label",
              tone: "$behaviors.tone",
              studentId: "$studentId",
            },
            count: { $sum: 1 },
          },
        },
      ])
      .toArray(),
    incidents
      .aggregate<{ _id: string; count: number }>([
        { $match: match },
        { $group: { _id: "$studentId", count: { $sum: 1 } } },
      ])
      .toArray(),
    incidents.find(match).sort({ occurredAt: 1 }).toArray(),
    positiveShare(match),
  ]);

  const studentIds = new Set<string>([
    ...studentRows.map((row) => row._id),
    ...behaviorRows.map((row) => row._id.studentId),
  ]);
  const studentDocs = studentIds.size
    ? await students.find({ _id: { $in: [...studentIds] }, teacherId }).toArray()
    : [];
  const studentById = new Map(studentDocs.map((doc) => [doc._id, doc]));

  const log = entryDocs.flatMap<ReportLogEntry>((doc) => {
    const student = studentById.get(doc.studentId);
    if (!student) return [];
    const incident = mapIncident(doc);
    return [
      {
        id: incident.id,
        student: mapStudent(student),
        occurredAt: incident.occurredAt,
        note: incident.note,
        behaviors: incident.behaviors,
      },
    ];
  });

  const behaviorMap = new Map<
    string,
    { label: string; tone: BehaviorTone; count: number; students: Map<string, number> }
  >();
  for (const row of behaviorRows) {
    const key = `${row._id.tone}\u0000${row._id.label}`;
    const entry = behaviorMap.get(key) ?? {
      label: row._id.label,
      tone: row._id.tone,
      count: 0,
      students: new Map<string, number>(),
    };
    const count = Number(row.count);
    entry.count += count;
    entry.students.set(row._id.studentId, (entry.students.get(row._id.studentId) ?? 0) + count);
    behaviorMap.set(key, entry);
  }

  const behaviorList = [...behaviorMap.values()]
    .map((row) => ({
      label: row.label,
      tone: row.tone,
      count: row.count,
      students: [...row.students.entries()]
        .flatMap(([id, count]) => {
          const doc = studentById.get(id);
          return doc ? [{ id, name: nameOf(mapStudent(doc)), count }] : [];
        })
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  const studentList = studentRows.flatMap((row) => {
    const doc = studentById.get(row._id);
    if (!doc) return [];
    return [{ ...mapStudent(doc), count: Number(row.count) }];
  });
  studentList.sort((a, b) => b.count - a.count || byName(a, b));

  return {
    entries: Number(summaryRow?.entries ?? 0),
    students: summaryRow?.students?.length ?? 0,
    positiveShare: share,
    behaviors: behaviorList,
    studentRows: studentList,
    log,
  };
}

/** Simple account totals shown on the Settings page. */
export async function getStats(teacherId: string) {
  const { classes, students, incidents } = await connect();
  const [classCount, studentCount, incidentCount] = await Promise.all([
    classes.countDocuments({ teacherId, archivedAt: null }),
    students.countDocuments({ teacherId }),
    incidents.countDocuments({ teacherId }),
  ]);
  return {
    classes: classCount,
    students: studentCount,
    incidents: incidentCount,
  };
}

/**
 * Default behavior vocabulary created for every new teacher.
 *
 * Settings are written last and act as the seed-complete marker used by
 * `ensureTeacher`.
 */
async function seedTeacher(teacherId: string) {
  const { behaviors, settings } = await connect();

  const behaviorSeeds: Array<{ key: string; label: string; tone: BehaviorTone; icon: string }> = [
    { key: "on_task", label: "On task", tone: "positive", icon: "✅" },
    { key: "helping", label: "Helping others", tone: "positive", icon: "🤝" },
    { key: "participating", label: "Participating", tone: "positive", icon: "🙋" },
    { key: "disrespect", label: "Disrespect", tone: "concern", icon: "🗯️" },
    { key: "off_task", label: "Off-task", tone: "concern", icon: "💭" },
    { key: "phone", label: "Phone use", tone: "concern", icon: "📱" },
    { key: "disruption", label: "Disruption", tone: "concern", icon: "🔊" },
    { key: "tardy", label: "Tardy", tone: "concern", icon: "⏰" },
    { key: "unprepared", label: "Unprepared", tone: "concern", icon: "🎒" },
    { key: "other", label: "Other", tone: "neutral", icon: "＋" },
  ];

  const behaviorDocs: BehaviorDoc[] = behaviorSeeds.map((behavior, index) => ({
    _id: randomUUID(),
    teacherId,
    label: behavior.label,
    tone: behavior.tone,
    icon: behavior.icon,
    active: true,
    system: behavior.key === "other",
    requiresNote: false,
    sortOrder: index,
  }));
  await behaviors.insertMany(behaviorDocs);

  // Settings are written last: their presence marks the seed as complete.
  await settings.insertOne({
    _id: teacherId,
    teacherId,
    showSeverity: false,
    requireOtherNote: true,
    haptics: true,
    warnDuplicates: true,
  });
}

/** Display name for a teacher, falling back to the email when the name is blank. */
export function teacherDisplayName(teacher: Teacher) {
  return teacher.name || teacher.email;
}

/** Full display name for a student. */
export function studentName(student: Student) {
  return nameOf(student);
}
