import { tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { ASK_MAX, LABEL_MAX, LABEL_WORDS, RECAP_MAX, REPLIES_MAX, WRAP_UP_TOOL, readWrapUp, sendable } from '../shared/wrapUp.ts'
import { refuse, reply } from './children.ts'

/** Told to every chat, with the board's instructions, so it knows to end its turns of work with the box. */
export const WRAP_UP_INSTRUCTIONS =
  "Every turn in which you changed files, ran commands or did multi-step work ends with wrap_up, called once the turn's work is done: it fills the next-step box the chat shows at the end of your turn, with a short recap and, when the user has a decision to make, one question and a button or two that answer it in one press. Skip it for short answers and pure conversation."

const DESCRIPTION = [
  'Fill the "next step" box the chat shows at the end of your turn: a two-or-three-sentence recap and, when this turn leaves the user a decision to make or a step to take, one question and buttons that answer it. A turn with nothing pending sends the recap alone, and the chat then draws no box.',
  'Call it once in every turn in which you changed files, ran commands or completed multi-step work, when the work is done. Skip it for short answers, pure conversation, or a brief read-and-explain turn; but a reply that names a follow-up is not brief: ask or propose it, and call this.',
  "When the box shows your question, it ends your turn: write no text after this call, since the recap and question say what the user needs and your work above holds the detail. Otherwise write your closing message after it, as usual, with any question the box didn't show.",
  'Fields (write recap last); ask and recap are said to the user, in the second person; a button\'s label is the user\'s words back to you:',
  `- ask (with actions, only when the next move is the user's call: a choice of approach, a go-ahead to fix, commit, push or send, an approval): just that ONE decision in one short sentence, never two joined by "and" ("Which fix first?"), with no reason or recommendation and without listing the options the buttons give. At most ${ASK_MAX} characters.`,
  `- recap: what is now true or changed, then where it stands, including what is not done or not verified (for example: nothing committed, or not checked in the app). Two or three short sentences, about 40 words / ${RECAP_MAX} characters. No recommendation here. It must stand on its own: never point at anything else in the conversation ("see above", "listed below").`,
].join('\n\n')

export function wrapUpTool() {
  return tool(
    WRAP_UP_TOOL,
    DESCRIPTION,
    {
      ask: z.string().optional().describe(`The one question (≤${ASK_MAX} chars) when the next move is the user's call: the decision alone, with no reason or recommendation and without listing the options the buttons give. Omit it, and actions, when nothing waits on the user.`),
      actions: z
        .array(
          z.object({
            label: z
              .string()
              .describe(`The button text, 1–3 words (${LABEL_WORDS} only when three can't say it) / ${LABEL_MAX} characters, e.g. "Yes, fix it", "Not now": a button, not a sentence. A click sends it to you as the user's answer. No leading / or !.`),
          }),
        )
        .optional()
        .describe(`1–${REPLIES_MAX} buttons answering ask, your recommendation first (drawn as the primary button). Another is there only when it's a realistic alternative, not a menu of everything you mentioned. Never repeat an offer the user passed over unless what it acts on has changed.`),
      blocked: z.boolean().optional().describe('true when your work stops here until the user answers; omit when the answer can wait.'),
      recap: z.string().describe(`Two or three short sentences to the user (≤${RECAP_MAX} chars): what is now true or changed, then where it stands, including what is not done or not verified.`),
    },
    async (input) => {
      const box = readWrapUp(input)
      if (!box.recap) return refuse('recap is required: what is now true or changed and where it stands, said to the user in two or three sentences.')
      // Advice for the next call rather than a refusal: the box shows what it can of this one.
      const advice: string[] = []
      const asked = !!input.ask?.trim()
      const labels = (input.actions ?? []).map((a) => a.label.trim())
      if ((asked || labels.length) && !box.ask)
        advice.push('The box drew no question: it needs ask and at least one button in actions. When nothing is left for the user, the recap alone is the whole call.')
      if (asked && input.ask!.trim().length > ASK_MAX)
        advice.push(`ask is the decision alone, in one short sentence (about ${ASK_MAX} characters) with no reason or recommendation; this one ran ${input.ask!.trim().length}.`)
      if (labels.length > REPLIES_MAX) advice.push(`actions is 1–${REPLIES_MAX} buttons; this call had ${labels.length}, and the box drops every one past the first ${REPLIES_MAX}.`)
      if (labels.some((l) => !sendable(l))) advice.push('The box drops a button whose label starts with "/" or "!" or carries an invisible character, since a click would run a command or hide what it sends.')
      const long = labels.find((l) => l.length > LABEL_MAX || l.split(/\s+/).length > LABEL_WORDS)
      if (long) advice.push(`A button is 1–3 words (${LABEL_WORDS} at most, ${LABEL_MAX} characters); "${long}" is too long and gets clipped.`)
      if (box.recap.length > RECAP_MAX) advice.push(`recap is two or three sentences (about ${RECAP_MAX} characters); this one ran ${box.recap.length}.`)
      const result = reply(
        [
          box.ask ? 'Shown in the next-step box.' : 'Nothing is pending, so the chat draws no box.',
          ...(advice.length ? ["Don't call wrap_up again this turn; this is for your next call:", ...advice] : []),
          box.ask
            ? 'The box ends your turn: write no text after this call, since the recap and question already say what the user needs.'
            : 'Write your closing message now, as the last thing you say this turn, with any question for the user in it.',
        ].join(' '),
      )
      // With a question showing, Claude Code ends the turn on this result, so nothing Claude writes after it repeats the box.
      return box.ask ? { ...result, _meta: { 'claude/endTurn': true } } : result
    },
  )
}
