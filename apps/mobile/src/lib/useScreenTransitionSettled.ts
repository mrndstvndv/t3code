import { useNavigation } from "@react-navigation/native";
import { useLayoutEffect, useState } from "react";

type TransitionNavigation = {
  readonly addListener?: (
    type: "transitionStart" | "transitionEnd",
    listener: (event: { readonly data: { readonly closing: boolean } }) => void,
  ) => () => void;
};

/**
 * Defers secondary screen queries until an opening native stack transition finishes,
 * falling back after two animation frames when no transition is running.
 */
export function useScreenTransitionSettled(): boolean {
  const navigation = useNavigation() as TransitionNavigation;
  const [settled, setSettled] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to navigator transition events and frames to defer secondary queries until the opening transition ends
  useLayoutEffect(() => {
    if (settled) return;
    let opening = false;
    let closing = false;
    const finish = () => {
      if (!closing) setSettled(true);
    };
    const removeStart =
      typeof navigation.addListener === "function"
        ? navigation.addListener("transitionStart", ({ data }) => {
            closing = data.closing;
            if (!closing) opening = true;
          })
        : () => {};
    const removeEnd =
      typeof navigation.addListener === "function"
        ? navigation.addListener("transitionEnd", ({ data }) => {
            closing = data.closing;
            if (!closing) finish();
          })
        : () => {};
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (!opening) finish();
      });
    });
    const fallback = setTimeout(finish, 600);
    return () => {
      removeStart();
      removeEnd();
      cancelAnimationFrame(frame);
      clearTimeout(fallback);
    };
  }, [navigation, settled]);

  return settled;
}
