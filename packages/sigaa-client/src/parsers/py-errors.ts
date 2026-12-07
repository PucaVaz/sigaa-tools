/**
 * Python built-in exceptions that the reference raises for rejected values.
 * Parity compares the class name, so these keep the Python names.
 */
export class ValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}
