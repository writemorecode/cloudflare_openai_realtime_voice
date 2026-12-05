/** Registration rules shared by the Worker and the operator's Wrangler adapter. */
export const TRANSCRIPTION_MODEL = "gpt-4o-transcribe-diarize";

export interface RecordingSource {
  readonly objectKey: string;
  readonly etag: string;
}

export async function transcriptionJobId(
  conversationId: string,
  source: RecordingSource,
): Promise<string> {
  const bytes = new TextEncoder().encode(`${source.objectKey}\n${source.etag}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `transcription-${conversationId}-${hash.slice(0, 24)}`;
}

// The Worker supplies bind placeholders; Wrangler supplies values quoted by its SQL adapter.
export function registerTranscriptionSql(
  [jobId, objectKey, etag, createdAt, conversationId]: readonly [
    string,
    string,
    string,
    string,
    string,
  ],
  mode: "automatic" | "manual",
): string {
  const conflict =
    mode === "manual" ? "DO UPDATE SET model = excluded.model RETURNING id" : "DO NOTHING";
  return `INSERT INTO transcription_jobs (
  id, examination_session_id, source_object_key, source_etag, model, status, created_at
)
SELECT ${jobId}, sessions.id, ${objectKey}, ${etag}, '${TRANSCRIPTION_MODEL}', 'queued', ${createdAt}
FROM examination_sessions AS sessions
WHERE sessions.conversation_id = ${conversationId} AND sessions.question_state = 'complete'
ON CONFLICT(source_object_key, source_etag) ${conflict}`;
}
