import bootingAnim from "../../assets/box-states/booting.webp";
import bootingPoster from "../../assets/box-states/booting-poster.webp";
import checkingAnim from "../../assets/box-states/checking.webp";
import checkingPoster from "../../assets/box-states/checking-poster.webp";
import installingAnim from "../../assets/box-states/installing.webp";
import installingPoster from "../../assets/box-states/installing-poster.webp";
import lockedAnim from "../../assets/box-states/locked.webp";
import lockedPoster from "../../assets/box-states/locked-poster.webp";
import overloadedAnim from "../../assets/box-states/overloaded.webp";
import overloadedPoster from "../../assets/box-states/overloaded-poster.webp";
import readyIdleAnim from "../../assets/box-states/ready_idle.webp";
import readyIdlePoster from "../../assets/box-states/ready_idle-poster.webp";
import recoveryAnim from "../../assets/box-states/recovery.webp";
import recoveryPoster from "../../assets/box-states/recovery-poster.webp";
import sleepingAnim from "../../assets/box-states/sleeping.webp";
import sleepingPoster from "../../assets/box-states/sleeping-poster.webp";
import workingAnim from "../../assets/box-states/working.webp";
import workingPoster from "../../assets/box-states/working-poster.webp";
import type { LadyBoxMood } from "./boxStateMachine";

export interface BoxMoodAsset {
  /** Transparent looping Animated WebP sprite. */
  animated: string;
  /** Lightweight static single-frame WebP for reduced-motion, hidden tab, or share card canvas. */
  poster: string;
}

export const LADY_BOX_ASSETS: Record<LadyBoxMood, BoxMoodAsset> = {
  ready_idle: { animated: readyIdleAnim, poster: readyIdlePoster },
  working: { animated: workingAnim, poster: workingPoster },
  sleeping: { animated: sleepingAnim, poster: sleepingPoster },
  booting: { animated: bootingAnim, poster: bootingPoster },
  installing: { animated: installingAnim, poster: installingPoster },
  checking: { animated: checkingAnim, poster: checkingPoster },
  locked: { animated: lockedAnim, poster: lockedPoster },
  overloaded: { animated: overloadedAnim, poster: overloadedPoster },
  recovery: { animated: recoveryAnim, poster: recoveryPoster },
};

/**
 * Returns the static poster when motion is reduced or the window/view is paused,
 * otherwise returns the looping Animated WebP.
 */
export function selectMoodImage(
  mood: LadyBoxMood,
  options: { animated: boolean } = { animated: true },
): string {
  const entry = LADY_BOX_ASSETS[mood] ?? LADY_BOX_ASSETS.ready_idle;
  return options.animated ? entry.animated : entry.poster;
}
