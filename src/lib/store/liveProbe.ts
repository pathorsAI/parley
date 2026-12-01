// "Is a meeting running?" for the slice creators. The answer lives in the live
// store (../store.ts → useLiveStore), which is built FROM these slices, so a
// slice can't import it without a cycle; store.ts installs the probe instead.

let probe: () => boolean = () => false;

/** Installed once by store.ts. */
export function setLiveMeetingProbe(fn: () => boolean): void {
  probe = fn;
}

/** A draft was just taken to record (takeDraft): the prep now holds THAT
 *  draft, not the loaded recording's context. Read once by the meeting start,
 *  which keeps the id: the draft stays on the list until its recording is saved. */
let draftTaken: string | null = null;
export function noteDraftTaken(id: string): void {
  draftTaken = id;
}
export function consumeDraftTaken(): string | null {
  const was = draftTaken;
  draftTaken = null;
  return was;
}

/** A meeting is recording or paused (in the live store). */
export function liveMeetingRunning(): boolean {
  return probe();
}
