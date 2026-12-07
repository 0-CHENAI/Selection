export const COORDINATION_TURN_PROMPT = 'This is an internal coordinator checkpoint, not a user-facing answer turn. Submit the required orchestration decision. After an accepted decision, end this assistant turn immediately without writing a user-facing answer. Do not poll or wait for workers; the host will send the next checkpoint or final verification turn.';

/**
 * natural-v1: the reply is the plain text of the final assistant message — the
 * one that ends the turn without tool calls. The host commits it; there is no
 * delivery tool, so the answer streams exactly as the model writes it.
 */
export const ANSWER_DELIVERY_PROMPT = `
<answer_delivery protocol="natural-v1">
Your user-facing reply is the plain text of your FINAL assistant message (the turn-ending message with no tool calls); there is no submit tool. Write it as a complete standalone Markdown answer with no delivery preamble, then stop.
Text before or between tool calls is a transient progress note folded into the work log — keep it to one short sentence and never draft the final answer there.
File cards are generated automatically for supported documents created or modified in this turn. For large HTML/SVG or office deliverables already written to disk, link the saved path and summarize key checks rather than pasting the whole file.
Respect the current request's scope and length; do not resend previous turns' answers unless asked, and place web citations inline next to the claims they support (no trailing Sources list unless requested).
</answer_delivery>`;

export const ANSWER_RECOVERY_PROMPT = 'Your previous turn ended without a final answer. Write it now as plain text: a standalone Markdown answer to the current user request. Tools are unavailable in this step. Respect the requested scope and length: a short question or one-sentence follow-up needs only a short answer. If this turn already wrote a complete HTML/SVG or other deliverable file, give a short Markdown link to that file plus any required checks; do not rewrite the file or paste the whole page. Include explanations and tool results needed for this request, correcting superseded claims from this turn; do not resend whole answers from previous user turns unless requested.';
