/** Only expose messages written by this program. Server responses, JSON parse
 * errors and Node exceptions may contain credentials or message contents. */
export class MintError extends Error {
  constructor(code, message, { retryable = false, cause } = {}) {
    super(message, { cause });
    this.code = code;
    this.retryable = retryable;
  }
}

export function invalid(message) {
  return new MintError('INVALID_ARGUMENT', message);
}

export function publicError(err) {
  if (err instanceof MintError) return err;
  return new MintError('INTERNAL_ERROR', 'Unexpected error. Check local files and permissions.', { cause: err });
}

export function mailError(err, service) {
  if (err instanceof MintError) return err;
  if (err?.authenticationFailed || err?.code === 'EAUTH') {
    return new MintError('AUTH_FAILED', `${service} authentication failed. Check account access and run login again.`);
  }
  const retryable = ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'NoConnection'].includes(err?.code);
  return new MintError(`${service}_ERROR`, service === 'SMTP'
    ? 'SMTP failed. Check Sent Mail before retrying to avoid duplicate delivery.'
    : 'IMAP failed. Check the connection, Gmail access and search filters.',
  { cause: err, retryable: retryable && service !== 'SMTP' });
}
