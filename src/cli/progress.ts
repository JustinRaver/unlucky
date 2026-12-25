/** One line on standard error that says what the search does now; only on a terminal. */
export class Progress {
  readonly #isOn = process.stderr.isTTY === true;

  show = (workloads: string[], states: number): void => {
    const names = workloads.length > 3 ? `${workloads.length} workloads` : workloads.join(', ');
    this.say(`${names} (${states.toLocaleString('en-US')} states so far)`);
  };

  say(text: string): void {
    if (this.#isOn) process.stderr.write(`\r\u001b[2Kunlucky: ${text}`.slice(0, process.stderr.columns + 5));
  }

  clear(): void {
    if (this.#isOn) process.stderr.write('\r\u001b[2K');
  }
}
