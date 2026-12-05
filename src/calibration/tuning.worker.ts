// Runs the precision tuner off the UI thread: its bootstrap refits the model
// hundreds of times, which would otherwise freeze the window for a moment on
// every checkbox click.

import { Directional, TuningOptions, TuningResult, TuningRun, tune } from "./tuning";

/** Fewest flicks per direction a single run is analysed with (a Standard run has 10). */
export const MIN_PER_DIRECTION_SINGLE = 8;

export interface TuneRequest {
  id: number;
  runs: TuningRun[];
  current: Directional;
  options: Partial<TuningOptions> & { now: number };
  /** Analyse each selected run on its own instead of as one data set. */
  separate?: boolean;
}

export interface TuneResponse {
  id: number;
  /** Combined mode. */
  result?: TuningResult;
  /** Separate mode: one result per selected run, newest first. */
  perRun?: { runId: string; createdAt: number; result: TuningResult }[];
  error?: string;
}

self.onmessage = (e: MessageEvent<TuneRequest>) => {
  const { id, runs, current, options, separate } = e.data;
  try {
    if (separate) {
      const perRun = runs
        .filter((r) => r.included)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((r) => ({
          runId: r.id,
          createdAt: r.createdAt,
          result: tune([r], current, { ...options, minTrialsPerDirection: MIN_PER_DIRECTION_SINGLE }),
        }));
      self.postMessage({ id, perRun } satisfies TuneResponse);
    } else {
      self.postMessage({ id, result: tune(runs, current, options) } satisfies TuneResponse);
    }
  } catch (err) {
    self.postMessage({ id, error: String(err) } satisfies TuneResponse);
  }
};
