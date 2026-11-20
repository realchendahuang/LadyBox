// Standalone AudioWorklet module: Vite emits this file without dependencies.
// Keep only a short live buffer; reconnecting or a stalled UI must never replay
// seconds of old sound. Source PCM is always 48 kHz stereo signed little-endian.
export class PCMQueue {
  readonly capacity = 12000;
  readonly left: Float32Array;
  readonly right: Float32Array;
  read = 0;
  count = 0;
  fraction = 0;
  playing = false;

  constructor() {
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
  }

  push(data: unknown): void {
    if (!(data instanceof ArrayBuffer) || data.byteLength % 4) return;
    const view = new DataView(data);
    const frames = view.byteLength / 4;
    if (this.count + frames > this.capacity) {
      // Drop the backlog together so repeated late packets cannot accumulate.
      this.read = 0;
      this.count = 0;
      this.fraction = 0;
      this.playing = false;
    }
    for (let i = Math.max(0, frames - this.capacity); i < frames; i++) {
      const at = (this.read + this.count) % this.capacity;
      this.left[at] = view.getInt16(i * 4, true) / 32768;
      this.right[at] = view.getInt16(i * 4 + 2, true) / 32768;
      this.count++;
    }
  }

  render(left: Float32Array, right: Float32Array, outputRate: number): void {
    left.fill(0);
    right.fill(0);
    if (!this.playing && this.count >= 2880) this.playing = true;
    if (!this.playing) return;
    const step = 48000 / outputRate;
    for (let i = 0; i < left.length; i++) {
      if (this.count < Math.max(2, Math.ceil(this.fraction + step))) {
        this.playing = false;
        this.read = 0;
        this.count = 0;
        this.fraction = 0;
        return;
      }
      const next = (this.read + 1) % this.capacity;
      const leftCurrent = this.left[this.read] ?? 0;
      const leftNext = this.left[next] ?? 0;
      const rightCurrent = this.right[this.read] ?? 0;
      const rightNext = this.right[next] ?? 0;
      left[i] = leftCurrent + (leftNext - leftCurrent) * this.fraction;
      right[i] = rightCurrent + (rightNext - rightCurrent) * this.fraction;
      this.fraction += step;
      const consumed = Math.floor(this.fraction);
      this.fraction -= consumed;
      this.read = (this.read + consumed) % this.capacity;
      this.count -= consumed;
    }
  }
}

interface AudioWorkletProcessorBase {
  readonly port: MessagePort;
}

interface AudioWorkletProcessorConstructor {
  new (): AudioWorkletProcessorBase;
}

interface AudioWorkletGlobal {
  AudioWorkletProcessor?: AudioWorkletProcessorConstructor;
  registerProcessor?: (name: string, processorCtor: AudioWorkletProcessorConstructor) => void;
  sampleRate?: number;
}

const workletGlobal = globalThis as unknown as AudioWorkletGlobal;

if (typeof workletGlobal.registerProcessor === "function" && workletGlobal.AudioWorkletProcessor) {
  class CageAudioProcessor extends workletGlobal.AudioWorkletProcessor {
    private queue = new PCMQueue();

    constructor() {
      super();
      this.port.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (data === "reset") this.queue = new PCMQueue();
        else this.queue.push(data);
      };
    }

    process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
      const firstOutput = outputs[0];
      const left = firstOutput?.[0];
      const right = firstOutput?.[1];
      if (left && right) {
        this.queue.render(left, right, workletGlobal.sampleRate ?? 48000);
      }
      return true;
    }
  }

  workletGlobal.registerProcessor("cage-audio", CageAudioProcessor);
}
