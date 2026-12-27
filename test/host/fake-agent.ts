// A vendor the test plays by hand: it records what the state machine asks of it and hands the test the Sink.
import type { Agent, Closed, OpenOptions, Session, Sink } from '../../sidelit/scripts/protocol/index.ts'

export interface Prompt {
  text: string
  options?: { model?: string; effort?: string }
}

export class FakeAgent implements Agent {
  /** What the state machine asked, in order: `prompt`, `close`. A test may add its own lines. */
  readonly trace: string[] = []
  readonly prompts: Prompt[] = []
  /** What open() was given; unset until the state machine opens the agent. */
  options: OpenOptions | undefined
  closes = 0
  readonly #closed = Promise.withResolvers<Closed>()
  #sink: Sink | undefined

  /** close() resolves with `closed`, or, when that is `held`, once the test calls release(). */
  constructor({ closed = { cleanup: 'confirmed' } }: { closed?: Closed | 'held' } = {}) {
    if (closed !== 'held') this.#closed.resolve(closed)
  }

  /** The sink the state machine gave open(): the test calls it as the vendor would. */
  get sink(): Sink {
    if (!this.#sink) throw new Error('The state machine has not opened the agent yet.')
    return this.#sink
  }

  /** Lets every held close() resolve with `closed`. Does nothing once close() has a result. */
  release(closed: Closed): void {
    this.#closed.resolve(closed)
  }

  open(options: OpenOptions, sink: Sink): Session {
    this.options = options
    this.#sink = sink
    return {
      prompt: (text, choice) => {
        this.prompts.push({ text, options: choice })
        this.trace.push('prompt')
      },
      close: async () => {
        this.closes++
        this.trace.push('close')
        return await this.#closed.promise
      },
    }
  }
}
