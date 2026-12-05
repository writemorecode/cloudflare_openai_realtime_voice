import { useEffect, useState } from "react";

import type {
  ConversationApi,
  ExaminationSession,
  Transcript,
} from "@ai-oral-exam/conversation-client";

export type ReviewTranscript =
  | { status: "not_scheduled" | "processing" | "loading" }
  | { status: "unavailable"; message?: string }
  | { status: "ready"; transcript: Transcript };

type SessionReview =
  | { status: "loading" | "no_recording" }
  | { status: "error"; message: string }
  | { status: "recording"; session: ExaminationSession; transcript: ReviewTranscript };

const POLL_INTERVAL_MS = 5_000;

/** Loads the review for one Examination Session and owns all subsequent requests for it. */
export function useSessionReview(
  api: ConversationApi,
  examinationSessionId: string,
): SessionReview {
  const [review, setReview] = useState<SessionReview>({ status: "loading" });

  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    setReview({ status: "loading" });

    const refresh = async () => {
      const result = await api.getExaminationSession(examinationSessionId);
      if (disposed) return;
      if (!result.isOk()) {
        const message = result.error.message;
        setReview((previous) =>
          previous.status === "recording"
            ? { ...previous, transcript: { status: "unavailable", message } }
            : { status: "error", message },
        );
        return;
      }
      const session = result.value;
      if (!session.recordingAvailable) {
        setReview({ status: "no_recording" });
        return;
      }
      switch (session.transcriptionStatus) {
        case null:
          setReview({ status: "recording", session, transcript: { status: "not_scheduled" } });
          break;
        case "failed":
          setReview({ status: "recording", session, transcript: { status: "unavailable" } });
          break;
        case "queued":
        case "running":
          setReview({ status: "recording", session, transcript: { status: "processing" } });
          timer = window.setTimeout(() => void refresh(), POLL_INTERVAL_MS);
          break;
        case "complete": {
          setReview({ status: "recording", session, transcript: { status: "loading" } });
          const transcript = await api.getExaminationSessionTranscript(examinationSessionId);
          if (disposed) return;
          setReview({
            status: "recording",
            session,
            transcript: transcript.isOk()
              ? { status: "ready", transcript: transcript.value }
              : { status: "unavailable", message: transcript.error.message },
          });
          break;
        }
      }
    };
    void refresh();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [api, examinationSessionId]);

  return review;
}
