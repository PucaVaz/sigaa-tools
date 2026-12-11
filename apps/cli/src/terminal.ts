/**
 * Process terminal for the setup wizard: Python's `input()` and
 * `getpass.getpass()` over this process's stdin.
 */
import { closeSync, openSync, writeSync } from "node:fs";
import type { ReadStream } from "node:tty";
import { EOFError, KeyboardInterrupt } from "./setup-wizard.js";
import type { WizardIO } from "./setup-wizard.js";

const CONTROLLING_TERMINAL = "/dev/tty";
const CTRL_C = "\x03";
const CTRL_D = "\x04";
const CTRL_U = "\x15";
const BACKSPACE = "\b";
const DELETE = "\x7f";
const INPUT_EOF_MESSAGE = "EOF when reading a line";

/** Buffers stdin so lines and raw keystrokes can be taken one request at a time. */
class StdinReader {
  private buffer = "";
  private ended = false;
  private wake: (() => void) | null = null;
  private started = false;

  constructor(private readonly stream: NodeJS.ReadStream) {}

  private start(): void {
    if (this.started) return;
    this.started = true;
    this.stream.setEncoding("utf8");
    this.stream.on("data", (chunk: string) => {
      this.buffer += chunk;
      this.notify();
    });
    this.stream.on("end", () => {
      this.ended = true;
      this.notify();
    });
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  private async more(): Promise<void> {
    this.start();
    this.stream.resume();
    await new Promise<void>(done => { this.wake = done; });
  }

  /** One line without its newline; the unterminated rest at EOF; null at EOF. */
  async readLine(): Promise<string | null> {
    for (;;) {
      const end = this.buffer.indexOf("\n");
      if (end !== -1) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        this.stream.pause();
        return line;
      }
      if (this.ended) {
        const rest = this.buffer;
        this.buffer = "";
        return rest || null;
      }
      await this.more();
    }
  }

  async readCharacter(): Promise<string | null> {
    for (;;) {
      if (this.buffer) {
        const [character] = this.buffer;
        this.buffer = this.buffer.slice(character.length);
        return character;
      }
      if (this.ended) return null;
      await this.more();
    }
  }

  close(): void {
    this.stream.pause();
    this.stream.removeAllListeners("data");
    this.stream.removeAllListeners("end");
  }
}

function openTerminal(): number | null {
  try {
    return openSync(CONTROLLING_TERMINAL, "w");
  } catch {
    return null;
  }
}

export interface ProcessTerminal extends WizardIO {
  close(): void;
}

export function processTerminal(out: (text: string) => void, err: (text: string) => void): ProcessTerminal {
  const stdin = process.stdin;
  const reader = new StdinReader(stdin);

  /**
   * Echo goes off before `showPrompt` runs, as in getpass.unix_getpass, so a
   * password typed or pasted the moment the prompt appears is never shown.
   */
  async function hiddenLine(showPrompt: () => void): Promise<string> {
    const tty = stdin as ReadStream;
    tty.setRawMode(true);
    let typed = "";
    try {
      showPrompt();
      for (;;) {
        const character = await reader.readCharacter();
        if (character === null) throw new EOFError();
        if (character === "\r" || character === "\n") return typed;
        if (character === CTRL_C) throw new KeyboardInterrupt();
        if (character === CTRL_D) {
          if (!typed) throw new EOFError();
          return typed;
        }
        if (character === CTRL_U) typed = "";
        else if (character === DELETE || character === BACKSPACE) typed = [...typed].slice(0, -1).join("");
        else typed += character;
      }
    } finally {
      tty.setRawMode(false);
      stdin.pause();
    }
  }

  return {
    async input(prompt) {
      out(prompt);
      const line = await reader.readLine();
      if (line === null) throw new EOFError(INPUT_EOF_MESSAGE);
      return line;
    },
    async getpass(prompt) {
      // Like getpass.unix_getpass: on the terminal with echo off when there is
      // one, otherwise a warned, echoing read of stdin with the prompt on stderr.
      const terminal = stdin.isTTY ? openTerminal() : null;
      if (terminal === null) {
        err("Warning: Password input may be echoed.\n");
        err(prompt);
        const line = await reader.readLine();
        if (line === null) throw new EOFError();
        err("\n");
        return line;
      }
      try {
        const typed = await hiddenLine(() => writeSync(terminal, prompt));
        writeSync(terminal, "\n");
        return typed;
      } finally {
        closeSync(terminal);
      }
    },
    out,
    err,
    close: () => reader.close(),
  };
}
