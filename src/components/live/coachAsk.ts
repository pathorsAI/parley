import { create } from "zustand";
import { useStore, meetingBriefText } from "../../lib/store";
import { missingProviderRequirement, providerGateKey } from "../../lib/ai/settings";
import { translate } from "../../i18n";
import { log } from "../../lib/log";

export interface AskCard {
  id: string;
  question: string;
  answer: string;
  busy: boolean;
}

/** The quick questions the ask box offers on ↑ / ↓ (i18n keys). */
export const ASK_SUGGESTIONS = [
  "ask.suggestion.summary",
  "ask.suggestion.next",
  "ask.suggestion.agreed",
  "ask.suggestion.unanswered",
  "ask.suggestion.pushback",
] as const;

/**
 * Pick the quick question a key asks while the list is open and nothing is
 * typed: 1–5 ask that one, Enter the highlighted one. Null: the key is not a
 * question (↑ ↓ and Esc are handled by the box itself).
 */
export function presetForKey(key: string, highlighted: number, count: number): number | null {
  const n = Number(key);
  if (Number.isInteger(n) && n >= 1 && n <= count) return n - 1;
  if (key === "Enter" && highlighted >= 0 && highlighted < count) return highlighted;
  return null;
}

/**
 * The quick question ↑ (-1) or ↓ (+1) highlights next, wrapping at either end.
 * From none highlighted, ↓ starts at the first and ↑ at the last.
 */
export function stepPreset(highlighted: number, step: 1 | -1, count: number): number {
  if (highlighted < 0) return step > 0 ? 0 : count - 1;
  return (highlighted + step + count) % count;
}

interface CoachAskState {
  cards: AskCard[];
  /** Ask the coach about the meeting so far; the answer streams into a card. */
  ask: (question: string) => Promise<void>;
  /** Forget this meeting's questions (a new meeting starts with none). */
  reset: () => void;
  /** Set by ⌘J until an ask box takes it: the one on screen — or the mini
   *  window's, once its 教練 tab has mounted it — takes focus and opens its
   *  quick questions (AskCoach.tsx). */
  focusPending: boolean;
  requestFocus: () => void;
  takeFocusRequest: () => void;
}

const patch = (cards: AskCard[], id: string, p: Partial<AskCard>) =>
  cards.map((c) => (c.id === id ? { ...c, ...p } : c));

/**
 * The coach's question-and-answer thread for the meeting on screen. A store of
 * its own rather than component state: the floating window asks from its
 * bottom bar, which outlives the 教練 tab the answers show in.
 */
export const useCoachAsk = create<CoachAskState>((set, get) => ({
  cards: [],
  reset: () => set({ cards: [] }),
  focusPending: false,
  requestFocus: () => set({ focusPending: true }),
  takeFocusRequest: () => set({ focusPending: false }),
  ask: async (raw) => {
    const question = raw.trim();
    if (!question || get().cards.some((c) => c.busy)) return;
    const id = crypto.randomUUID();
    set((s) => ({ cards: [...s.cards, { id, question, answer: "", busy: true }] }));
    const state = useStore.getState();
    const gate = providerGateKey(missingProviderRequirement(state.settings, "realtime"), "ask.missingKey");
    if (gate) {
      set((s) => ({ cards: patch(s.cards, id, { answer: translate(state.settings.language, gate), busy: false }) }));
      return;
    }
    try {
      const { askAboutMeeting } = await import("../../lib/ai/ask");
      await askAboutMeeting({
        settings: state.settings,
        segments: state.segments,
        question,
        meetingContext: meetingBriefText(state),
        names: state.speakerNames,
        onDelta: (chunk) =>
          set((s) => ({ cards: s.cards.map((c) => (c.id === id ? { ...c, answer: c.answer + chunk } : c)) })),
      });
    } catch (e) {
      log.error("feed: ask failed", { error: String(e) });
      const { hostedLlmErrorCode } = await import("../../lib/ai/errors");
      const answer = hostedLlmErrorCode(e, state.settings.llmProviders.realtime) === "region"
        ? translate(state.settings.language, "ask.error.regionBlocked")
        : String(e);
      set((s) => ({ cards: patch(s.cards, id, { answer }) }));
    } finally {
      set((s) => ({ cards: patch(s.cards, id, { busy: false }) }));
    }
  },
}));
