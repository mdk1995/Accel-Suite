// Runs the precision tuner off the UI thread: its bootstrap refits the model
// hundreds of times, which would otherwise freeze the window for a moment on
// every checkbox click.

import { Directional, TuningOptions, TuningRun, tune } from "./tuning";

export interface TuneRequest {
  id: number;
  runs: TuningRun[];
  current: Directional;
  options: Partial<TuningOptions> & { now: number };
}

self.onmessage = (e: MessageEvent<TuneRequest>) => {
  const { id, runs, current, options } = e.data;
  try {
    self.postMessage({ id, result: tune(runs, current, options) });
  } catch (err) {
    self.postMessage({ id, error: String(err) });
  }
};
