import { watch } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import {
  createNormalizationState,
  finalizeSessionSummary,
  summarizeEventsForConsole
} from "./normalize.js";
import { consumeJsonlFile } from "./session-reader.js";

export class SessionTailer {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.pollMs = options.pollMs ?? 300;
    this.onBatch = options.onBatch ?? (() => {});
    this.onError = options.onError ?? (() => {});
    this.state = createNormalizationState(filePath);
    this.offset = 0;
    this.intervalId = null;
    this.watcher = null;
    this.running = false;
    this.flushPromise = Promise.resolve();
  }

  async start() {
    if (this.running) {
      return;
    }

    this.running = true;
    await this.flush();

    const watchedDirectory = path.dirname(this.filePath);
    const watchedFile = path.basename(this.filePath);

    this.watcher = watch(watchedDirectory, (eventType, filename) => {
      if (filename && filename !== watchedFile) {
        return;
      }

      if (eventType === "change" || eventType === "rename") {
        this.flushPromise = this.flushPromise.then(() => this.flush());
      }
    });

    this.intervalId = setInterval(() => {
      this.flushPromise = this.flushPromise.then(() => this.flush());
    }, this.pollMs);
  }

  async stop() {
    this.running = false;

    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }

    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }

    await this.flushPromise;
    return this.snapshot();
  }

  snapshot() {
    return {
      summary: finalizeSessionSummary(this.state),
      events: [...this.state.normalizedEvents]
    };
  }

  async flush() {
    if (!this.running) {
      return;
    }

    try {
      const info = await stat(this.filePath);
      if (info.size < this.offset) {
        this.offset = 0;
        this.state = createNormalizationState(this.filePath);
      }

      const beforeCount = this.state.normalizedEvents.length;
      const result = await consumeJsonlFile(this.filePath, this.state, {
        startOffset: this.offset
      });
      this.offset = result.nextOffset;

      if (this.state.normalizedEvents.length > beforeCount) {
        const events = this.state.normalizedEvents.slice(beforeCount);
        this.onBatch({
          filePath: this.filePath,
          events,
          summary: summarizeEventsForConsole(finalizeSessionSummary(this.state))
        });
      }
    } catch (error) {
      this.onError(error);
    }
  }
}
