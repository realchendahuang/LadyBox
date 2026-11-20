import { Volume2, VolumeX } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AudioOutput } from "./audio-output";

export interface AudioPreferences {
  muted: boolean;
  volume: number;
}

export interface AudioOutputController extends AudioPreferences {
  enabled: boolean;
  state: string;
  error: string;
  toggle: () => void;
  volumeChange: (volume: number) => void;
}

function savedAudio(): AudioPreferences {
  try {
    const raw = localStorage.getItem("cage.audio") || "{}";
    const value = JSON.parse(raw) as { muted?: unknown; volume?: unknown };
    return {
      muted: value.muted === true,
      volume:
        typeof value.volume === "number" && Number.isFinite(value.volume)
          ? Math.max(0, Math.min(1, value.volume))
          : 1,
    };
  } catch {
    return { muted: false, volume: 1 };
  }
}

export function useAudioOutput(enabled: boolean): AudioOutputController {
  const [preferences, setPreferences] = useState<AudioPreferences>(savedAudio);
  const [state, setState] = useState("idle");
  const [error, setError] = useState("");
  const player = useRef<AudioOutput | null>(null);

  useEffect(() => {
    const output = new AudioOutput(setState, setError);
    player.current = output;
    const activate = () => output.activate();
    window.addEventListener("pointerdown", activate, true);
    window.addEventListener("keydown", activate, true);
    return () => {
      window.removeEventListener("pointerdown", activate, true);
      window.removeEventListener("keydown", activate, true);
      output.close();
      player.current = null;
    };
  }, []);

  useEffect(() => {
    player.current?.setVolume(preferences.volume);
    player.current?.setActive(enabled && !preferences.muted && preferences.volume > 0);
    try {
      localStorage.setItem("cage.audio", JSON.stringify(preferences));
    } catch {
      /* Playback also works without storage. */
    }
  }, [enabled, preferences]);

  const toggle = () => {
    const muted = !preferences.muted && preferences.volume > 0;
    setPreferences({ ...preferences, muted, volume: preferences.volume || 1 });
    player.current?.setActive(enabled && !muted);
  };

  return {
    enabled,
    state,
    error,
    ...preferences,
    toggle,
    volumeChange: (volume: number) => {
      setPreferences({ muted: false, volume });
      player.current?.setActive(enabled && volume > 0);
    },
  };
}

export interface AudioControlsProps {
  audio: AudioOutputController;
}

const VOLUME_KEYS: Record<string, (value: number) => number> = {
  ArrowUp: (value) => value + 1,
  ArrowRight: (value) => value + 1,
  ArrowDown: (value) => value - 1,
  ArrowLeft: (value) => value - 1,
  Home: () => 0,
  End: () => 100,
  PageUp: (value) => value + 10,
  PageDown: (value) => value - 10,
};

export function AudioControls({ audio }: AudioControlsProps) {
  const [open, setOpen] = useState(false);
  const controls = useRef<HTMLFieldSetElement>(null);
  const slider = useRef<HTMLInputElement>(null);
  const keyboardOpened = useRef(false);
  const pressingSpeaker = useRef(false);

  useEffect(() => {
    if (!open) return undefined;
    if (keyboardOpened.current) {
      slider.current?.focus();
    }
    const dismiss = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (!controls.current?.contains(target)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  useEffect(() => {
    if (!audio.enabled) setOpen(false);
  }, [audio.enabled]);

  const silent = audio.muted || audio.volume === 0;
  const label = !audio.enabled
    ? "环境声音：未启动"
    : !open
      ? "打开音量控制"
      : silent
        ? "取消静音"
        : "静音";
  const status =
    audio.error ||
    (audio.state === "unsupported"
      ? "当前窗口不支持声音播放"
      : audio.state === "disconnected"
        ? "声音连接中断，正在重连"
        : "");
  const volumePercent = Math.round(audio.volume * 100);

  return (
    <fieldset
      aria-label="环境声音控制"
      className="audio-controls relative flex items-center shrink-0 border-0 m-0 p-0"
      ref={controls}
      onPointerLeave={(event) => {
        pressingSpeaker.current = false;
        if (event.pointerType !== "touch") setOpen(false);
      }}
      onBlur={(event) => {
        const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;
        if (!pressingSpeaker.current && !event.currentTarget.contains(related)) {
          setOpen(false);
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.stopPropagation();
          setOpen(false);
          controls.current?.querySelector("button")?.focus();
        }
      }}
    >
      <button
        type="button"
        className="inline-flex items-center justify-center gap-1 min-h-[18px] h-[18px] px-[3px] border-0 rounded-xs bg-transparent text-inherit text-xs cursor-[var(--control-cursor,default)] hover:enabled:bg-hover hover:enabled:text-strong disabled:opacity-45"
        onPointerDown={() => {
          pressingSpeaker.current = true;
        }}
        onPointerCancel={() => {
          pressingSpeaker.current = false;
        }}
        onClick={(event) => {
          pressingSpeaker.current = false;
          if (open) {
            audio.toggle();
          } else {
            keyboardOpened.current = event.detail === 0;
            setOpen(true);
          }
        }}
        disabled={!audio.enabled}
        aria-label={label}
        title={status ? `${label}（${status}）` : label}
        aria-expanded={open}
        aria-pressed={open ? silent : undefined}
      >
        {silent ? <VolumeX size={13} /> : <Volume2 size={13} />}
      </button>
      {open && (
        <div className="audio-volume-panel absolute bottom-[calc(100%+4px)] left-1/2 -translate-x-1/2 z-30 flex justify-center px-1.5 py-2 border border-line rounded-md bg-paper shadow-popover">
          <input
            ref={slider}
            type="range"
            className="audio-volume-slider w-5 h-[84px] m-0 p-0 border-0 bg-transparent cursor-pointer"
            aria-label="环境音量"
            title={`环境音量 ${volumePercent}%`}
            min="0"
            max="100"
            step="1"
            value={volumePercent}
            style={{ ["--volume-level" as string]: `${volumePercent}%` }}
            disabled={!audio.enabled}
            onChange={(e) => audio.volumeChange(Number(e.target.value) / 100)}
            onKeyDown={(event) => {
              const calc = VOLUME_KEYS[event.key];
              if (!calc) return;
              event.preventDefault();
              audio.volumeChange(Math.max(0, Math.min(100, calc(volumePercent))) / 100);
            }}
          />
        </div>
      )}
    </fieldset>
  );
}
