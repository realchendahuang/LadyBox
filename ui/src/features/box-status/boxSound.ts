export type BoxSoundKind = "tap" | "combo" | "lantern" | "seal" | "drop";

let sharedAudioContext: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ||
    (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    if (!sharedAudioContext || sharedAudioContext.state === "closed") {
      sharedAudioContext = new Ctor();
    }
    if (sharedAudioContext.state === "suspended") {
      void sharedAudioContext.resume().catch(() => {});
    }
    return sharedAudioContext;
  } catch {
    return null;
  }
}

function scheduleTone(
  ctx: AudioContext,
  startAt: number,
  options: {
    type?: OscillatorType;
    fromHz: number;
    toHz?: number;
    durationSec: number;
    peakGain: number;
  },
): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = options.type ?? "sine";
  osc.frequency.setValueAtTime(options.fromHz, startAt);
  if (options.toHz !== undefined && options.toHz !== options.fromHz) {
    osc.frequency.exponentialRampToValueAtTime(options.toHz, startAt + options.durationSec);
  }
  gain.gain.setValueAtTime(0.0001, startAt);
  gain.gain.linearRampToValueAtTime(options.peakGain, startAt + 0.008);
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + options.durationSec);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(startAt);
  osc.stop(startAt + options.durationSec + 0.015);
}

/**
 * Plays an ultra-subtle Web Audio micro-acoustic cue for LadyBox glass interactions.
 * Opt-in only (disabled by default); silently no-ops when disabled or in headless environments.
 */
export function playBoxSound(kind: BoxSoundKind, enabled: boolean): void {
  if (!enabled) return;
  const ctx = getAudioContext();
  if (!ctx) return;
  try {
    const now = ctx.currentTime;
    switch (kind) {
      case "tap":
        scheduleTone(ctx, now, {
          type: "triangle",
          fromHz: 1240,
          toHz: 860,
          durationSec: 0.048,
          peakGain: 0.04,
        });
        scheduleTone(ctx, now + 0.006, {
          type: "sine",
          fromHz: 2480,
          toHz: 1960,
          durationSec: 0.035,
          peakGain: 0.018,
        });
        break;
      case "combo":
        scheduleTone(ctx, now, {
          type: "sine",
          fromHz: 1046.5,
          durationSec: 0.09,
          peakGain: 0.036,
        });
        scheduleTone(ctx, now + 0.065, {
          type: "sine",
          fromHz: 1318.5,
          durationSec: 0.1,
          peakGain: 0.038,
        });
        scheduleTone(ctx, now + 0.13, {
          type: "triangle",
          fromHz: 1568,
          toHz: 1620,
          durationSec: 0.14,
          peakGain: 0.035,
        });
        break;
      case "lantern":
        scheduleTone(ctx, now, {
          type: "sine",
          fromHz: 523.25,
          toHz: 659.25,
          durationSec: 0.14,
          peakGain: 0.032,
        });
        scheduleTone(ctx, now + 0.07, {
          type: "triangle",
          fromHz: 783.99,
          toHz: 880,
          durationSec: 0.16,
          peakGain: 0.024,
        });
        break;
      case "seal":
        scheduleTone(ctx, now, {
          type: "triangle",
          fromHz: 280,
          toHz: 150,
          durationSec: 0.065,
          peakGain: 0.042,
        });
        break;
      case "drop":
        scheduleTone(ctx, now, {
          type: "sine",
          fromHz: 659.25,
          toHz: 880,
          durationSec: 0.08,
          peakGain: 0.035,
        });
        break;
    }
  } catch {
    // Ignore audio scheduling errors when autoplay policies block sound.
  }
}
