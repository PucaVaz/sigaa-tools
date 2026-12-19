// Field names mirror the Python dataclasses in sigaa/models.py so the stored
// rows and the CLI/MCP JSON stay wire-compatible with the reference.

export interface Student {
  matricula: string;
  name: string;
  course: string | null;
  email: string | null;
  semester: string | null;
}

export interface Turma {
  id_turma: string;
  name: string;
  code: string | null;
  room: string | null;
  schedule_raw: string | null;
  semester: string | null;
  // JSF postback hooks captured from the portal card, needed to enter the turma.
  // Parsers always set them; the store never persists them.
  field?: string | null;
  form_id?: string | null;
}

export interface Professor {
  id_turma: string;
  name: string;
  department: string | null;
  email: string | null;
}

export interface NewsItem {
  id: string;
  id_turma: string;
  date: string;
  title: string;
  body: string | null;
  // JSF form id for the per-row "Visualizar" body postback; parser output only.
  form_id?: string | null;
}

export interface Material {
  id: string;
  id_turma: string;
  topic: string;
  title: string;
  kind: string;
  url: string | null;
}

export interface Grade {
  semester: string;
  code: string;
  discipline: string;
  units: string[];
  exam: string | null;
  result: string | null;
  absences: string | null;
  status: string | null;
}

export interface Assessment {
  unit: string;
  label: string;
  grade: string;
}

export interface TurmaGrade {
  id_turma: string;
  units: string[];
  exam: string | null;
  result: string | null;
  absences: string | null;
  status: string | null;
  assessments: Assessment[];
}

export interface AttendanceRecord {
  date: string;
  status: string;
  justified: boolean;
}

export interface Attendance {
  id_turma: string;
  records: AttendanceRecord[];
  total_absences: number | null;
  justified_absences: number | null;
  max_absences: number | null;
}

export interface StoredDeadline {
  id: string;
  id_turma: string | null;
  kind: string | null;
  title: string | null;
  date: string | null;
  detail: string | null;
  body: string | null;
}

export interface SyncRunSummary {
  started_at: string;
  new_count: number;
  ok: boolean;
  detail: string | null;
}

// Parser and live-feature models. Field names match the dataclasses so
// `dataclasses.asdict` output and these objects serialize identically.

export interface Classmate {
  id_turma: string;
  name: string;
}

export interface WorkloadProgress {
  description: string;
  completed_hours: number;
  total_hours: number;
  completed_percent: number;
  remaining_percent_raw: string | number | null;
}

export interface CurriculumComponent {
  code: string;
  name: string;
  integration_type: string;
  period: number | null;
  workload_hours: number;
  required: boolean;
  status: string;
  status_raw: string | null;
  prerequisite: string | null;
  corequisite: string | null;
  period_raw: number | string | null;
  prerequisite_met: boolean;
}

export interface CurriculumStatus {
  curriculum: string;
  max_semester_workload_hours: number | null;
  min_semester_workload_hours: number | null;
  maximum_completion_term: string | null;
  progress: WorkloadProgress[];
  components: CurriculumComponent[];
  /** Decimal text, exactly as Python's `str(Decimal)` renders it. */
  cra: string | null;
  cra_source: string;
}

export interface ExtensionParticipation {
  kind: string;
  title: string;
  action_code: string | null;
  year: number | null;
  category: string | null;
  role: string | null;
  start_date: string | null;
  end_date: string | null;
  registered_on: string | null;
  frequency: string | null;
  status: string | null;
  declaration_available: boolean;
  certificate_available: boolean;
  sigaa_id: string | null;
}

export interface PlanEntry {
  start: string;
  end: string;
  description: string;
}

export interface PlanEvaluation {
  date: string;
  description: string;
}

export interface CoursePlan {
  id_turma: string;
  schedule: PlanEntry[];
  evaluations: PlanEvaluation[];
}

export interface Deadline {
  id: string;
  id_turma: string;
  kind: string;
  title: string;
  date: string;
  detail: string | null;
  body: string | null;
}

export interface ClassActivity {
  id_turma: string;
  kind: string;
  title: string;
  period: string;
  description: string;
  links: string[];
  group: string | null;
}

export interface SipacInterestedParty {
  kind: string;
  identifier: string;
  name: string;
}

export interface SipacDocument {
  order: number;
  kind: string;
  date: string;
  origin: string;
  nature: string;
  download_url: string | null;
}

export interface SipacMovement {
  sent_at: string;
  origin_unit: string;
  destination_unit: string;
  sent_by: string;
  received_at: string | null;
  received_by: string | null;
  urgent: boolean;
}

export interface SipacStatusChange {
  date: string;
  user: string;
  status: string;
  note: string | null;
}

export interface SipacAttachedFile {
  name: string;
  description: string | null;
  download_url: string | null;
}

export interface SipacProcess {
  number: string;
  public_url: string;
  origin: string | null;
  opened_at: string | null;
  opened_by: string | null;
  subject: string | null;
  detailed_subject: string | null;
  nature: string | null;
  origin_unit: string | null;
  status: string | null;
  registered_on: string | null;
  note: string | null;
  interested_parties: SipacInterestedParty[];
  documents: SipacDocument[];
  movements: SipacMovement[];
  status_changes: SipacStatusChange[];
  attached_files: SipacAttachedFile[];
}

export interface SipacProcessSearchResult {
  number: string;
  subject: string;
  interested_parties: string[];
  origin_unit: string;
  public_url: string;
}

export interface SipacProcessSearchPage {
  query_type: string;
  query: string;
  page: number;
  total_pages: number;
  total_results: number;
  results: SipacProcessSearchResult[];
}

export interface ExtensionOpportunity {
  opportunity_id: string;
  title: string;
  paid_slots: number | null;
  coordinator: string | null;
  unit: string | null;
  unit_code: string | null;
  can_apply: boolean;
}

export interface ExtensionSelectionForm {
  opportunity_id: string;
  title: string;
  action_code: string | null;
  coordinator: string | null;
  kind: string | null;
  unit: string | null;
  funding: string | null;
}

export interface ExtensionRegistration {
  status: string;
  messages: string[];
}

export interface OpenTurma {
  turma_id: string;
  component_code: string;
  component_name: string;
  kind: string;
  level: string | null;
  allowed: boolean;
  has_reservation: boolean;
  turma_label: string | null;
  teachers: string | null;
  schedule_raw: string | null;
  room: string | null;
  capacity: string | null;
}

// TS-only (no Python equivalent): the SIGAA Caixa Postal. The recipient is
// always the student, so it is never part of either model.

/** One row of the Caixa Postal inbox, as the list page shows it. */
export interface MessageSummary {
  id: string;
  /** The list cuts long subjects to 50 characters plus "..."; the message page has the full text. */
  subject: string;
  /** The sender's SIGAA login. */
  sender: string;
  /** The sender's unit, abbreviated with its code. */
  sender_unit: string;
  /** "dd/mm/yyyy HH:MM", as SIGAA shows it. */
  date: string;
  unread: boolean;
}

/** One Caixa Postal message, opened. */
export interface Message {
  id: string;
  subject: string;
  /** The sender's full name. */
  sender: string;
  sender_unit: string;
  date: string;
  body: string;
}
