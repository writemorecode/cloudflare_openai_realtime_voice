/** Owns job registration, dispatch, state transitions, and review selection. */
import { Result } from "better-result";

import {
  registerTranscriptionSql,
  transcriptionJobId,
  type RecordingSource,
} from "./job-registration";
import type { TranscriptionErrorCode } from "./transcription-errors";

export interface TranscriptionWorkflowParams extends RecordingSource {
  readonly jobId: string;
  readonly conversationId: string;
}

export type TranscriptionStatus = "queued" | "running" | "complete" | "failed";

interface RecordingTranscription {
  readonly status: TranscriptionStatus;
  readonly transcriptKey: string | null;
}

interface QueuedTranscriptionJobRow {
  readonly id: string;
  readonly conversation_id: string;
  readonly source_object_key: string;
  readonly source_etag: string;
}

const DISPATCH_RETRY_AFTER_MS = 5 * 60 * 1000;
const DISPATCH_BATCH_SIZE = 100;
const WORKFLOW_RETENTION = {
  successRetention: "30 days",
  errorRetention: "30 days",
} as const;

interface TranscriptionDispatchBindings {
  readonly EXAM_DB: D1Database;
  readonly TRANSCRIPTION_WORKFLOW: Pick<Env["TRANSCRIPTION_WORKFLOW"], "createBatch">;
}

export type EnqueueTranscriptionOutcome =
  | "enqueued"
  | "already_exists"
  | "exam_incomplete"
  | "dispatch_pending";

export async function enqueueCompletedRecordingTranscription(
  env: TranscriptionDispatchBindings,
  input: RecordingSource & { readonly conversationId: string; readonly createdAt: number },
): Promise<EnqueueTranscriptionOutcome> {
  let jobId = await transcriptionJobId(input.conversationId, input);
  const inserted = await env.EXAM_DB.prepare(
    registerTranscriptionSql(["?", "?", "?", "?", "?"], "automatic"),
  )
    .bind(jobId, input.objectKey, input.etag, input.createdAt, input.conversationId)
    .run();
  const outcome = inserted.meta.changes === 0 ? "already_exists" : "enqueued";
  if (outcome === "already_exists") {
    const existing = await env.EXAM_DB.prepare(
      `SELECT jobs.id, jobs.status FROM transcription_jobs AS jobs
       JOIN examination_sessions AS sessions ON sessions.id = jobs.examination_session_id
       WHERE sessions.conversation_id = ? AND sessions.question_state = 'complete'
         AND jobs.source_object_key = ? AND jobs.source_etag = ?`,
    )
      .bind(input.conversationId, input.objectKey, input.etag)
      .first<{ id: string; status: TranscriptionStatus }>();
    if (existing === null) return "exam_incomplete";
    if (existing.status !== "queued") return outcome;
    jobId = existing.id;
  }

  const params: TranscriptionWorkflowParams = {
    jobId,
    conversationId: input.conversationId,
    objectKey: input.objectKey,
    etag: input.etag,
  };
  const dispatched = await dispatchTranscriptionJobs(env, [{ id: jobId, params }], Date.now());
  return dispatched.isOk() ? outcome : "dispatch_pending";
}

export async function reconcileQueuedTranscriptionJobs(
  env: TranscriptionDispatchBindings,
  now = Date.now(),
) {
  const retryBefore = now - DISPATCH_RETRY_AFTER_MS;
  const rows = await env.EXAM_DB.prepare(
    `SELECT jobs.id, sessions.conversation_id, jobs.source_object_key, jobs.source_etag
     FROM transcription_jobs AS jobs
     JOIN examination_sessions AS sessions ON sessions.id = jobs.examination_session_id
     WHERE jobs.status = 'queued'
       AND (jobs.last_enqueue_attempt_at IS NULL OR jobs.last_enqueue_attempt_at <= ?)
     ORDER BY jobs.created_at
     LIMIT ?`,
  )
    .bind(retryBefore, DISPATCH_BATCH_SIZE)
    .all<QueuedTranscriptionJobRow>();
  const jobs = rows.results.map((row) => ({
    id: row.id,
    params: {
      jobId: row.id,
      conversationId: row.conversation_id,
      objectKey: row.source_object_key,
      etag: row.source_etag,
    },
  }));
  const dispatched = await dispatchTranscriptionJobs(env, jobs, now);
  return dispatched.isOk() ? Result.ok(jobs.length) : dispatched;
}

