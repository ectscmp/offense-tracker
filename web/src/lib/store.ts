import "server-only";
import * as localStore from "@/lib/db-local";
import * as mongoStore from "./db";

/**
 * Data-store switch.
 *
 * Development defaults to the JSON store in `web/.data/dev-db.json`, so no
 * MongoDB connection is opened. Set `DEV_STORE=mongo` to use Mongo while
 * developing. Production always uses Mongo; the local store also refuses to
 * run outside development.
 *
 * Both backends implement the same API (see `db.ts` and `db-local.ts`), so
 * pages and server actions import everything from this module instead of a
 * concrete database implementation.
 */
export function isLocalStoreEnabled(): boolean {
  return (
    process.env.NODE_ENV === "development" &&
    process.env.DEV_STORE?.trim().toLowerCase() !== "mongo"
  );
}

/**
 * The shared store surface. Display-name helpers are excluded because they are
 * pure formatting functions exported by `db.ts`, not persistence operations.
 */
type StoreApi = Omit<typeof mongoStore, "teacherDisplayName" | "studentName">;

/**
 * The active backend, chosen once at module load. Next.js caches modules per
 * server process, so the choice stays stable for the life of the process.
 */
const store: StoreApi = isLocalStoreEnabled() ? localStore : mongoStore;

// ---------------------------------------------------------------------------
// Stable re-exports used by the app.
//
// Names mirror the underlying store functions so call sites can `import { ... }
// from "@/lib/store"` without knowing which backend is active.
// ---------------------------------------------------------------------------

/** Verify the database (or local data file) is reachable; used by `/api/health`. */
export const pingDatabase = store.pingDatabase;
/** Create or refresh the teacher record for a signed-in account. */
export const ensureTeacher = store.ensureTeacher;
/** Active classes for a teacher, ordered oldest first. */
export const getClasses = store.getClasses;
/** Archived classes for a teacher, most recently archived first. */
export const getArchivedClasses = store.getArchivedClasses;
/** Look up one active class owned by the teacher. */
export const getClass = store.getClass;
/** The teacher's selected class, falling back to their first active class. */
export const getSelectedClass = store.getSelectedClass;
/** Persist the teacher's selected class after validating ownership. */
export const selectClass = store.selectClass;
/** Create a class and select it for the teacher. */
export const createClass = store.createClass;
/** Update a class's name, period, and room. */
export const updateClass = store.updateClass;
/** Soft-delete a class while keeping its roster and entries. */
export const archiveClass = store.archiveClass;
/** Restore an archived class to the active list. */
export const restoreClass = store.restoreClass;
/** Permanently delete a class, its membership, and its incidents. */
export const deleteClass = store.deleteClass;
/** Student counts keyed by class ID. */
export const getClassCounts = store.getClassCounts;
/** Roster rows with behavior counts for a date window. */
export const getRoster = store.getRoster;
/** Dashboard aggregates for the selected class. */
export const getDashboard = store.getDashboard;
/** Active behavior vocabulary for a teacher. */
export const getBehaviors = store.getBehaviors;
/** Per-teacher form preferences with defaults applied. */
export const getSettings = store.getSettings;
/** Whether a student is enrolled in a specific class. */
export const isStudentInClass = store.isStudentInClass;
/** Resolve which class a student belongs to, preferring the selected class. */
export const getStudentClass = store.getStudentClass;
/** Save one behavior entry and return its ID. */
export const createIncident = store.createIncident;
/** Look up one saved behavior entry owned by the teacher. */
export const getIncident = store.getIncident;
/** Update an existing behavior entry's behaviors, note, severity, and time. */
export const updateIncident = store.updateIncident;
/** Permanently delete one behavior entry owned by the teacher. */
export const deleteIncident = store.deleteIncident;
/** Insert or enroll a batch of parsed students, returning counts by outcome. */
export const addStudentsBulk = store.addStudentsBulk;
/** Add a single student by delegating to the bulk importer. */
export const addStudent = store.addStudent;
/** Look up one student owned by the teacher. */
export const getStudent = store.getStudent;
/** Update a student's name and unique external ID. */
export const updateStudent = store.updateStudent;
/** Remove a student from one class, deleting their record if it was their last. */
export const removeStudentFromClass = store.removeStudentFromClass;
/** Resolve a scanned QR token or student ID and select the student's class. */
export const resolveScannedStudent = store.resolveScannedStudent;
/** Most recent ten entries for a student in a class. */
export const getStudentHistory = store.getStudentHistory;
/** Aggregated report data for a class and date window. */
export const getReport = store.getReport;
/** Simple counts of classes, students, and entries for Settings. */
export const getStats = store.getStats;
