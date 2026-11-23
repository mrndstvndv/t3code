import { Atom } from "effect/reactivity";
import { appAtomRegistry } from "./atom-registry";

/** Scoped thread keys (`scopedThreadKey`) picked in the home list's selection mode. */
export const threadSelectionAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
);

export const threadSelectionActiveAtom = Atom.make((get) => get(threadSelectionAtom).size > 0);

export const threadSelectedAtom = Atom.family((key: string) =>
  Atom.make((get) => get(threadSelectionAtom).has(key)),
);

export function toggleThreadSelection(key: string) {
  const next = new Set(appAtomRegistry.get(threadSelectionAtom));
  if (!next.delete(key)) next.add(key);
  appAtomRegistry.set(threadSelectionAtom, next);
}

export function clearThreadSelection() {
  appAtomRegistry.set(threadSelectionAtom, new Set<string>());
}