async function dispatchTranscriptionJobs(
  env: TranscriptionDispatchBindings,
  jobs: readonly { readonly id: string; readonly params: TranscriptionWorkflowParams }[],
  attemptedAt: number,
) {
  if (jobs.length === 0) return Result.ok(undefined);
  await env.EXAM_DB.batch(
    jobs.map((job) =>
      env.EXAM_DB.prepare(
        `UPDATE transcription_jobs
         SET enqueue_attempts = enqueue_attempts + 1, last_enqueue_attempt_at = ?
         WHERE id = ? AND status = 'queued'`,
      ).bind(attemptedAt, job.id),
    ),
  );
  const dispatched = await Result.tryPromise({
    try: () =>
      env.TRANSCRIPTION_WORKFLOW.createBatch(
        jobs.map((job) => ({ id: job.id, params: job.params, retention: WORKFLOW_RETENTION })),
      ),
    catch: (cause) => cause,
  });
  if (dispatched.isOk()) {
    await setDispatchError(env.EXAM_DB, jobs, null);
    return Result.ok(undefined);
  }
  await setDispatchError(env.EXAM_DB, jobs, "workflow_enqueue_failed");
  return Result.err(
    new Error("The transcription Workflow could not be enqueued.", {
      cause: dispatched.error,
    }),
  );
}

async function setDispatchError(
  database: D1Database,
  jobs: readonly { readonly id: string }[],
  errorCode: string | null,
): Promise<void> {
  await database.batch(
    jobs.map((job) =>
      database
        .prepare(`UPDATE transcription_jobs SET error_code = ? WHERE id = ? AND status = 'queued'`)
        .bind(errorCode, job.id),
    ),
  );
}

export async function findRecordingTranscription(
  database: D1Database,
  examinationSessionId: string,
  source: RecordingSource,
): Promise<RecordingTranscription | null> {
  return database
    .prepare(
      `SELECT status, transcript_key AS transcriptKey FROM transcription_jobs
     WHERE examination_session_id = ? AND source_object_key = ? AND source_etag = ?`,
    )
    .bind(examinationSessionId, source.objectKey, source.etag)
    .first<RecordingTranscription>();
}

export async function startTranscriptionJob(
  database: D1Database,
  job: TranscriptionWorkflowParams,
  now: number,
): Promise<boolean> {
  const result = await database
    .prepare(
      `UPDATE transcription_jobs
     SET status = 'running', started_at = COALESCE(started_at, ?), error_code = NULL
     WHERE id = ? AND source_object_key = ? AND source_etag = ?
       AND examination_session_id IN (SELECT id FROM examination_sessions WHERE conversation_id = ?)`,
    )
    .bind(now, job.jobId, job.objectKey, job.etag, job.conversationId)
    .run();
  return result.meta.changes === 1;
}

export async function finishTranscriptionJob(
  database: D1Database,
  job: TranscriptionWorkflowParams,
  outcome:
    | { transcriptKey: string; completedAt: number }
    | { errorCode: TranscriptionErrorCode; completedAt: number },
): Promise<void> {
  const transcriptKey = "transcriptKey" in outcome ? outcome.transcriptKey : null;
  const errorCode = "errorCode" in outcome ? outcome.errorCode : null;
  await database
    .prepare(
      `UPDATE transcription_jobs SET status = ?, transcript_key = ?, error_code = ?, completed_at = ?
     WHERE id = ? AND source_object_key = ? AND source_etag = ?
       AND examination_session_id IN (SELECT id FROM examination_sessions WHERE conversation_id = ?)`,
    )
    .bind(
      errorCode === null ? "complete" : "failed",
      transcriptKey,
      errorCode,
      outcome.completedAt,
      job.jobId,
      job.objectKey,
      job.etag,
      job.conversationId,
    )
    .run();
}
