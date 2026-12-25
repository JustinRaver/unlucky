/** The user can repair this: the command line prints the message without a stack trace and exits with 2. */
export class InputError extends Error {
  override name = 'InputError';
}
