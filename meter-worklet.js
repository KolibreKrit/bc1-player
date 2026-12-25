// Measures RMS loudness on the audio thread so the main thread only wakes on
// loudness transitions or at the 100 ms meter interval (and never while idle and silent).

const SILENT = 1e-5;
const QUIET = 1e-3;
const SUB_SECONDS = 0.05;    // 50 ms classification window
const REPORT_SECONDS = 0.1;  // 100 ms periodic report while active or sounding

class MeterProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.active = false;
    this.gen = 0;
    this.subSumSq = 0;
    this.subSamples = 0;
    this.pendingZone = 0;
    this.pendingSumSq = 0;
    this.pendingSamples = 0;
    this.subTarget = Math.max(128, Math.round(sampleRate * SUB_SECONDS));
    this.reportTarget = Math.max(this.subTarget, Math.round(sampleRate * REPORT_SECONDS));

    this.port.onmessage = ({ data }) => {
      if (data?.reset) {
        this.subSumSq = 0;
        this.subSamples = 0;
        this.pendingZone = 0;
        this.pendingSumSq = 0;
        this.pendingSamples = 0;
      }
      if (typeof data?.gen === 'number') this.gen = data.gen;
      if (typeof data?.active === 'boolean') this.active = data.active;
    };
  }

  flush() {
    if (!this.pendingSamples) return;
    const rms = Math.sqrt(this.pendingSumSq / this.pendingSamples);
    const seconds = this.pendingSamples / sampleRate;
    this.pendingSumSq = 0;
    this.pendingSamples = 0;
    this.port.postMessage({ rms, seconds, gen: this.gen });
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels || !channels.length) return true;
    const frames = channels[0].length;
    if (!frames) return true;

    let sumSq = 0;
    if (channels.length === 1) {
      const ch = channels[0];
      for (let i = 0; i < frames; i += 1) {
        const v = ch[i];
        sumSq += v * v;
      }
      this.subSumSq += sumSq;
      this.subSamples += frames;
    } else {
      // Match AnalyserNode's mono downmix (average of channels) for consistent RMS.
      const scale = 1 / channels.length;
      for (let i = 0; i < frames; i += 1) {
        let v = 0;
        for (let c = 0; c < channels.length; c += 1) v += channels[c][i];
        v *= scale;
        sumSq += v * v;
      }
      this.subSumSq += sumSq;
      this.subSamples += frames;
    }

    if (this.subSamples < this.subTarget) return true;

    const subRms = Math.sqrt(this.subSumSq / this.subSamples);
    const subZone = subRms <= SILENT ? 0 : subRms < QUIET ? 1 : 2;
    const wokeFromSilence = this.pendingZone === 0 && subZone !== 0;

    if (subZone !== this.pendingZone) {
      if (this.pendingSamples > 0 && (this.active || this.pendingZone !== 0)) this.flush();
      else { this.pendingSumSq = 0; this.pendingSamples = 0; }
      this.pendingZone = subZone;
    }

    this.pendingSumSq += this.subSumSq;
    this.pendingSamples += this.subSamples;
    this.subSumSq = 0;
    this.subSamples = 0;

    if (wokeFromSilence) {
      this.flush();
    } else if (this.pendingZone !== 0) {
      if (this.pendingSamples >= this.reportTarget) this.flush();
    } else if (this.active) {
      if (this.pendingSamples >= this.reportTarget) this.flush();
    } else {
      // Idle and silent: discard without waking the main thread.
      this.pendingSumSq = 0;
      this.pendingSamples = 0;
    }

    return true;
  }
}

registerProcessor('bc1-meter', MeterProcessor);
