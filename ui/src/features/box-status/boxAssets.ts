import bootingAnim from "../../assets/box-states/booting.webp";
import bootingPoster from "../../assets/box-states/booting-poster.webp";
import celebratingAnim from "../../assets/box-states/celebrating.webp";
import celebratingPoster from "../../assets/box-states/celebrating-poster.webp";
import checkingAnim from "../../assets/box-states/checking.webp";
import checkingPoster from "../../assets/box-states/checking-poster.webp";
import greetingAnim from "../../assets/box-states/greeting.webp";
import greetingPoster from "../../assets/box-states/greeting-poster.webp";
import installingAnim from "../../assets/box-states/installing.webp";
import installingPoster from "../../assets/box-states/installing-poster.webp";
import lockedAnim from "../../assets/box-states/locked.webp";
import lockedPoster from "../../assets/box-states/locked-poster.webp";
import overloadedAnim from "../../assets/box-states/overloaded.webp";
import overloadedPoster from "../../assets/box-states/overloaded-poster.webp";
import peekingAnim from "../../assets/box-states/peeking.webp";
import peekingPoster from "../../assets/box-states/peeking-poster.webp";
import readingAnim from "../../assets/box-states/reading.webp";
import readingPoster from "../../assets/box-states/reading-poster.webp";
import readyIdleAnim from "../../assets/box-states/ready_idle.webp";
import readyIdlePoster from "../../assets/box-states/ready_idle-poster.webp";
import recoveryAnim from "../../assets/box-states/recovery.webp";
import recoveryPoster from "../../assets/box-states/recovery-poster.webp";
import sleepingAnim from "../../assets/box-states/sleeping.webp";
import sleepingPoster from "../../assets/box-states/sleeping-poster.webp";
import teaBreakAnim from "../../assets/box-states/tea_break.webp";
import teaBreakPoster from "../../assets/box-states/tea_break-poster.webp";
import thinkingAnim from "../../assets/box-states/thinking.webp";
import thinkingPoster from "../../assets/box-states/thinking-poster.webp";
import workingAnim from "../../assets/box-states/working.webp";
import workingPoster from "../../assets/box-states/working-poster.webp";
import type { LadyBoxMood, LadyBoxPlayfulPose, LadyBoxSpriteId } from "./boxStateMachine";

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

export const LADY_BOX_PLAYFUL_ASSETS: Record<LadyBoxPlayfulPose, BoxMoodAsset> = {
  peeking: { animated: peekingAnim, poster: peekingPoster },
  greeting: { animated: greetingAnim, poster: greetingPoster },
  thinking: { animated: thinkingAnim, poster: thinkingPoster },
  tea_break: { animated: teaBreakAnim, poster: teaBreakPoster },
  reading: { animated: readingAnim, poster: readingPoster },
  celebrating: { animated: celebratingAnim, poster: celebratingPoster },
};

export const LADY_BOX_ALL_ASSETS: Record<LadyBoxSpriteId, BoxMoodAsset> = {
  ...LADY_BOX_ASSETS,
  ...LADY_BOX_PLAYFUL_ASSETS,
};

/**
 * Returns the static poster when motion is reduced or the window/view is paused,
 * otherwise returns the looping Animated WebP for a system mood.
 */
export function selectMoodImage(
  mood: LadyBoxMood,
  options: { animated: boolean } = { animated: true },
): string {
  const entry = LADY_BOX_ASSETS[mood] ?? LADY_BOX_ASSETS.ready_idle;
  return options.animated ? entry.animated : entry.poster;
}

/**
 * Resolves either a system mood sprite or an interactive playful pose sprite.
 */
export function selectSpriteImage(
  sprite: LadyBoxSpriteId,
  options: { animated: boolean } = { animated: true },
): string {
  const entry = LADY_BOX_ALL_ASSETS[sprite] ?? LADY_BOX_ASSETS.ready_idle;
  return options.animated ? entry.animated : entry.poster;
}
