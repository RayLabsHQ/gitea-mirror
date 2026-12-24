/** Confirmations a save needs before the server changes a locked host. */
export interface SaveOptions {
  confirmSourceChange?: boolean;
  confirmDestinationChange?: boolean;
}

export interface SaveRequest<S> {
  /** The sections edited since the last save that worked. */
  edits: Partial<S>;
  options: SaveOptions;
  /** The page is closing, so the request has to outlive it. */
  leaving: boolean;
}

interface SettingsSaverOptions<S> {
  /** Sends the edits and throws when the server did not take them. */
  send: (request: SaveRequest<S>) => Promise<void>;
  onSaving?: (edits: Partial<S>) => void;
  onSaved?: (edits: Partial<S>) => void;
  onFailed?: (error: unknown, edits: Partial<S>) => void;
  delayMs?: number;
}

/**
 * Saves the Configuration page as it is edited. Every section goes through
 * this one queue: edits wait a moment for the next one, requests go out one
 * after the other, and an edit stays here until the server has it, so a save
 * of one section never sends an older copy of another.
 */
export class SettingsSaver<S extends object> {
  private edits: Partial<S> = {};
  private options: SaveOptions = {};
  private timer: ReturnType<typeof setTimeout> | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly config: SettingsSaverOptions<S>) {}

  /** Edits the server does not have yet, including the ones being sent. */
  get unsaved(): Partial<S> {
    return this.edits;
  }

  edit(edits: Partial<S>, options: SaveOptions = {}) {
    this.edits = { ...this.edits, ...edits };
    if (options.confirmSourceChange) this.options.confirmSourceChange = true;
    if (options.confirmDestinationChange) this.options.confirmDestinationChange = true;
    this.stopTimer();
    this.timer = setTimeout(() => void this.flush(), this.config.delayMs ?? 500);
  }

  /** Sends what is waiting now. Resolves once it is answered, also when it failed. */
  flush({ leaving = false } = {}): Promise<void> {
    this.stopTimer();
    this.queue = this.queue.then(() => this.sendEdits(leaving));
    return this.queue;
  }

  /** Resolves once nothing is waiting or on its way. Does not retry a refused edit. */
  settle(): Promise<void> {
    return this.waiting ? this.flush() : this.queue;
  }

  /** Forgets the edits, for when the settings were replaced as a whole. */
  discard() {
    this.stopTimer();
    this.edits = {};
    this.options = {};
  }

  /** Whether an edit is still waiting for its moment, rather than sent or refused. */
  get waiting(): boolean {
    return this.timer !== null;
  }

  private stopTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private async sendEdits(leaving: boolean) {
    const edits = this.edits;
    if (Object.keys(edits).length === 0) return;
    const options = this.options;
    this.options = {};
    this.config.onSaving?.(edits);
    try {
      await this.config.send({ edits, options, leaving });
    } catch (error) {
      this.options = { ...options, ...this.options };
      this.config.onFailed?.(error, edits);
      return;
    }
    // A section edited again in the meantime still has to go.
    const left = { ...this.edits };
    for (const key of Object.keys(edits) as (keyof S)[]) {
      if (left[key] === edits[key]) delete left[key];
    }
    this.edits = left;
    this.config.onSaved?.(edits);
  }
}
