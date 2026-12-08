/* Standalone AudioWorklet asset. Host it on the same origin for strict CSP. */
class PortableVoicePcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.active = true;
    this.samples = [];
    this.port.onmessage = ({ data }) => {
      if (data.type === "flush" || data.type === "pause") this.flush();
      if (data.type === "pause") this.active = false;
      if (data.type === "resume") this.active = true;
      this.port.postMessage({ type: "control", id: data.id });
    };
  }
  flush() {
    if (!this.samples.length) return;
    const pcm = new ArrayBuffer(this.samples.length * 2);
    const view = new DataView(pcm);
    let square = 0;
    for (let i = 0; i < this.samples.length; i++) {
      const sample = Math.max(-1, Math.min(1, this.samples[i]));
      square += sample * sample;
      view.setInt16(i * 2, sample < 0 ? sample * 32768 : sample * 32767, true);
    }
    this.port.postMessage(
      { type: "pcm", pcm, rms: Math.sqrt(square / this.samples.length), sampleRate },
      [pcm],
    );
    this.samples = [];
  }
  process(inputs) {
    const channels = inputs[0];
    if (this.active && channels?.[0]) {
      for (let i = 0; i < channels[0].length; i++) {
        let sum = 0;
        for (const channel of channels) sum += channel[i] ?? 0;
        this.samples.push(sum / channels.length);
        if (this.samples.length >= Math.round(sampleRate / 10)) this.flush();
      }
    }
    return true;
  }
}
registerProcessor("portable-voice-pcm", PortableVoicePcm);
